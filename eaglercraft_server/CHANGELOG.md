# Changelog

## 0.1.7

### Changed

- Offline singleplayer downloads now include both the 1.12.2 and 26.2 clients;
  both are self-contained HTML files (26.2 embeds its assets/sounds payloads
  inline). The old 1.8.8 client remains multiplayer-only.

## 0.1.6

### Added

- Offline singleplayer download on the landing page for the self-contained
  1.12.2 client HTML (all assets embedded; no internet needed once saved).

## 0.1.5

### Added

- EaglercraftX voice service enabled by default (STUN only; the retired
  `openrelay.metered.ca` TURN entries were removed).

### Fixed

- EaglercraftX voice and skin settings now ship from the add-on image and are
  refreshed into `/data` on every start, so version updates take effect without
  deleting persistent data.
- Custom Eagler skin rendering: updated ViaVersion, ViaBackwards, ViaRewind, and
  ViaRewind-Legacy-Support to releases that no longer conflict with the
  `isEaglerPlayer` GameProfile property used for Eagler-to-Eagler skins.

## 0.1.4

### Changed

- Reverted the admin console to the original command-only version.

### Removed

- Live server log view and the `/admin/log` endpoint.
- Chat mode and the Command/Chat mode selector.

## 0.1.3

### Added

- **Live server log** in `/admin` (tails the Paper log), so you can see in-game
  chat and server events in real time.
- **Chat mode** in the admin console: messages are sent as `say [Console] ...`,
  so you can talk to players without using raw server commands.
- `/admin/log` endpoint (password-protected) for streaming log updates to the
  console UI.

### Changed

- The admin console now shows a Command/Chat mode selector and a “Follow live
  log” toggle.
- Console command execution still uses RCON; chat uses RCON `say` with a
  `[Console]` prefix.

## 0.1.2

### Added

- Password-protected **web admin console** at `/admin`, linked from the landing
  page. It runs Paper console commands through the server's local RCON, so the
  RCON port stays inside the add-on and is never exposed.
  - Username `admin`; password from `admin_password`, falling back to
    `rcon_password` when that option is empty.
  - Command output pane, up/down command history, and a running/ready status.
  - Cross-site POSTs are rejected, and failed logins are delayed to slow
    brute-force attempts.
- `admin_password` add-on option.
- `README.md` section documenting the console.

### Changed

- The landing page now links to the admin console.
- The web proxy starts the admin console only when a password is configured
  (RCON password is always available).

## 0.1.1

### Added

- **Stable `workers.dev` address** for quick tunnels. The add-on pushes the
  current `*.trycloudflare.com` hostname to the companion Cloudflare Worker
  `/update` endpoint whenever it starts a new tunnel.
- `worker_update_url` and `worker_update_secret` add-on options.
- The Worker stores the hostname in KV, redirects the stable URL to the live
  tunnel, and serves the current `wss://…/mc` address at `/address`.

### Fixed

- Players no longer need a bookmark update every time the add-on restarts; the
  stable URL always points at the current quick tunnel.

## 0.1.0

### Added

- Initial Home Assistant add-on for the browser-playable Paper 1.17.1 +
  EaglercraftXServer stack (WorldEdit, VeinMiner, ViaVersion/ViaRewind/
  ViaBackwards).
- Node web proxy with clients at `/play`, `/play262`, and `/play18`, plus
  `/skins` and the `/mc` WebSocket endpoint.
- Cloudflare tunnel modes `quick` (default), `named`, and `none`, plus a
  `public_url` override for custom reverse proxies.
- Optional world import from `/share/eaglercraft/` and persistent server data
  in `/data` across add-on updates.
- Internal RCON on port `25575` for add-on management.
