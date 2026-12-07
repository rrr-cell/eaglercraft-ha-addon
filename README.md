# Eaglercraft Server — Home Assistant add-on

Runs the browser-playable **Paper 1.17.1 + EaglercraftXServer** stack (with
WorldEdit, VeinMiner, and ViaVersion/ViaRewind/ViaBackwards) inside Home
Assistant. The add-on also serves the web clients, a skin page, and an optional
Cloudflare tunnel.

- Paper server + plugins
- Node web proxy: `/play`, `/play262`, `/play18`, `/skins`, `/admin`, `/mc`
- Password-protected admin console over local RCON
- Cloudflare quick tunnel, named tunnel, or no tunnel
- World and configs persist in `/data` across add-on updates
- Optional world import from `/share/eaglercraft/`

See [`eaglercraft_server/CHANGELOG.md`](eaglercraft_server/CHANGELOG.md) for the
release history.

## Requirements

- Home Assistant OS or Home Assistant Supervised (not HA Container/Core)
- 64-bit HA OS (`aarch64` on the RPi 400)
- At least 1 GB free RAM for the add-on; 4 GB total host RAM is tight but works
- Strongly recommended: boot/data disk on USB SSD instead of microSD

Check the architecture from the HA SSH add-on:

```bash
uname -m
```

`aarch64` is what you want on the Pi. `armv7l` means 32-bit HA OS and this
add-on will not install.

## Install from GitHub

1. Create a GitHub repository named `eaglercraft-ha-addon`.
2. Push this folder to it:

   ```bash
   cd ~/Eaglercraft-addon
   git init
   git add .
   git commit -m "Eaglercraft Home Assistant add-on"
   git branch -M main
   git remote add origin https://github.com/YOUR_USER/eaglercraft-ha-addon.git
   git push -u origin main
   ```

3. In Home Assistant: **Settings → Add-ons → Add-on Store → ⋮ →
   Repositories**, add:

   ```text
   https://github.com/YOUR_USER/eaglercraft-ha-addon
   ```

4. Install **Eaglercraft Server**, open its **Configuration** tab, review the
   options, then start it.
5. Open the add-on log. When the tunnel is up you will see:

   ```text
   [tunnel] public address: wss://....trycloudflare.com/mc
   ```

6. Open the Web UI, or browse to `http://homeassistant.local:8793/play`.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `eula` | `true` | Accept the Minecraft EULA. Must stay `true`. |
| `memory` | `1024` | Java heap in MB (`512`–`2048`). Keep 1024 on a 4 GB Pi. |
| `max_players` | `10` | Server player limit. |
| `view_distance` | `5` | Chunk view distance. Lower is lighter. |
| `simulation_distance` | `4` | Chunk simulation distance. |
| `rcon_password` | `blockbox` | RCON password, internal only. |
| `admin_password` | empty | Password for the web admin console. Empty means use `rcon_password`. |
| `tunnel_mode` | `quick` | `quick`, `named`, or `none`. |
| `cloudflare_token` | empty | Tunnel token for `named` mode. |
| `cloudflare_hostname` | empty | Public hostname for `named` mode, e.g. `mc.example.com`. |
| `public_url` | empty | Override the displayed address, e.g. `wss://mc.example.com/mc`. |
| `worker_update_url` | `https://blockbox.blockboxmc.workers.dev/update` | Stable Worker endpoint that receives the current quick-tunnel host. |
| `worker_update_secret` | empty | Shared secret for `worker_update_url`. Required to enable the update push. |
| `import_world` | `false` | Import `/share/eaglercraft/world*` on first start. |

The add-on writes `server.properties`, `ops.json`, plugin configs, and the world
into `/data/server`. Jars come from the image and are replaced on update;
existing configs and world data are left alone.

## Admin console

The add-on serves a password-protected console at `/admin` (also linked from
the landing page) that runs commands through the server's local RCON and also
tails the live server log. It works from anywhere through the tunnel, or on the
LAN at `http://homeassistant.local:8793/admin`.

- Username: `admin`
- Password: `admin_password`, or `rcon_password` when it is empty
- **Command mode:** run any server command (`list`, `tps`, `op <player>`,
  `whitelist add <player>`, `time set day`, …)
- **Chat mode:** send a message to players as `[Console]` (uses `say` under the
  hood), so you can chat without typing a raw command.
- **Live log:** shows the Paper server log in real time, including player chat
  and joins/leaves.
- The console never exposes the RCON port; commands are sent inside the add-on.

Set a strong `admin_password` because `/admin` is reachable from the internet
when a tunnel is enabled.

## Tunnel modes

### quick (default)

Starts a `trycloudflare.com` tunnel. Free and needs no account, but **the URL
changes every restart**. The landing page updates automatically, but players
must use the new address after a restart.

#### Stable workers.dev address for quick mode

If `worker_update_secret` is set, the add-on pushes the current quick-tunnel
hostname to the companion Cloudflare Worker at `worker_update_url` every time it
starts a new tunnel. The Worker stores it in KV and redirects the stable URL
(e.g. `https://blockbox.blockboxmc.workers.dev`) to the live tunnel, and
`/address` returns the current `wss://…/mc` address.

Set the same secret in the Worker (`wrangler secret put UPDATE_SECRET`) and in
this add-on option. The Worker only accepts `*.trycloudflare.com` hostnames.

### named (recommended)

1. In the Cloudflare dashboard create a tunnel and a public hostname.
2. Public hostname service: `HTTP` → `localhost:8793`.
3. Copy the tunnel token into `cloudflare_token`.
4. Set `cloudflare_hostname` to the hostname (no `https://`).
5. Set `tunnel_mode: named` and restart the add-on.

Players then always use `wss://YOUR_HOSTNAME/mc`. WebSockets work through
Cloudflare by default. This is far more stable than quick tunnels.

### none

No tunnel. Useful for LAN only. The displayed address defaults to
`ws://homeassistant.local:8793/mc`; set `public_url` if you use your own reverse
proxy.

## Import the current world

The world is intentionally not baked into the image.

1. Stop the old Minecraft server so its world is fully saved.
2. Copy the world folders to HA's `/share/eaglercraft/`:

   ```bash
   # from the machine that currently runs the server
   ssh root@homeassistant.local 'mkdir -p /share/eaglercraft'
   scp -r ~/Eaglercraft/server-1.17.1/world \
          ~/Eaglercraft/server-1.17.1/world_nether \
          ~/Eaglercraft/server-1.17.1/world_the_end \
          root@homeassistant.local:/share/eaglercraft/
   ```

   Or use the **Samba** or **SSH** add-on and copy them into
   `/share/eaglercraft/`.

3. In the add-on configuration set `import_world: true` and start it once.
4. After the log says `Imported world`, set `import_world: false` and restart.

Only import into an empty `/data/server`. To replace an existing world, stop the
add-on, delete `/data/server/world*`, then import again.

Player inventories, advancements, and stats live inside `world/playerdata` and
`world/stats`, so they come along with the world folders. `ops.json` and
`server.properties` are separate; the add-on ships the current ones, and edits
in `/data/server` persist.

## Ports and conflicts

The add-on maps:

- `25565/tcp` — Paper (LAN/direct Java clients, optional)
- `8793/tcp` — web clients and WebSocket proxy

If the old server still runs on the HA host, uninstall/stop it first or the
`25565` port mapping will conflict.

## Backups

`backup: cold` stops the add-on during HA backups for a consistent world save.
The world is inside `/data`, so HA snapshots include it — expect snapshots to
grow by roughly the world size (~300 MB now). Exclude the add-on from automatic
backups if that is too large, and back up `/data/server/world*` separately.

## Notes

- One server process per add-on; do not run two copies against the same `/data`.
- RCON stays inside the container and is never exposed.
- `doMobSpawning=false`, `keepInventory=true`, and the other gamerules are stored
  in the world, so they survive migration.
- Java and Bedrock are different; this add-on is Java/Eaglercraft only.
- HA restarts and add-on updates disconnect players.

## Troubleshooting

- **Add-on refuses to install / "image not supported":** HA OS is 32-bit. Run
  `uname -m`; it must report `aarch64`, not `armv7l`.
- **First start is slow:** Paperclip downloads the vanilla 1.17.1 jar and
  libraries on first boot (a few minutes). Later starts are much faster.
- **Netty native transport errors on the Pi:** add
  `use-native-transport=false` to `/data/server/server.properties` and restart.
- **Tunnel URL changes every restart:** that is quick-tunnel behavior. Move to
  `named` mode for a stable hostname.
- **Out of memory / lag:** lower `memory` is not the fix; reduce
  `view_distance` and `simulation_distance`, stop other add-ons, and use an SSD.
- **Port 25565 already in use:** stop the old server or remove the `25565/tcp`
  mapping; the tunnel only needs `8793`.

