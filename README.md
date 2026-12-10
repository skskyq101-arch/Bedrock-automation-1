> **v2.1.0** — version auto-detect rewrite, `/macro` system, Node 24 + bedrock-protocol 3.61. See [CHANGES.md](CHANGES.md).

# Bedrock-Bot v3 — Complete Guide

A production-grade Minecraft Bedrock Edition bot — real Microsoft account login, real RakNet networking (not a wrapper around someone else's client), automation (anti-AFK, auto-hit, auto-eat, auto-sell), and full remote control from Discord. Runs one account or several at once, each independently, 24/7 on a free-tier host if you want.

This document explains **every feature and how the whole tool actually works**, start to finish. For copy-paste deployment steps, see **[DEPLOY.md](DEPLOY.md)**.

---

## 1. The core idea

Everything in this tool revolves around one concept: a **session**.

> **A session = one Microsoft/Minecraft account, logged in, connected to one server at a time, controlled through one Discord channel.**

A Minecraft Bedrock account can only be on one server at once — same as playing normally on your phone or console — so this tool doesn't try to fight that. If you run 3 accounts, you have 3 sessions, each fully independent: its own login, its own connection, its own automation settings, its own Discord channel. Nothing about *which* sessions exist, what server they're on, or which channel controls them lives in a config file or an environment variable — **it's all created and changed live, from inside Discord**, while the bot is running. That's the whole design philosophy here: one command (`npm start`) brings the tool online, and Discord is the steering wheel for everything after that.

---

## 2. How a session comes to life

```
/newsession id:bot1
```

Typed in whatever Discord channel you want to control this account from. Two things happen immediately:
1. A new, fully independent bot instance is created in memory (its own network connection, its own state, its own automation).
2. The channel you typed this in is automatically bound to it — from now on, that channel *is* bot1's control channel.

At this point `bot1` exists but isn't connected to any server yet — it's deliberately idle. You connect it with:

```
/join address:trashsmp.net
```

The **first time** any session ever connects, the underlying auth library needs you to approve a Microsoft login — a link and a short code get printed wherever the process's logs are (your terminal locally, or Render's Logs tab if deployed there):

```
To sign in, use a web browser to open the page https://www.microsoft.com/link
and use the code XXXXXXXX
```

You open that link on literally any device, type in the code, and sign in with the Minecraft account you want that session to use. The Discord `/join` command shows "thinking..." while this is pending — that's expected, not a bug, and it resolves the moment you approve (or times out safely after 5 minutes if you don't). Once approved, the account's login token is cached to disk at `.auth_cache/bot1/` — **that session never has to log in again**, as long as that folder survives (more on that in the persistence section below).

Repeat `/newsession` in two more channels for `bot2` and `bot3`, `/join` each to whatever server, and you have three independent accounts running in parallel, each steerable from its own channel.

---

## 3. What "controlled through Discord" actually means

Once a channel is bound to a session, that channel becomes a two-way bridge:

- **Anything you type there gets interpreted exactly like typing at a local terminal prompt.** Plain text is sent as in-game chat. Text starting with `/` is sent as a server command (`/warp spawn`). Text starting with `.` is a bot command (`.afk on`, `.sell`, `.hit off` — see the full list below). The bot reacts with ✅ or ❌ on your message so you know it went through.
- **In-game chat is mirrored back into that same channel automatically**, cleaned up: Minecraft's `§`-color codes are stripped, and system/plugin broadcast messages that have no real player sender are shown as clean plain text instead of an ugly `undefined:` prefix.
- **A parallel set of slash commands** (`/join`, `/leave`, `/status`, `/reconnect`, `/say`, and more) work from *any* channel the bot can see — each takes an optional `session:` field that defaults to whichever session the current channel is bound to, so you rarely need to specify it explicitly.

In short: you never touch a terminal for day-to-day use. Create the session, bind a channel, and from then on that channel *is* the bot.

---

## 4. Auto-join command — solving the "dropped back in the lobby" problem

This exists specifically for one situation: the server restarts while your bot is standing in the lobby, it auto-reconnects a minute later (see the reconnect section below), and lands back in the lobby instead of jumping straight back into survival like a human would.

```
/setjoincommand command:/survival session:bot1
```

From then on, **~5 seconds after `bot1` spawns into the world** — whether that's from you manually running `/join`, or from an automatic reconnect after the server restarted on its own — it runs `/survival` for you, no one needs to be watching. The 5-second delay is intentional: firing a command the instant you spawn is one of the most common ways for it to silently get dropped, because the server hasn't finished registering your player as ready yet.

You control it like a light switch, independent of the saved command text:

```
/autojoin action:off   → pauses it (command stays saved, nothing runs)
/autojoin action:on    → resumes it (no need to retype the command)
```

So if you sometimes want to just idle in the lobby and other times want it to jump straight to survival, you flip this switch rather than deleting and re-setting the command each time. A couple of safety details worth knowing: if a connection flaps rapidly (connects, drops, reconnects within a couple seconds), the command only fires once per 5-second window rather than spamming it; and if the auto-join command itself fails for some reason (typo, permission issue on the server), that failure shows up in your `/setlogschannel` channel rather than silently vanishing. `/sessions` always shows each session's current auto-join command and whether it's on or off.

---

## 5. Auto-reconnect — what happens when a connection drops

Every session watches its own connection independently. If it disconnects for any reason (server restart, kick, network hiccup), it automatically tries to reconnect with increasing delays between attempts (so it doesn't hammer the server) — by default it gives up after **5 failed attempts in a row** (`RECONNECT_MAX_RETRIES`, adjustable). If it does give up, that's reported to your `/setlogschannel` so you know to check on it manually with `/reconnect` or `/join` later — it doesn't just fail silently forever.

Two related but distinct commands:
- **`/reconnect`** — force a fresh disconnect + reconnect to whatever server it's already on. Useful if a connection feels stuck.
- **`/leave`** — disconnect and **pause** auto-reconnect deliberately. The process stays alive and Discord control keeps working; the session just sits idle until you `/join` or `/reconnect` it again. This is the right way to intentionally take a bot offline without shutting down the whole tool.

---

## 6. Automation features (per session)

Each session runs its own independent automation, toggled by typing in its channel:

| Command | What it does |
|---|---|
| `.afk on` / `.afk off` | Anti-AFK: auto-jump + random look direction, to avoid idle-kicks |
| `.afk jump 20` | Set the jump interval (seconds) |
| `.afk status` | Show current AFK settings |
| `.hit [on/off]` | Auto-hit: selects the sword slot and swings once a second |
| `.eat [on/off]` | Auto-eat: selects the food slot and holds use-item every 5 minutes |
| `.sell` | Run one sell cycle right now (dumps inventory into the `/sell` GUI) |
| `.sell on/off` | Toggle the auto-sell loop (runs every 30s) |
| `.sell debug` | Run a sell cycle with full packet-level logging, for troubleshooting |
| `.ahsell <price>` / `.ahsell off` | Start/stop listing every inventory item on the Auction House at that price |
| `.auto` | Show the status of every automation toggle at once |
| `.tpa PlayerName` / `.tpaccept` / `.tpadeny` | TPA request shortcuts |
| `.warp spawn` / `.home` / `.bal` / `.pay Player 1000` / `.kit` | Common server-command shortcuts |
| `.status` | Health, hunger, position, uptime (also `/status` from Discord) |
| `.pos` | Current coordinates |
| `.reconnect` | Same as `/reconnect` |
| `.join <ip> [port]` | Same as `/join` (local terminal / typed-in-channel form) |
| `.leave` | Same as `/leave` |
| `.quit` | Disconnect **and exit the whole process** — terminal only. Typed from Discord, this safely redirects to `.leave` instead, since exiting would take down Discord control for every session at once, not just this one |
| `.say <msg>` | Same as `/say` |
| `.help` | Full command list |

---

## 7. Discord command reference (slash commands)

| Command | What it does | Role-gated? |
|---|---|---|
| `/newsession id:<name> [account:<label>]` | Create a session, auto-binds this channel | ✅ |
| `/setchannel session:<id>` | (Re)bind this channel to an existing session | ✅ |
| `/setlogschannel` | Bind this channel to receive error reports | ✅ |
| `/removesession session:<id>` | Stop and delete a session | ✅ |
| `/join address:<ip> [port:] [session:]` | Connect a session to a server | ✅ |
| `/leave [session:]` | Disconnect; stays online; auto-reconnect paused | ✅ |
| `/reconnect [session:]` | Force a fresh disconnect + reconnect | ✅ |
| `/say message:<text> [session:]` | Chat message or `/command`, sent exactly as typed | ✅ |
| `/setjoincommand command:<text> [session:]` | Set the auto-join command (see section 4) | ✅ |
| `/autojoin action:<on\|off> [session:]` | Toggle the auto-join command on/off | ✅ |
| `/setsellclicks slots:<csv> [delayms:] [session:]` | Configure the fixed GUI slots `/sellgui` clicks, in order (see below) | ✅ |
| `/sellgui action:<on\|off> [session:]` | Start/stop the GUI-click-loop sell (see below) | ✅ |
| `/guiinfo [action:<on\|off>] [session:]` | No action = one-time GUI dump; on/off = toggle auto-announcing every GUI open/close (default off) | Dump: open to everyone. Toggle: ✅ |
| `/setguiinfochannel [session:]` | Send GUI auto-announcements to THIS channel instead of the session's main one | ✅ |
| `/guiclick slot:<n> [command:] [delayms:] [dryrun:] [session:]` | Run a command (e.g. `/tpaccept`), wait, then click a GUI slot — `dryrun:true` previews without clicking | ✅ |
| `/sessions` | List every session + channel + connection + auto-join status | Open to everyone |
| `/status [session:]` | Health, hunger, position, uptime | Open to everyone |
| `/help` | Show every available command (this table + the `.` commands) | Open to everyone |

\"Role-gated\" means: if you've set `DISCORD_CONTROL_ROLE_ID`, only members with that Discord role can use it (typing directly in a bound channel is gated the same way — anyone without the role gets a ⛔ reaction instead of the message doing anything). Leave that env var unset and every command is open to anyone who can see the bot. `/status`, `/sessions`, and `/guiinfo` are always open regardless, since they're read-only. `session:` fields autocomplete with your live session IDs as you type.

---

## GUI-click-loop sell (for servers with no single sell-confirm button)

Some servers' `/sell` GUI has no dedicated "confirm sale" button — instead you place items, click a fixed sequence of slots (e.g. an item icon, then a "back" pane), and that sequence itself sells the items and reopens a fresh GUI. This is a **separate, independent** sell mode from `.sell`/auto-sell above — the two are mutually exclusive (turning one on force-disables the other, since both would otherwise fight over the same GUI).

```
/guiinfo                          → open the sell GUI in-game first, then run this to see every slot number + item name
/setsellclicks slots:13,0 delayms:1000 → configure the click sequence (in order) and delay between clicks
/sellgui action:on                     → start the loop: fills the GUI with your whole inventory, clicks the sequence, repeats forever
/sellgui action:off                    → stop the loop (click config is kept, not deleted)
```

Behaviour, exactly as tested:
- Keeps looping even with an empty inventory — it never stops on its own, only `/sellgui action:off` stops it.
- Automatically resumes after any disconnect/reconnect (including one triggered by `/setjoincommand`), and after a full process restart, using the saved click config.
- Restarts itself (off → on) every 15 minutes as a safety net, so a wedged GUI state can't silently sit broken for hours.

### One-off GUI clicks — `/guiclick`

For anything that isn't a repeating loop — e.g. accepting a `/tpa` teleport request, which pops up its own confirmation menu:

```
/guiclick command:/tpaccept slot:13 delayms:1000
```

Runs `/tpaccept` first, waits `delayms` (default 1000), then clicks `slot`. Omit `command:` to just click an already-open GUI directly.

---

## 8. Error reporting

Run `/setlogschannel` once, in whichever channel you want to act as your error log (a dedicated `#bot-logs` channel works well). From then on, that channel gets a red embed whenever something needs your attention: a Microsoft login/auth-cache restore fails, a session gives up reconnecting after too many failed attempts, a `/join` fails, an auto-join command fails to run, or anything crashes unexpectedly. Until you set this, those same errors are still happening and still get logged to the process's own logs (Render's Logs tab, or your terminal) — they just won't show up in Discord until you point a channel at them.

---

## 9. Staying logged in across restarts

Every session's Microsoft login is cached to `.auth_cache/<sessionId>/` the moment it's approved. As long as that folder survives, the session never has to log in again — even across process restarts. Two ways to make that folder survive:

- **A real persistent disk** (if your host supports one) — the folder just sits there permanently, nothing else to do.
- **No persistent disk available** (e.g. a free-tier host) — after a session's first login, the process prints a line like `MC_AUTH_CACHE_B64_BOT1=<long string>` to its logs. Save that as an environment variable with that exact name, and every future boot restores the login from it instead of asking again. One such variable per session.

Full copy-paste steps for both are in [DEPLOY.md](DEPLOY.md).

---

## 10. Deploying this 24/7

See **[DEPLOY.md](DEPLOY.md)** for the complete walkthrough: creating the Discord application, inviting it to your server, deploying the process itself (Render is used as the reference host, with a ready-to-use `render.yaml`), keeping a free-tier host from spinning down with UptimeRobot, and the persistent-login steps above. The process needs no interactive terminal to run this way — it's fully driven by Discord from the moment it boots.

---

## Troubleshooting

**Version handling** — when no `version:` is given to `/join` (and `MC_SERVER_VERSION` isn't set), the bot now pings the server directly first and uses whatever version it actually advertises — this is what fixed servers still running old Bedrock builds (e.g. 1.16.x/1.17.x) that used to fail with "Unsupported version" when the bot defaulted to the newest version. If the ping fails/times out (some servers block raw pings), it falls back to `MC_SERVER_VERSION=latest`, which resolves to the newest version this build's `bedrock-protocol` package supports. You can still force a specific version any time with `/join address: version:1.17.10` (or `.join <ip> <port> <version>` locally) — useful if a server's ping response doesn't match what it actually needs, or `MC_SERVER_VERSION` as an env var for a fixed default. If a server still rejects the detected/default version, run `npm update bedrock-protocol` too — new Minecraft versions land in that package regularly and `npm install` alone won't pull a newer one once it's already installed.

**"Connect timed out"** — run `node diagnose.js` locally to debug the raw RakNet handshake directly.

**Kicked for being idle** — turn on anti-AFK in that session's channel: `.afk on`.

**Need to re-authenticate one session** — delete `.auth_cache/<id>/` and `/join` that session again; on a host with a persistent disk, delete/recreate the disk instead, or clear that session's `MC_AUTH_CACHE_B64_<ID>` variable.

**"This channel isn't bound to a session yet"** — run `/newsession id:<name>` (new session) or `/setchannel session:<id>` (existing session) in that channel first, or pass `session:` explicitly on the command.

**A command seems stuck on "thinking..."** — it shouldn't; every slash command is built so it always resolves one way or another, even if something throws an internal error. If you genuinely see this, it's almost always Discord's own multi-minute timeout during a very slow Microsoft login inside `/join` — check `/setlogschannel` and the process logs for what's actually happening underneath.

**Discord shows the bot offline (or "The application did not respond") but Render/the process is still running** — this was a real bug, now fixed. Two separate causes were found and fixed: (1) uncaught errors used to just get logged instead of exiting, which per Node's own guidance leaves the process in an undefined state — the Discord gateway connection could silently die while the unrelated keep-alive HTTP server kept responding fine; now the process exits cleanly and `start.js`'s supervisor restarts it properly. (2) The Discord client wasn't limiting its internal caches, which grows memory over hours of real traffic until GC pauses stall the event loop — briefly this shows up as "The application did not respond" on a slash command, severely enough it misses gateway heartbeats too. If you still see this after updating, it's worth checking Render's memory graph for your plan's limit.

**Patches lost after `npm install`** — the `jsp-raknet` patch gets overwritten on a clean install. Run `npm install patch-package && npx patch-package jsp-raknet` once to make it stick permanently.

---

## Project structure

```
Bedrock-automation/
├── test_bot.js              # Local single-session terminal runner (no Discord — for quick testing)
├── render.yaml               # Render blueprint (web service + persistent disk)
├── .env.example                # Discord + shared defaults only — no session config lives here
├── DEPLOY.md                    # Step-by-step: Discord app, sessions, Render, UptimeRobot
├── diagnose.js               # Raw RakNet packet debugger
├── src/
│   ├── main.js               # BedrockBot class (one instance = one session) + process bootstrap
│   ├── keepalive.js            # Tiny HTTP server for hosting platforms' health checks
│   ├── auth_cache_sync.js      # Per-session .auth_cache/<id>/ <-> env var backup, reports failures to Discord
│   ├── protocol/              # bedrock-protocol wrapper, packet profiles, serializers
│   │   └── client.js          # Connection, packet I/O, container/item-stack helpers
│   ├── transport/             # RakNet session, reliability, fragmentation, encryption
│   ├── discord/
│   │   ├── control.js         # THE Discord client: sessions, channel binding, chat bridge, auto-join, logs
│   │   ├── sessions_store.js  # Persists sessions, channel bindings, auto-join commands, logs channel
│   │   └── log_bus.js         # Lets non-Discord code (auth cache, crashes) report errors to Discord
│   ├── cli/
│   │   ├── index.js         # Interactive terminal (local single-session testing only)
│   │   ├── input_handler.js # Command router — shared by terminal AND Discord, per session
│   │   └── formatter.js     # Terminal chat formatter
│   ├── automation/
│   │   ├── index.js         # Automation controller (scheduler + toggles)
│   │   ├── scheduler.js     # Tick-based action scheduler
│   │   ├── afk.js           # Anti-AFK system
│   │   └── actions/         # auto_hit, auto_eat, auto_sell
│   ├── gameplay/            # World tracking, block matching, pathfinding
│   ├── reconnect/           # Auto-reconnect state machine
│   ├── state/               # Health, hunger, position, inventory tracking
│   └── config/              # Env-var config builder + defaults (no file needed)
```

> `.auth_cache/` holds every session's Microsoft tokens (one subfolder per session id), the sessions list, channel bindings, auto-join commands, and the logs-channel setting — it's **git-ignored**, created automatically on first use, never committed.
