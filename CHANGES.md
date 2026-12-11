# Inventory click (/guiclick action:inv, macro invclick, /inv)

- `/guiclick action:inv|gui slot:` — **inv** uses (right-clicks) an item from the bot's own inventory, e.g. a server-selector compass. Slots 0-8 = hotbar (selected then used); 9-35 are moved into the hotbar first (empty hotbar slot, else swapped with the held one). **gui** = old behaviour (click a slot in the open GUI). Slot option suggests the real items. After an inv use, the GUI it opens is shown automatically.
- Macro step `invclick <slot>` (also `inv click <slot>`, `use <slot>`) — works in `/macro add` (with inventory suggestions) and `/macro script`, e.g. `invclick 0 | waitgui | click 13`.
- `/inv [session:]` — lists inventory items + slot numbers, posted to the `/setguiinfochannel` channel if set. Self-contained in `src/discord/inv_command.js`; to remove it delete that file and the `// [inv-command]` lines in `control.js`.
- Click packet fixed for BattlePie (was kicked "Invalid packet received!"): item-use `face` is 0 (255 got the kick), the held item is sent as-is, and the slot is selected with `mob_equipment` minus its `stack_id` (`selectHotbarSlot` in `protocol/client.js`). Test: `npm run test:invclick`.

# Transport update — RakNet + NetherNet (commit b8e7cfc applied + automatic selection)

Applied from BIGSUS24/Bedrock-automation commit `b8e7cfc`: NetherNet over HTTP signalling for Bedrock 26.50+ servers
(see `NETHERNET.md` for how it was found), the pre-spawn-close fix, `cherrycraft.config.json`. Nothing else in the bot changed.

## What you type
Still just `/join address port`. The bot picks the transport itself:

1. It asks the server `GET https://<host>:<port>/v1/join`. A NetherNet server answers `transportLayer: 2`
   → NetherNet is tried **first** (no 45s RakNet wait); the protocol number in that answer picks the game version.
2. Otherwise RakNet is tried first, exactly as before (native → pure-JS retry → version auto-detect).
3. If RakNet fails because the server can't be reached (no answer / timeout / dropped during login) → **NetherNet is tried**.
   If NetherNet fails → RakNet is tried (when NetherNet went first). A kick/ban/whitelist/auth error never switches transport.
4. The transport that worked is remembered per server (`.auth_cache/version_cache.json`) and tried first next time.

`server.transport` in a config file (or env `MC_SERVER_TRANSPORT`) can force it: `auto` (default) · `raknet` · `nethernet`.
(The commit's own default was RakNet-only when unset; here unset = `auto`. `raknet` restores that.)

## Discord logs channel
`⚠️ RakNet could not join … Trying NetherNet now…` · `✅ … joined over NetherNet — RakNet had failed: …` ·
`❌ NetherNet also failed …`. If both fail, the normal connection report shows both errors and explains each
(HTTP 401 = identity refused, 400/404 = not a NetherNet server, UDP blocked, …). One message per kind per minute.

## Fixes after the first field log
- **Crash fixed:** a NetherNet HTTPS request that timed out *after* the attempt had been abandoned emitted `error` on a client with
  no listeners → `Unhandled rejection` → process exit + supervisor restart. The signalling handler can no longer reject.
- **Cloudflare detection:** if the server hostname resolves to a Cloudflare proxy IP (e.g. `104.21.x.x`), the logs channel says so —
  Cloudflare's proxy does not forward Minecraft UDP / port 19132, so neither transport can ever work through it; use the origin IP.

## Files
- `src/protocol/nethernet_http.js` — from the commit, plus `probeServer()` and a fix for offline mode (the hook was installed
  after `createClient()` had already started connecting, so no offer was ever sent; Microsoft-auth mode was unaffected).
- `src/protocol/client.js` — `connect()` runs an ordered list of transports; the old version-retry loop is now
  `_runVersionAttempts()` (same behaviour for RakNet); `_connectOnce({transport})`; close-before-spawn fix (current client only).
- `src/protocol/version_resolver.js` — `VersionCache` remembers the working transport.
- `src/diagnostics.js`, `src/main.js` — NetherNet explanations / hint.
- `src/tests/versions/index.js` — two RakNet-only tests now set `transport: 'raknet'` (their subject is the RakNet retry loop).
- New tests: `npm run test:nethernet`.

# Changes in v2.1.0

## Requirements
- **Node 24+** (bedrock-protocol >= 3.60 requires it). `render.yaml` sets `NODE_VERSION=24`.
- `bedrock-protocol` **3.61.0** (supports Bedrock up to 1.26.60; 1.26.62 uses the same protocol) and `minecraft-data` 3.119.
  `package-lock.json` is now in sync with `package.json` (the old lock pinned 3.56.1 while package.json asked for ^3.57.0).
- Needs `git` at install time (bedrock-protocol pulls `prismarine-xbox-services` from GitHub).

## Version auto-detect (no more typing `version:` on /join)
Leave `version` empty (or `latest`/`auto`). The bot now:
1. pings the server up to 3x (2.5s each) — was: once, 1s;
2. maps the server's **protocol number** to the closest version bedrock-protocol supports (1.26.62 -> 1.26.60);
3. if the ping fails, reuses the last version that worked on that host (`.auth_cache/version_cache.json`);
4. if the server answers "client outdated / too new" (play_status) or the kick says so, **automatically tries the
   neighbouring version** (up to 6 tries) and remembers the one that works;
5. never follows the port a server advertises in its pong (behind Docker/Pterodactyl that is the *internal* port).
`/status` shows the active version and how it was found. Tunables: `VERSION_PING_ATTEMPTS`, `VERSION_PING_TIMEOUT_MS`,
`VERSION_MAX_ATTEMPTS`, `LOGIN_SPAWN_TIMEOUT_MS` (see `.env.example`).

Also: a login that stalls after authentication now fails after 120s (was 300s), and a server that drops the connection
mid-login is detected immediately instead of hanging.

## Macros
**Easiest way: `/macro build name:<name>`** — posts a panel. A dropdown lists the *real* slots (with item names) of the GUI
that is open right now; tap one to add a click. Buttons: ⏱ Wait 1s/3s, 📥 Put inventory, ❌ Close GUI, 📂 Open GUI… (asks for
the command, e.g. `/sell`, adds command + wait-for-GUI), ⌨ Command…, 💬 Say…, ↩ Undo, 🔄 Refresh, ✅ Done
(→ ▶ Run once / 🔁 Loop every 5s / ⏹ Stop). **Live mode** (default) also executes each step as you add it, so the next
screen is real; switch it off to only record.

`/macro` (Discord) and `.macro` (chat/CLI). A macro is a named list of steps:

| step | meaning |
|---|---|
| `click <slot>` | click a slot in the open GUI |
| `clickname <text>` | click the GUI item whose name contains the text |
| `wait <ms or 2s>` | pause |
| `cmd /command` (or just `/command`) | run a server command |
| `open /command` | `cmd` + `waitgui` |
| `waitgui [ms]` | wait until a GUI opens (default 6s) |
| `put [invSlot]` | move inventory items into the open GUI (all, or one slot) |
| `close` | close the GUI |
| `say <text>` | chat message |

- `/macro add name: action: [value:]` — one step at a time. **Suggestions** appear while typing: actions (the sensible next
  step is starred), the *real* slot numbers + item names of the GUI that is open right now, wait times, commands you
  already used. After each add the bot suggests what to add next.
- `/macro script name: steps:` — whole macro: `open /sell | put | click 13 | wait 1s | close`
- `/macro show | list | undo | delstep | delete`, `/macro run`, `/macro loop name: [seconds:]`, `/macro stop`, `/macro status`
- Macros and the armed loop are saved per session and come back after a restart/reconnect.
- **Priority:** running another macro or `/guiclick` while a loop macro is going **pauses the loop** (an in-flight
  iteration is cancelled at the next step and its GUI closed), runs, then **the loop resumes by itself**.
- `/status` shows `Macro: idle / RUNNING step 3/6`, `Macro loop: LOOP / PAUSED for <x> / ARMED (waiting for reconnect)`,
  and the last run's result.

## Debugging in Discord (`/debug`, automatic failure reports)
Everything the bot knows about a failing join now shows up in the channel set with **`/setlogschannel`** — not only in the terminal:
- **Automatic:** when a `/join` or the first connect fails (and when it still can't connect after 5 retries) the logs channel gets a
  **Connection report**: what failed, **what it means and what to do**, a timeline of the last steps (DNS, native ping, plain-UDP ping,
  version chosen, backend, auth finished, first packet from the server, spawn…), and a check of **your machine**: Node too old, running
  in **WSL**, **VPN/virtual adapters** (WARP, Proton, Nord, Hyper-V/WSL, VMware…), no network adapter. At most one per minute per session.
- **`/debug mode:on`** — every connection step is posted live to the logs channel (capped at 30 lines/min). `off` stops it.
- **`/debug mode:report`** — send the report right now (also shown in the channel where you typed it).

## Servers that never answer (e.g. "Login did not complete within 120s")
- New **`/ping address: [port:]`**: from the bot's own machine it checks DNS, native RakNet and a plain-UDP ping and says
  what is wrong (server offline / blocks your host / only native RakNet can't reach it).
- If native RakNet gets no answer but the plain-UDP ping does, the bot switches to the **pure-JS RakNet backend** for that
  server automatically (remembered per server in `.auth_cache/version_cache.json`). A connect that gets no answer is also
  retried once with the JS backend.
- A server that sends no packet at all now fails after 45s as **"No answer from host:port — the server never replied over
  UDP"** (`RAKNET_ANSWER_TIMEOUT_MS`). The old message "Login did not complete … after connecting" was misleading: nothing
  had connected.

## Bug fixes
- **Honest error when the server never answers:** a server that sends no packet at all within 45s (`RAKNET_ANSWER_TIMEOUT_MS`)
  now fails as `No answer from host:port — the server never replied over UDP` with a hint (server offline / wrong port /
  host IP blocked, common for cloud hosts). Before, this showed up as the misleading "Login did not complete within 120s
  after connecting" even though nothing had connected.
- **Overlapping connects (seen in your log):** a `/join` or `/leave` while an earlier attempt was still pinging/logging in
  started a second connect in parallel (two "Connecting to…" with different versions), and a manual `/leave` during login
  still triggered a reconnect. Now only the newest connect may proceed; older ones are cancelled cleanly
  (`CONNECT_ABORTED`) and never trigger a reconnect.
- Ping errors are now real (`Ping timed out`) instead of "All promises were rejected".
- If you typed Java's default port **25565** and nothing answers, the bot checks Bedrock's **19132** on the same host and
  uses it if a Bedrock server answers there (and tells you). Other ports are never changed automatically.
- **Features showed ON but never ran after a reconnect:** `.hit`/`.eat`/`.sell` turned on at runtime stayed registered
  but the scheduler was not restarted after `stop()`/`start()`, so they never fired again. Fixed.
- `/sellgui` status no longer flashes OFF during its 15-minute self-restart, and a macro holding the GUI lock is no
  longer reported as "selling".
- Misleading "Reconnect gave up after 5 attempts" (it keeps retrying forever by design) — message corrected.
- Connect timeouts now carry a hint (25565 is Java's default port; Bedrock is usually 19132; UDP must be allowed).
- `package.json` scripts `test:protocol` / `test:queues` pointed at folders that never existed — removed.

## Known / not changed
- 3 pre-existing failing tests in `src/tests/gameplay` (pull/mining) — they fail identically on the old dependency set.
- `c.on('connect')` / `c.on('login')` in `protocol/client.js` never fire with bedrock-protocol (neither 3.56 nor 3.61 emit
  them), so `profile`/XUID (used by the "same account in two sessions" guard) is never populated. Left as-is to avoid
  changing behaviour.
