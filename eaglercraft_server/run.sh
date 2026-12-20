#!/usr/bin/env bash
# Home Assistant add-on entrypoint: prepares the persistent server directory,
# then supervises Paper, the web proxy, and cloudflared.
set -u

APP=${APP:-/opt/eaglercraft}
DATA=${DATA:-/data}
SRC="$APP/server"
WEB="$APP/web"
SRV="$DATA/server"
LOG="$DATA/logs"
ADDR="$DATA/address.txt"
OPTIONS="$DATA/options.json"

mkdir -p "$SRV/plugins" "$LOG"

opt() {
  if [ -f "$OPTIONS" ]; then
    jq -r --arg k "$1" 'if has($k) then .[$k] else empty end' "$OPTIONS" 2>/dev/null
  fi
}

EULA=$(opt eula);                EULA=${EULA:-true}
MEMORY=$(opt memory);            MEMORY=${MEMORY:-1024}
MAX_PLAYERS=$(opt max_players);  MAX_PLAYERS=${MAX_PLAYERS:-10}
VIEW_DISTANCE=$(opt view_distance);          VIEW_DISTANCE=${VIEW_DISTANCE:-5}
SIMULATION_DISTANCE=$(opt simulation_distance); SIMULATION_DISTANCE=${SIMULATION_DISTANCE:-4}
RCON_PASSWORD=$(opt rcon_password);          RCON_PASSWORD=${RCON_PASSWORD:-blockbox}
ADMIN_PASSWORD=$(opt admin_password);        ADMIN_PASSWORD=${ADMIN_PASSWORD:-$RCON_PASSWORD}
TUNNEL_MODE=$(opt tunnel_mode);  TUNNEL_MODE=${TUNNEL_MODE:-quick}
CF_TOKEN=$(opt cloudflare_token)
CF_HOST=$(opt cloudflare_hostname)
PUBLIC_URL=$(opt public_url)
WORKER_UPDATE_URL=$(opt worker_update_url)
WORKER_UPDATE_SECRET=$(opt worker_update_secret)
IMPORT_WORLD=$(opt import_world); IMPORT_WORLD=${IMPORT_WORLD:-false}

if [ "$EULA" != "true" ]; then
  echo "[run] EULA not accepted. Set 'eula: true' in the add-on configuration and restart."
  exit 1
fi

# --- Static server files -----------------------------------------------------
# Jars always come from the image so add-on updates take effect. Configs are
# copied only when missing so edits in /data survive updates.
cp -f "$SRC"/paper-*.jar "$SRV"/ 2>/dev/null || true
for f in server.properties bukkit.yml spigot.yml paper.yml commands.yml help.yml \
         permissions.yml ops.json whitelist.json banned-ips.json banned-players.json \
         usercache.json version_history.json wepif.yml eagler_skins_cache.db; do
  [ -f "$SRC/$f" ] && cp -an "$SRC/$f" "$SRV/$f"
done
cp -f "$SRC"/plugins/*.jar "$SRV/plugins"/ 2>/dev/null || true
if [ -d "$SRC/plugins" ]; then
  while IFS= read -r -d '' entry; do
    cp -an "$entry" "$SRV/plugins/"
  done < <(find "$SRC/plugins" -mindepth 1 -maxdepth 1 ! -name '*.jar' -print0)
fi

# Voice and skin settings ship with the add-on image. Overwrite only these two
# files on every start so an updated version takes effect in an existing /data.
if [ -d "$SRC/plugins/EaglercraftXServer" ]; then
  mkdir -p "$SRV/plugins/EaglercraftXServer"
  for f in settings.yml ice_servers.yml; do
    cp -f "$SRC/plugins/EaglercraftXServer/$f" "$SRV/plugins/EaglercraftXServer/$f"
  done
fi

set_prop() {
  local key="$1" value="$2" file="$SRV/server.properties"
  if grep -q "^${key}=" "$file"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$file"
  else
    printf '%s=%s\n' "$key" "$value" >> "$file"
  fi
}

set_prop server-port 25565
set_prop server-ip ""
set_prop online-mode false
set_prop enable-rcon true
set_prop rcon.port 25575
set_prop rcon.password "$RCON_PASSWORD"
set_prop enable-command-block true
set_prop max-players "$MAX_PLAYERS"
set_prop view-distance "$VIEW_DISTANCE"
set_prop simulation-distance "$SIMULATION_DISTANCE"
set_prop level-name world
set_prop sync-chunk-writes true
printf 'eula=true\n' > "$SRV/eula.txt"

# --- Optional world import ---------------------------------------------------
if [ ! -d "$SRV/world" ] && [ "$IMPORT_WORLD" = "true" ]; then
  echo "[run] Importing world from /share/eaglercraft ..."
  mkdir -p /share/eaglercraft
  for d in world world_nether world_the_end; do
    if [ -d "/share/eaglercraft/$d" ]; then
      cp -a "/share/eaglercraft/$d" "$SRV/"
      echo "[run] Imported $d"
    fi
  done
fi

if [ ! -d "$SRV/world" ]; then
  echo "[run] No world found; Paper will generate a fresh one."
fi

# --- Public address ----------------------------------------------------------
rm -f "$ADDR"
if [ -n "$PUBLIC_URL" ]; then
  printf '%s\n' "$PUBLIC_URL" > "$ADDR"
elif [ "$TUNNEL_MODE" = "named" ] && [ -n "$CF_HOST" ]; then
  printf 'wss://%s/mc\n' "$CF_HOST" > "$ADDR"
elif [ "$TUNNEL_MODE" = "none" ]; then
  printf 'ws://homeassistant.local:8793/mc\n' > "$ADDR"
fi

# --- Service supervision -----------------------------------------------------
PIDS=()

supervise() {
  local name="$1"; shift
  (
    exec >> >(tee -a "$LOG/$name.log") 2>&1
    trap 'if [ -n "${child:-}" ]; then kill -TERM "$child" 2>/dev/null; wait "$child" 2>/dev/null; fi; exit 0' TERM INT
    while true; do
      "$@" &
      child=$!
      wait "$child"
      code=$?
      echo "[$name] exited with code $code; restarting in 5s"
      sleep 5 &
      wait $!
    done
  ) &
  PIDS+=($!)
}

push_worker() {
  local host="$1"
  if [ -z "$WORKER_UPDATE_URL" ] || [ -z "$WORKER_UPDATE_SECRET" ]; then
    return 0
  fi
  local attempt
  for attempt in 1 2 3 4 5; do
    if curl -fsS --max-time 20 -X POST "$WORKER_UPDATE_URL" \
        -H "Authorization: Bearer $WORKER_UPDATE_SECRET" \
        -H 'Content-Type: application/json' \
        --data "{\"host\":\"$host\"}" >> "$LOG/tunnel.log" 2>&1; then
      echo "[tunnel] updated stable URL: ${WORKER_UPDATE_URL%/update}"
      return 0
    fi
    echo "[tunnel] stable URL update attempt $attempt failed; retrying"
    sleep 5 &
    wait $!
  done
  echo "[tunnel] could not update stable URL; will retry on next tunnel start"
}

run_tunnel() {
  trap 'if [ -n "${CF_PID:-}" ]; then kill -TERM "$CF_PID" 2>/dev/null; wait "$CF_PID" 2>/dev/null; fi; exit 0' TERM INT

  if [ "$TUNNEL_MODE" = "none" ]; then
    echo "[tunnel] disabled"
    while true; do sleep 3600 & wait $!; done
  fi

  while true; do
    : > "$LOG/tunnel.log"
    if [ "$TUNNEL_MODE" = "named" ]; then
      if [ -z "$CF_TOKEN" ]; then
        echo "[tunnel] named mode needs cloudflare_token; retrying in 30s"
        sleep 30 & wait $!
        continue
      fi
      echo "[tunnel] starting named tunnel"
      cloudflared tunnel --no-autoupdate run --token "$CF_TOKEN" >> "$LOG/tunnel.log" 2>&1 &
    else
      echo "[tunnel] starting quick tunnel"
      cloudflared tunnel --no-autoupdate --protocol http2 --edge-ip-version 4 \
        --url http://localhost:8793 >> "$LOG/tunnel.log" 2>&1 &
    fi
    CF_PID=$!

    if [ "$TUNNEL_MODE" = "quick" ]; then
      url=""
      for _ in $(seq 1 45); do
        url=$(grep -aoE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG/tunnel.log" | head -1 || true)
        [ -n "$url" ] && break
        sleep 1 & wait $!
      done
      if [ -n "$url" ]; then
        printf 'wss://%s/mc\n' "${url#https://}" > "$ADDR"
        echo "[tunnel] public address: wss://${url#https://}/mc"
        push_worker "${url#https://}"
      else
        echo "[tunnel] no URL yet; see $LOG/tunnel.log"
      fi
    fi

    wait "$CF_PID"
    rm -f "$ADDR"
    echo "[tunnel] cloudflared exited; restarting in 5s"
    sleep 5 & wait $!
  done
}

shutdown() {
  trap - TERM INT
  echo "[run] shutting down"
  for p in "${PIDS[@]}"; do kill -TERM "$p" 2>/dev/null; done
  if [ -n "${TUNNEL_PID:-}" ]; then kill -TERM "$TUNNEL_PID" 2>/dev/null; fi
  wait
  exit 0
}
trap shutdown TERM INT

cd "$SRV" || exit 1
supervise server java -Xms256M "-Xmx${MEMORY}M" -XX:+UseG1GC -XX:MaxGCPauseMillis=200 \
  -Dcom.mojang.eula.agree=true -jar paper-1.17.1.jar nogui

supervise proxy env PORT=8793 WEB_BASE="$WEB" ADDRESS_FILE="$ADDR" \
  PUBLIC_ADDRESS="$(cat "$ADDR" 2>/dev/null || true)" \
  ADMIN_PASSWORD="$ADMIN_PASSWORD" RCON_HOST=127.0.0.1 RCON_PORT=25575 \
  RCON_PASSWORD="$RCON_PASSWORD" node "$APP/proxy.js"

run_tunnel &
TUNNEL_PID=$!

echo "[run] Eaglercraft add-on ready (memory ${MEMORY}M, tunnel ${TUNNEL_MODE})"
wait
