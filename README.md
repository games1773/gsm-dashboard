# GSM — Game Server Management Dashboard

A self-hosted control room for game servers: start/stop/restart, live console,
resource graphs, backups, scheduled tasks, a safe file manager, and tunnels
that turn a local game port into a shareable address without router changes.

Inspired by [Crafty Controller](https://craftycontrol.com/) and
[e4mc](https://e4mc.link/). Accounts can be created from the sign-in page,
with SQLite storage, dark UI and WebSocket updates.

## Run it

The Windows app can download Java and Node.js on its first start. Other
installations need Node.js 24 or newer. Minecraft servers also need Java 21 or
newer; recent Minecraft versions may need Java 25. `ngrok` or `cloudflared` are
optional and only needed for public tunnels.

1. Get the code:

   ```bash
   git clone https://github.com/games1773/gsm-dashboard.git
   cd gsm-dashboard
   ```

   No git? Use **Code → Download ZIP** on the repo page and unpack it.

2. Install the packages: `npm ci`

3. Build the web page: `npm run build`

4. Start the dashboard: `npm start`

5. Open **http://127.0.0.1:8080** and create the admin account on the first
   screen. There is no default password.

6. Open **Servers → New server**. Choose **Vanilla** or **Paper**, a version
   and a memory size. Accept the Minecraft EULA, then press
   **Create & download**. On Paper you can also add Geyser with Floodgate for
   Bedrock clients and choose the Bedrock UDP port.

7. Press **Start server** on the server card when the download finishes.

The dashboard binds to loopback by default, so only this computer can open it.
Keep it there unless you put a TLS reverse proxy in front of it. To open it
from another device on your network, set `HOST=0.0.0.0`. To use another port,
set `PORT`; on Windows PowerShell, `$env:PORT=3000; npm start`.

All data stays in `data/` next to the code: the database, server files and
backups. Copy that folder to move the setup. Keep the project folder somewhere
your user can write, such as your user folder; the dashboard creates `data/`
next to the code. Stop the dashboard with `Ctrl+C`.

The Overview page shows the Java and Bedrock addresses for each server.
Minecraft players join at the Java address, by default `<your-LAN-IP>:25565`.
Bedrock players join at the Bedrock address, by default `<your-LAN-IP>:19132`,
when the server has Geyser; keep that UDP port open in the firewall. You choose
both ports when you create the server.

On Windows, you can skip steps 2 to 4. Double-click **GSM Dashboard.bat** in
the project folder. It installs the packages, builds the page, starts the
dashboard and opens your browser. The same window shows the server log; press
`Ctrl+C` there to stop the dashboard. This launcher is not a standalone
program: Node.js must be installed. You can also run `node scripts/launch.mjs`
on Linux or macOS.

```
┌──────────── dashboard (127.0.0.1:8080) ────────────┐
│  React UI  ⇄  REST /api  +  WebSocket /ws          │
│                         │                          │
│  Process Manager ── stdin/stdout ── game server     │
│  Tunnel Manager  ── TCP relay / ngrok / cloudflared │
│  Scheduler + Backup engine                          │
│  SQLite (users, servers, backups, schedules, logs) │
└─────────────────────────────────────────────────────┘
```

## Features

- **Server lifecycle** — create, edit, clone and delete servers. Start, stop
  (console command, then terminate, then kill), restart, kill, and send console
  commands. Crash auto-restart with backoff and an attempt limit.
- **Live console** — WebSocket streaming with a history buffer, command history
  (↑/↓), search, stream and log-level filters, auto-scroll, clear, export.
  It reconnects by itself after sleep, a dropped connection or a network
  change, and shows a warning when the stream is paused.
- **Metrics** — CPU (% of one core), resident memory, uptime, PID and state
  sampled every 2 seconds. Windows, Linux and macOS samplers.
- **Built-in tunneling** — per-server toggle, provider-pluggable
  (`mock` local TCP relay, `ngrok`, `cloudflared`, custom CLI), state display,
  local target, public address, session timer, copy button, QR share card, and
  auto-start/stop with the server.
- **Backups** — manual or scheduled `.tar.gz` archives, retention limit,
  download, restore, delete. Restores stop the server first and leave it
  stopped.
- **File manager** — browse the whole server folder, edit text/config files,
  create folders, upload, download and delete. Path traversal and symlink
  escapes are rejected.
- **Schedules** — cron tasks for backup, restart, start, stop or a console
  command, with enable/disable, Run now, and run history.
- **Operations UI** — dark-mode-first, responsive, distinct server vs tunnel
  states, error banners, empty states, and confirmation dialogs for kill,
  delete and restore.
- **Security** — first-run setup, scrypt password hashes, hashed opaque session
  tokens in HttpOnly/SameSite cookies, origin-checked writes, login rate limit,
  filtered child environments, and no shell for process spawning.

New installs start empty. The dashboard creates **Minecraft Java** servers in
the UI for now: choose **Vanilla** (official Mojang) or **Paper**, then it
downloads the server jar, writes the EULA and server properties, and sets the
start command. Paper servers can also get Geyser with Floodgate, ViaVersion and
ViaBackwards at creation. Set `GSM_SEED_DEMO=true` if you also want the example
non-Minecraft sandbox for offline testing.

## Requirements

- **Node.js 24 or newer** (tested on Node 26). The backend runs TypeScript
  directly with Node's type stripping and uses the built-in `node:sqlite`
  module, so there are **no native dependencies** and no compiler needed.
- npm (or a compatible package manager).
- **Java 21 or newer** to run Minecraft servers. Recent Minecraft releases may
  need Java 25. The dashboard downloads the server jar. The Windows app can
  also download a private Java and Node.js copy, so a new computer needs no
  manual setup.
- Optional, only for real tunnels: `ngrok` or `cloudflared` on `PATH`.
- Linux, macOS or Windows. The UI works in current Chrome, Edge or Firefox.

## Development

```bash
npm install
npm run dev
```

This starts the API with watch mode and Vite together. Open
**http://127.0.0.1:5173** (Vite proxies `/api` and `/ws` to the API).

```bash
npm run typecheck   # strict TS for server + web
npm run build       # production frontend in dist/web
npm run check       # typecheck + build
npm run smoke       # self-contained end-to-end test
npm run soak        # 75 s console stream test with a reconnect
```

## Desktop app

The dashboard can run in its own window, without a browser.

```bash
npm install
npm run desktop
```

This starts the app from the source folder and shares the project's `data`
folder with the web dashboard.

To build the Windows app:

```bash
npm run build:desktop
```

The app is in `desktop-dist/out/GSM-win32-x64/`. Keep the whole folder
together, because `GSM.exe` needs the files beside it. When the app folder is
inside this project, the app uses the project's `data` folder. If you move the
app somewhere else, it uses `%APPDATA%\GSM Dashboard\data` until you pick a
folder with **File → Choose data folder**. The app closes when you confirm;
open it again with the new folder. Do not run the app and the web dashboard at
the same time on one data folder. The app uses port 8080; if a dashboard
already answers there, it opens that one.

On the first start, the app checks for Java and Node.js. If one is missing or
too old, it asks before it downloads private copies into
`%APPDATA%\GSM Dashboard\runtime`. This needs no administrator rights. Use
**Help → Set up Java & Node.js…** to run the check again. The rest of the app
and the game servers then use these copies automatically.

## Configuration

Copy `.env.example` to `.env` (or `.env.local`). Values already set in the
environment win. All settings are optional.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Listen address. Keep loopback unless behind a reverse proxy. |
| `PORT` | `8080` | Dashboard port. |
| `DATA_DIR` | `./data` | SQLite DB, server files, backups, runtime/trash folders. |
| `SESSION_TTL_HOURS` | `168` | Session lifetime (7 days). |
| `COOKIE_SECURE` | `false` | Set `true` when served over HTTPS. |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` for client IPs. |
| `ALLOWED_ORIGINS` | unset | Extra comma-separated origins allowed for writes. |
| `GSM_ALLOW_SIGNUP` | `true` | Show the create-account option on the sign-in page. Set `false` to close sign-ups. |
| `GSM_ADMIN_USERNAME` / `GSM_ADMIN_PASSWORD` | unset | Create the first admin on startup instead of using the setup screen. Do not commit these. |
| `GSM_SEED_DEMO` | `false` | Also create the example non-Minecraft Demo Sandbox on first run. |
| `GSM_CONSOLE_BUFFER` | `3000` | Console lines kept in memory per server. |

The Local relay has no session expiry. The old `GSM_MOCK_TUNNEL_TTL_MINUTES`
setting is ignored.

Game processes receive `PORT`, `GSM_SERVER_ID`, `GSM_SERVER_NAME`, and the
per-server environment variables you add in the server form. The parent
environment is filtered so dashboard secrets are not inherited.

Data on disk:

```
data/
  dashboard.db          SQLite: users, sessions, servers, backups, schedules, activity
  servers/<id>/         each server's working directory
  backups/<server-id>/  tar.gz archives
  logs/  runtime.json   process registry used to reap orphans
```

## Using the dashboard

### Servers

The UI creates Minecraft Java servers. Choose **Vanilla** or **Paper**, a
version and a memory limit, then accept the
[Minecraft EULA](https://aka.ms/MinecraftEULA). Vanilla downloads the official
Mojang server jar. Paper downloads the latest stable Paper build. The dashboard
writes `eula.txt` and `server.properties` with your port, sets the start command
to `java -Xms1G -Xmx<memory>M -jar server.jar nogui`, and verifies every
download. Java 21 or newer must be installed; recent releases may need Java 25.
The download needs internet access and can take a minute.

On Paper, you can add these plugin options during creation:

- **Geyser + Floodgate** lets Bedrock clients join without a Java account.
  Geyser listens on the Bedrock UDP port you choose; the default is 19132.
  Use a different port for each Geyser server on the same machine. The form
  suggests the next free Bedrock port. Geyser needs Paper 1.20.5 or newer.
- **ViaVersion** lets newer Java clients join an older server.
- **ViaBackwards** lets older Java clients join a newer server. It needs
  ViaVersion, so the dashboard adds ViaVersion too.

Older Paper versions also get ViaVersion automatically when you select Geyser.
Floodgate is installed with Geyser. It creates its key on the first start, and
Geyser uses that key automatically. The plugins are downloaded from PaperMC
Hangar and GeyserMC. They do not update automatically.

The server card shows the Bedrock port when the server has a Geyser config. To
change the port after creation, stop the server, edit
`plugins/Geyser-Spigot/config.yml`, then start it. The dashboard writes this
config at creation. A cloned Geyser server gets its own free Bedrock port.

If an older Java server has no jar, press **Install server.jar** on its card.
That action installs the official Vanilla jar and keeps the world and other
files. It only works while the server is stopped. Paper and plugins are chosen
when you create a new server.

The start command is parsed into an executable and argument list and spawned
**without a shell**; quote paths with spaces. You can edit the command in the
server settings after creation.

- **Stop** sends the stop command to stdin, waits up to the timeout, sends
  terminate, then kills.
- **Restart** stops then starts; it is blocked on a port conflict.
- **Kill** is immediate and asks for confirmation.
- **Auto-restart** restarts after unexpected exits with a 4-second backoff and
  stops after the configured attempts. The counter resets after a stable
  minute.
- **Clone** copies settings and (optionally) files except `logs/`, and picks the
  next free port.
- **Delete** requires typing the server name and removes files, backups,
  schedules and sessions for that server.

### Tunnels

Open **Tunnel & access**. Start a tunnel when the server is running. The page
shows provider, state (`Disconnected` / `Connecting` / `Active` / `Error`),
local target, public address, session id and session time, and a QR code.

| Provider | Use | Requirements |
| --- | --- | --- |
| **Local relay** | Offline testing and LAN sharing. A real TCP forwarder on a second port. Not reachable from the internet. No time limit. Keeps the same relay port after the first start. | None. Choose loopback or LAN binding and an optional relay port. |
| **ngrok (TCP)** | Public raw TCP for Minecraft and other TCP games. | Install ngrok and run `ngrok config add-authtoken <token>` once. |
| **Cloudflare Tunnel** | HTTP(S) quick tunnel (`*.trycloudflare.com`). Good for web maps/admin panels, **not raw TCP games**. | Install `cloudflared`. |
| **Custom CLI / relay** | Any client that prints an address: frpc, bore, playit, a named cloudflared tunnel, a self-hosted relay. | Provide a command template with `{host}`, `{port}`, `{serverName}` and an address regex. |

All providers implement one interface, so the UI and process manager do not
change when a new provider is added. CLI providers run as child processes of
the dashboard; their output appears in the **Tunnel log** console tab.
Auto-start opens the tunnel when the server enters the running state. Stopping
the server or the dashboard closes the tunnel. The Local relay has no time
limit. It saves its relay port on the first start and reuses it, so the share
address stays the same across tunnel and server restarts. A clone starts with
its own free relay port. To pick a new free relay port, set **Relay port** to 0
and start the tunnel again. CLI providers can also close at a session expiry
you set.

> `cloudflared` quick tunnels are HTTP-only. For a Minecraft/raw TCP server use
> the ngrok TCP preset or a named cloudflared tunnel with a TCP ingress rule via
> the Custom provider.

### Backups and restore

Backups are created in **Backups** or by a schedule. Each archive contains the
server folder except `logs/`. Retention keeps the newest N archives (set per
server). Restore:

1. Stops the server and its tunnel (if running).
2. Replaces the server folder contents with the archive.
3. Leaves the server **stopped** so you can inspect it before starting.

Downloads and deletes also require the authenticated session. Restores require
confirmation in the UI.

### Schedules

Schedules use standard five-field cron (`minute hour day-of-month month
day-of-week`), evaluated in the dashboard's local time zone.

| Cron | Meaning |
| --- | --- |
| `*/15 * * * *` | Every 15 minutes |
| `0 4 * * *` | Daily at 04:00 |
| `0 3 * * 1` | Mondays at 03:00 |

Tasks: `backup`, `restart`, `start`, `stop` and `command` (console broadcast
etc.). **Run now** executes immediately. Jobs only run while the dashboard
process is running; missed runs are not replayed after downtime. The scheduler
checks every 10 seconds.

## Testing

### Automated

```bash
npm run check   # strict typecheck + production build
npm run smoke   # full end-to-end test, no external services
```

`npm run smoke` starts a temporary dashboard on a random loopback port with a
temporary data folder and verifies:

1. first-run setup and session cookie,
2. creating and starting the demo server,
3. sending a console command and reading its broadcast,
4. keeping the Local relay port across tunnel and server restarts, cloning without reusing the relay port, and exchanging TCP data through the relay,
5. backup → edit file → restore → original content and stopped server,
6. creating a schedule and running a backup on demand,
7. unauthenticated (401), cross-origin write (403) and path traversal (400)
   rejection,
8. rejecting Geyser/Via on Vanilla, Geyser on old Paper, a bad or duplicate
   Bedrock port and unknown server software (400), then checking the shown
   Bedrock port and a clone's new port,
9. deleting the server and removing the temporary data.

It prints one PASS line per step and exits non-zero on failure. The test data is
deleted afterwards; it never touches `data/`.

`npm run soak` starts a temporary server that prints 10 lines per second. It
reads the console WebSocket for 75 seconds, closes and reopens the socket after
30 seconds, and fails if output ever stops for more than 10 seconds. A
successful run ends with one PASS line and exits with code 0.

`npm run build:desktop && npm run desktop:check` starts the packaged Windows
app without a window, creates a demo server with a `node` start command, and
checks that it runs and its console output arrives. It uses temporary folders
and removes them when it finishes.

```bash
npm run build:desktop && npm run desktop:runtime
```

This starts the packaged app with an empty runtime folder and a minimal `PATH`,
so it cannot find Java or Node.js. The app downloads both private copies, runs
them and writes a report. It uses about 90 MB of download and is not part of
`npm run smoke`.

```bash
node scripts/runtime-install-check.mjs
```

This downloads the private Java and Node.js copies into a temporary folder,
runs both, and removes the folder. It needs about 90 MB of download and is not
part of `npm run smoke`.

`npm run console:ui` starts a temporary dashboard, opens its console in a
hidden window, blocks the WebSocket, checks the pause warning, then allows the
connection again and checks that history and live output return. It writes two
screenshots to the system temp folder.

### Paper install check

```bash
node scripts/paper-install-check.mjs
```

This creates a temporary dashboard, downloads the latest stable Paper release
with Geyser, Floodgate, ViaVersion and ViaBackwards, starts it once, and checks
the chosen Bedrock port, the Floodgate key and the plugin load lines. Then it
deletes everything. It downloads about 70 MB and needs Java 25. It is not part
of `npm run smoke`.

### Manual walkthrough

Use `npm start` (or `npm run dev`) and log in.

1. **Server**: create a Minecraft server (Vanilla or Paper), wait for the jar
   download, then press **Start**. Watch the state chip change to Running and
   the metrics cards fill in. In the **Console**, run `say hello` and wait for
   the world to finish loading (`Done`). Try **Stop**, then **Kill** from the
   Overview page; Kill asks for confirmation.
2. **Tunnel**: with the server running, open **Tunnel & access** → **Start
   tunnel**. Copy the address and give it to a Minecraft client as `host:port`.
   For ngrok, drop the `tcp://` prefix. The built-in relay only accepts players
   on this machine or your LAN. Stop the server, open `server.properties` in
   **File manager**, change `motd`, then create a backup, edit it again and
   restore.
3. **Schedule**: create a backup task with `*/15 * * * *`, press **Run now**,
   and open **History** to see a successful run.
4. **Resilience**: stop the dashboard (Ctrl+C) while the Minecraft server is
   running. The shutdown path stops game processes and tunnels. Start it again;
   the UI reconnects automatically and no duplicate game process is left
   behind.
5. **Security**: `curl -i http://127.0.0.1:8080/api/servers` returns `401`
   without a session.

## Security notes

- The first browser to complete setup creates the first admin. More accounts
  can be created from the sign-in page while sign-ups are open; set
  `GSM_ALLOW_SIGNUP=false` to close them. Every account can manage every
  server. There is no default password and no hardcoded secret.
- Passwords are salted scrypt hashes. Session tokens are random 256-bit values;
  only their SHA-256 hashes are stored in SQLite. Cookies are `HttpOnly`,
  `SameSite=Lax`, and `Secure` when `COOKIE_SECURE=true`.
- State-changing API requests reject cross-origin `Origin` headers. Login
  failures are rate-limited per IP and username. New accounts are rate-limited
  per IP.
- File operations resolve and realpath-check every path inside the server
  folder, blocking `..` traversal, absolute paths and writes through symlinks.
- Game processes are spawned directly (no shell), with a filtered environment.
  Console input is written to stdin as data.
- Server arguments are tokenized; unsupported shell syntax is rejected.
- Child processes are tracked in `data/runtime.json`; on the next start, orphaned
  game processes from a previous crash are cleaned up.
- **Do not expose the dashboard directly to the internet.** If you need remote
  access, use a TLS reverse proxy (Caddy, nginx, Traefik) and firewall rules,
  then set `COOKIE_SECURE=true` and `TRUST_PROXY=true`. Consider a VPN instead.
- Keep `plugins/floodgate/key.pem` private. It lets Floodgate prove that a
  Bedrock player came through your setup. Do not share the key.

## Project layout

```
GSM Dashboard.bat          one-click start for Windows
server/src/
  index.ts                 wiring, HTTP server, graceful shutdown
  router.ts                tiny router, auth gate, static SPA serving
  auth.ts  db.ts  bus.ts   sessions, SQLite schema/migrations, events
  process/manager.ts       spawn/stop/kill, logs ring buffer, crash recovery
  tunnel/                  provider interface, mock relay, CLI providers, manager
  scheduler/               cron parser and task runner
  backup/                  streaming tar.gz writer/reader and backup service
  files/service.ts         traversal-safe file operations
  metrics.ts               platform CPU/memory samplers
  realtime.ts              WebSocket auth and broadcasts
  routes/                  REST endpoints
  templates/demo.ts        generated demo TCP server and configs

web/src/
  App.tsx                  boot, auth, hash routes
  components/              shell, UI primitives, icons
  views/                   Overview, Console, Files, Backups, Schedules, Access, Servers, Settings
  lib/                     API client, WebSocket store, types, formatting
  styles.css               dark design system

desktop/
  main.mjs                 Electron window, menu and app lifecycle
  runtime-setup.mjs        detects, downloads and applies Java and Node.js
  server.mjs               bundled server, made by scripts/build-server.mjs

scripts/
  launch.mjs               one-click start used by GSM Dashboard.bat
  build-server.mjs         bundles the server for the desktop app
  build-desktop.mjs        builds and packages the Windows app
  dev.mjs                  API + Vite dev runner
  smoke.mjs                end-to-end smoke test
  console-soak.mjs         long console stream and reconnect test
  desktop-node-check.mjs   packaged app Node server check
  desktop-runtime-check.mjs  packaged app Java and Node.js setup check
  console-ui-check.mjs     hidden-window console reconnect check
  runtime-install-check.mjs  manual Java and Node.js setup check
  paper-install-check.mjs  manual Paper + plugin download check
```

## Known limitations and next steps

- **Tunneling is provider-dependent.** The built-in relay does not cross NAT; it
  is for offline/LAN testing. Public addresses need ngrok, a named cloudflared
  tunnel, or another relay. cloudflared *quick* tunnels are HTTP-only. These
  tunnels forward TCP only. Bedrock uses UDP, so they do not carry Bedrock
  players; open the Bedrock UDP port on the host or use a separate UDP tunnel.
- **Minecraft Java only for new servers.** Older non-Minecraft servers still
  run. The internal smoke test sets `GSM_ALLOW_LEGACY_CREATE=true` so it can
  create its demo server through the API. Paper plugins are installed only at
  creation and do not update themselves. Each Geyser server needs its own UDP
  Bedrock port. Choose it at creation, or edit `plugins/Geyser-Spigot/config.yml`
  while the server is stopped. A clone gets its own free port.
- **The server jar download needs internet access on first create.** A failed
  download removes the half-created server. The Windows app can download Java
  and Node.js, but the web dashboard uses the copies on `PATH`.
- **No roles or account management.** Every account can manage all servers
  and settings. The schema has a `role` column, but there is no RBAC UI, user
  list, password reset for other users or audit-log viewer yet. Sign-ups are
  open unless `GSM_ALLOW_SIGNUP=false`.
- **Scheduler runs only while the dashboard is running.** Missed jobs are not
  caught up. Cron uses the host's local time zone, not per-server time zones.
- **Game integration is generic.** No RCON, query protocol, mod/plugin browser,
  player lists or Minecraft-specific graceful shutdown; use the stop command or
  a console command schedule. CPU is shown as a percentage of one core and is
  capped at 100%, so a multi-threaded server never shows more.
- **Backups** exclude the `logs/` folder. They are full archives (no
  incremental/dedupe), and restore replaces the folder rather than merging.
  Very large worlds make archives slower; no progress bar during archive
  creation yet.
- **File manager** opens UTF-8 text up to 1 MB and accepts saves up to 2 MB,
  uploads up to 256 MB, and does not include a rich diff or syntax
  highlighting. Binary previews are not supported.
- **Process cleanup** uses process groups on POSIX and `taskkill /T` on Windows.
  A game that daemonizes/reparents itself out of that tree can escape cleanup.
- **Dashboard has no HTTPS listener.** Use a reverse proxy for TLS and set
  `COOKIE_SECURE=true`.
- **Minecraft Java is the tested path.** Older generic JARs and scripts still
  run, but games that need a TTY, X11, or special signal handling may need a
  wrapper script.
- Possible next steps: RBAC and audit export, RCON/query adapters, restore
  previews, backup upload/download to S3-compatible storage, WebSocket tunnel
  providers, per-server resource limits (cgroups/Job Objects), and notifications
  (Discord/webhook) on crash or failed schedule.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `node:sqlite` or TypeScript syntax error at startup | Use Node 24+ (`node -v`). No native build is required. |
| `EADDRINUSE` | Change `PORT` in `.env`, or stop the process using it. |
| Server exits immediately | Check the console output. A Minecraft server with no jar needs **Install server.jar** on its card. In the Windows app, use **Help → Set up Java & Node.js…**. The web dashboard needs Java 21 or newer on `PATH`. |
| Tunnel errors instantly | Install the provider binary or set its absolute path in Tunnel settings. Check the **Tunnel log** tab. |
| cloudflared address works for HTTP only | That preset is HTTP. Use ngrok TCP or a named cloudflared tunnel for Minecraft. |
| Upload rejected | Default limit is 256 MB. Use the file download/upload endpoints for larger archives. |
| Restored server still stopped | By design. Review files, then start it. |
| Port conflict on start | Two servers cannot share a port. Edit one or clone (clones pick a free port). |
| Bedrock players cannot join | Check that Geyser and Floodgate appear in the console. Open the chosen UDP port in the firewall. If two servers use the same Bedrock port, stop both and change one in `plugins/Geyser-Spigot/config.yml`. |
| Metrics stay at 0% CPU | The Minecraft server is idle. Join the world or use a real workload. Sampling is every 2 s. |
| Console stops updating | Wait 40 seconds; the page reconnects by itself and shows a warning while it does. If it stays offline, restart GSM. Run `npm run soak` after a change to the console stream. |

## License

MIT. See [LICENSE](LICENSE).
