# Deploying — Discord-Only Control + Render + UptimeRobot (24/7)

## 0. The model

A **session** = one Microsoft/Minecraft account + one server connection + one Discord channel. A Microsoft account can only be connected to **one server at a time** — same as playing normally — so if you have 3 accounts, you'll have 3 sessions, each with its own channel. Switching a session to a different server with `/join` disconnects it from wherever it currently is first, then connects to the new one; it never runs two connections at once.

Nothing about this — which sessions exist, which server each is on, which channel controls which — lives in an env var or a config file. It's **all created and controlled live from Discord**. The only env vars you need are for Discord itself (token, guild, role) and a few shared defaults (see `.env.example`). `npm start` brings up: the automation engine, the keep-alive HTTP server, and Discord control — all before any session exists. You create your first session from inside Discord.

## 1. Create the Discord bot

1. https://discord.com/developers/applications → **New Application**.
2. **Bot** tab → **Add Bot**. Copy the **token** (this is `DISCORD_TOKEN`) — treat it like a password.
3. Still on the **Bot** tab, enable **MESSAGE CONTENT INTENT** under Privileged Gateway Intents. Without this, the bot can't read what you type in a session's channel.
4. **OAuth2 → URL Generator**: scopes = `bot` + `applications.commands`. Permissions = at minimum *View Channel*, *Send Messages*, *Read Message History*, *Add Reactions*, *Use Slash Commands*. Open the generated URL and invite the bot to your server.
5. Right-click your server icon → **Copy Server ID**. That's `DISCORD_GUILD_ID` — optional, but without it slash commands take up to ~1 hour to appear (global registration); with it they appear instantly.
6. (Recommended) **Server Settings → Roles** → create a role for whoever's allowed to control the bots — right-click it → **Copy Role ID**. That's `DISCORD_CONTROL_ROLE_ID`.

You do not need to note down any channel ID — everything below is done live inside Discord.

## 2. Deploy to Render first (so there's something to talk to)

1. Push this repo to your own GitHub (private is fine).
2. Render dashboard → **New → Blueprint**, point it at the repo. It reads `render.yaml` and creates the service. (Or **New → Web Service** manually: build command `npm install`, start command `npm start`.)
3. In the service's **Environment** tab, set `DISCORD_TOKEN`, `DISCORD_GUILD_ID`, `DISCORD_CONTROL_ROLE_ID` (see `.env.example` for everything else, all optional).
4. Deploy, then open the **Logs** tab and confirm you see `Discord control connected as ...`.

Render gives the service no interactive terminal, and the bot doesn't need one — it's Discord-only by design here, nothing to configure for that.

## 3. Create your 3 sessions, from Discord

In whichever channel should control your first account, run:

```
/newsession id:bot1
```

This creates the session and **automatically binds the current channel to it** — no separate `/setchannel` needed for a brand-new session. Repeat in two other channels for `bot2` and `bot3`:

```
/newsession id:bot2
/newsession id:bot3
```

Each of the three now has its own channel: typing plain chat, `/servercommand`, or `.botcommand` directly in `bot1`'s channel only affects `bot1`; same for the other two. Run `/sessions` any time to see the full list with connection status.

## 4. Connect each one to a server

In `bot1`'s channel:

```
/join address:trashsmp.net
```

Watch the Render **Logs** tab — the first time any session connects, a Microsoft device-code login link appears there:

```
To sign in, use a web browser to open the page https://www.microsoft.com/link
and use the code XXXXXXXX
```

Open that on any browser, enter the code, sign in with that account's Minecraft login. The `/join` command shows "thinking" in Discord while this is pending — that's expected, not stuck; it resolves once you approve or after a 5-minute timeout if you don't. Repeat `/join` in `bot2`'s and `bot3`'s channels with their own servers (can be the same server or different ones — doesn't matter, they're independent accounts). After the first login, tokens are cached in `.auth_cache/<id>/` — you won't need to log in again for that account, as long as that folder survives restarts (see the persistent disk section below).

## 5. Full command list

All work identically typed directly in a session's bound channel, or as slash commands from anywhere (slash commands take an optional `session:` — omit it to target whichever session the current channel is bound to):

| Command | What it does |
|---|---|
| `/newsession id:<name> [account:<label>]` | Create a session, auto-binds this channel to it |
| `/setchannel session:<id>` | (Re)bind this channel to an existing session |
| `/setlogschannel` | Bind this channel to receive error reports |
| `/sessions` | List every session, its channel, its connection status (no role needed) |
| `/removesession session:<id>` | Stop and delete a session |
| `/join address:<ip> [port:] [session:]` | Connect a session to a server |
| `/leave [session:]` | Disconnect; stays online; auto-reconnect paused |
| `/status [session:]` | Health, hunger, position, uptime (no role needed) |
| `/reconnect [session:]` | Force a fresh disconnect + reconnect |
| `/say message:<text> [session:]` | Chat message or `/command`, sent exactly as typed |
| `/setjoincommand command:<text> [session:]` | Auto-run a command ~5s after every connect/reconnect (e.g. lobby → survival) |
| `/autojoin action:<on\|off> [session:]` | Pause/resume the saved auto-join command without retyping it |

Plus everything from the `.command` list in the README (`.afk on`, `.hit`, `.sell`, `.tpa`, etc.) — type them directly in a session's channel.

`session:` fields autocomplete with your current session IDs as you type.

## 6. Auto-join command — lobby → survival after every reconnect

This is for exactly the scenario where a server restarts while you're standing in the lobby, the bot auto-reconnects, and lands back in the lobby instead of survival:

```
/setjoincommand command:/survival session:bot1
```

From then on, ~5 seconds after `bot1` spawns into the world — whether from a manual `/join` **or** an automatic reconnect after a server restart — it runs `/survival` for you. The 5-second delay is deliberate: sending a command the instant you spawn is a common way for it to get dropped, since the server hasn't finished loading your player in yet.

- `command:` can be a server command (`/survival`) or a bot command (`.warp survival`) — same parsing as typing it directly in the channel.
- `/autojoin action:off` pauses it without deleting the saved command — turn it back on any time with `/autojoin action:on`, no need to retype it. This is the on/off switch: leave it off while you want to just sit in the lobby, flip it on when you don't.
- If two connects happen in quick succession (a flaky reconnect loop), only the first triggers the command — it won't fire twice within the same 5-second window.
- `/sessions` shows each session's auto-join command and whether it's currently on or off.
- Survives restarts the same way the rest of a session does — see the persistent disk section below.

## 7. Role permission

With `DISCORD_CONTROL_ROLE_ID` set, only members with that role can use `/newsession`, `/setchannel`, `/setlogschannel`, `/removesession`, `/join`, `/leave`, `/reconnect`, `/say`, `/setjoincommand`, `/autojoin` — or type directly in a session's channel (anyone without the role gets a ⛔ reaction instead of the message being executed). `/status` and `/sessions` stay open to everyone regardless, since they're read-only. Leave the env var empty and every command is open to anyone who can see the bot.

## 8. Error reporting — `/setlogschannel`

Run `/setlogschannel` in whichever channel you want error reports in (a dedicated `#bot-logs` channel works well). From then on, this channel gets a red embed whenever: a Microsoft login/auth-cache restore fails, a session gives up reconnecting after `RECONNECT_MAX_RETRIES` attempts, a `/join` fails, an auto-join command fails to run, or anything crashes unexpectedly — so you find out from Discord, not by digging through Render logs. Until you set this, those errors still happen and still get logged to Render's Logs tab, they just don't show up in Discord.

## 9. Persistent disk — don't skip this


Render's web services have an **ephemeral filesystem** by default: every redeploy or restart wipes it, deleting every session's `.auth_cache/<id>/` (and the sessions/channel-binding list itself) — meaning you'd have to redo the Microsoft logins **and** recreate every session with `/newsession` from scratch. `render.yaml` already attaches a small **persistent disk** at `.auth_cache` to prevent this (Free plan doesn't support persistent disks — you need Starter or higher). If you deployed manually instead of the blueprint, add one yourself: Render dashboard → your service → **Disks** → **Add Disk**, mount path `.auth_cache`, 1 GB is plenty for several accounts.

On the free plan without a disk, you'll need to redo `/newsession` + the Microsoft logins after every redeploy/restart.

### Free plan alternative for auth (not sessions) — `MC_AUTH_CACHE_B64_<ID>`

No persistent disk on Free? After a session's first successful login, watch the Render logs for:

```
[AuthCacheSync:bot1] Copy this into a Render env var named MC_AUTH_CACHE_B64_BOT1 so future restarts skip login:
MC_AUTH_CACHE_B64_BOT1=eyJC...(long string)...
```

Copy that value into a Render env var with that exact name (one per session — `_BOT1`, `_BOT2`, `_BOT3`). Every future boot restores that session's login from it, skipping the Microsoft prompt again — as long as the refresh token is still valid. This does **not** cover the sessions list itself (which server, which channel) — on Free without a disk, you'll still need to re-run `/newsession`/`/join`/`/setchannel` after a restart; only the login step is skippable this way.

## 10. Keep it alive 24/7 with UptimeRobot

Render's free/starter web services spin down after ~15 minutes with no incoming HTTP traffic. The bot binds a tiny health-check server to Render's `$PORT` (`src/keepalive.js`) specifically for this — it reports every session's connection state.

1. https://uptimerobot.com → **Add New Monitor**.
2. Monitor type: **HTTP(s)**.
3. URL: `https://<your-render-service>.onrender.com/health`
4. Monitoring interval: 5 minutes.
5. Save.

This keeps the process itself awake. It doesn't guarantee any individual session's Minecraft connection never drops — that's `RECONNECT_MAX_RETRIES` and the 🟠/🟢 announcements in that session's channel, plus `/setlogschannel` for anything that needed a human.

## 11. What changed from earlier versions of this project

The multi-account design settled here: **1 Microsoft account = 1 session = 1 server at a time**, matching how Bedrock login actually works — there's no attempt to connect one account to two servers simultaneously. Everything is created live from Discord (`/newsession`, `/setchannel`, `/setlogschannel`) rather than env vars, so nothing about your servers or channels needs to be redeployed to change. Also fixed in this version: reconnect now stops after 5 attempts by default (was unlimited-ish before); every slash command is wrapped so it can never get stuck on "thinking" even if something throws; in-game system/plugin messages with no real sender no longer show `undefined` and now have their §-color-codes reliably stripped; `/say` and the text bridge send exactly what you typed with no Discord username ever prefixed onto it; and auth-cache/login failures now show up as an error embed in your `/setlogschannel` channel instead of only in Render's logs.

Two dead/unused folders left over from the original repo were removed entirely: `src/auth/` (a custom Microsoft auth implementation that was never actually wired into the real connection path — the bot has always authenticated through `bedrock-protocol`'s own built-in auth instead) and `src/ui/` (an unused terminal component only referenced by its own test). A real bug from an earlier version of this rewrite was also caught and fixed: sessions saved before a restart weren't actually being restored on boot due to a function-name mismatch between `main.js` and `discord/control.js` — confirmed fixed by simulating a full restart with 3 saved sessions and checking they all come back with their servers intact.

Also fixed: three different hardcoded "Minecraft version" fallbacks in the codebase had drifted out of sync with each other and with what servers currently require, which is what caused "Outdated Bedrock client" kicks. There's now exactly one place that constant lives (`TESTED_LATEST_VERSION` in `src/protocol/client.js`), and everywhere else defaults to `'latest'`, which resolves to it. And the Microsoft device-code login link now also gets posted to your `/setlogschannel` channel (as a blue info embed) the moment it's needed, instead of only appearing in Render's raw server logs.

Latest addition: `/setjoincommand` + `/autojoin`, for the "server restarted, bot dropped back into the lobby" problem — verified with a real timed test (waited out the actual 5-second delay), including the debounce (rapid double-spawn only fires once) and the on/off toggle keeping the saved command when turned off.

Also added: fixed the missing Bedrock death/respawn handshake (the server sends a `respawn` packet and expects one back; without it a player stays permanently invisible with chat disabled after dying — no teleport or kick fixes it, only this handshake does); a same-Microsoft-account barrier (if a session's authenticated XUID matches another currently-connected session's, the newer one is auto-disconnected with a clear message, since one Xbox account can only be in one place at a time); `.` bot-command output (`.afk`, `.auto`, etc.) now actually reaches Discord instead of only Render's logs; and `/help`.

Newest addition: a second, independent GUI-click-loop sell mode (`/sellgui`, `/setsellclicks`, `/guiinfo`) for servers whose sell GUI has no single confirm button — place items, click a configured fixed sequence of slots, repeat, even with an empty inventory, auto-resuming after reconnects/restarts and self-restarting every 15 minutes as a safety net. Plus `/guiclick` for one-off GUI interactions like accepting a `/tpa` menu (run a command, wait, click a slot). All three of `.sell`/`.ahsell`/`/sellgui` are mutually exclusive — enabling one force-disables the other two, since all three would otherwise fight over the same inventory/GUI. Verified end-to-end: config persists through a full process restart and resumes automatically, the command→delay→click sequence for `/guiclick` was timed and confirmed accurate, and a forced mid-command crash still produces a clean Discord reply rather than a stuck "thinking" state.

Latest fixes: **the AFK jump was silently doing nothing on modern servers** — it only ever sent an old pre-1.21.80 packet type that current servers generally ignore; now routed through the same mechanism the look-around part already used correctly, with the old packet kept as a fallback for servers pinned to an older version. **Discord going offline while Render stayed "live"** — traced to `uncaughtException`/`unhandledRejection` handlers that logged but never exited; per Node's own guidance that leaves the process in an undefined state, which was silently killing the Discord gateway connection while the separate keep-alive HTTP server kept responding fine. Now they exit cleanly and let `start.js`'s existing supervisor restart everything properly — audited every interval/timer in the codebase first to make sure none of them could turn this into a crash loop. Also fixed a Node-specific gotcha in `log_bus.js` that could crash `test_bot.js` (or any Discord-free run) the moment an error was ever reported, before Discord's real listener existed.

`/sellguidebug` was renamed to **`/guiinfo`**, and GUI open/content/close auto-announcing (previously always-on and reported as spammy) is now **off by default** — turn it on with `/guiinfo action:on`, and optionally route it to its own channel with `/setguiinfochannel` instead of the session's main one. `/guiinfo` also now remembers the last GUI it saw, so it's still useful even after the GUI has already closed by the time you run it. `/sellgui` now tracks and reports cycle stats (success/fail counts, items moved, last error) and proactively alerts the logs channel if it goes several cycles without a successful click. `/guiclick` gained a `dryrun` option to preview a click without risking a real item/money loss. Also removed a fully dead, unreferenced `automation/actions/jump.js` left over from an earlier architecture — it used a different, non-working packet approach and was never wired into anything.

**Found and fixed a second cause of "Discord goes offline/unresponsive after a couple hours while Render still shows the service running"**: the Discord client never configured cache limits, which is a well-documented discord.js issue for long-running bots — by default it caches essentially every message, user, member, presence, reaction, etc. it ever sees, unbounded. Over hours of real traffic that grows enough to cause long GC pauses, which stall the whole event loop — explaining both symptoms exactly: brief stalls show up as "The application did not respond" on slash commands (Discord's 3-second ACK window expires because nothing can run fast enough), and severe enough stalls eventually miss the gateway heartbeat too (shows fully offline). Fixed with `Options.cacheWithLimits` + a message sweeper, capping or zeroing every cache category this bot doesn't need — confirmed safe specifically because this bot never listens to `userUpdate`/`presenceUpdate`/reaction events, which is the one documented case where trimming these caches can cause other problems.

Also did a large dead-code sweep: an entire second, never-wired-in packet-serialization layer (`protocol/serializers/`, `protocol/handlers/`, `protocol/outgoing_queue.js`, `protocol/profiles/` — a whole unused version-negotiation/profile system, `protocol/serializer.js`) plus a matching unused Redux-style `state/reducers/` layer were all confirmed (by grepping every real call site) to never be touched by `protocol/client.js` or `state/index.js` — the actual code that runs the bot builds and sends every packet directly via `bedrock-protocol`'s own client instead. Removed all of it (~26 files) along with its dedicated dead test suites; kept the real Encryption tests that were sitting in the same test file as the dead handler tests. Full test suite still runs clean (Core/RakNet/Handlers/Reconnect all pass; Gameplay can't run in a sandbox without `bedrock-protocol`'s native dependency installed, unrelated to this cleanup).
