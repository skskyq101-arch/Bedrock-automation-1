'use strict';

/**
 * cli/input_handler.js — Parse user input & route to handlers
 *
 *  /command    → server command
 *  .botcmd     → local bot command
 *  anything    → chat message
 */

const { stripColors } = require('./formatter');
const Macro = require('../automation/actions/macro');
const { macroStatusLines } = require('../discord/macro_commands');

const HELP_TEXT = `
╔══════════════════════════════════════════════════╗
║              Bedrock-Bot Commands                ║
╠══════════════════════════════════════════════════╣
║  CHAT & COMMANDS                                 ║
║  Just type      — Send as chat message           ║
║  /command       — Send server command            ║
║                                                  ║
║  BOT COMMANDS (.prefix)                          ║
║  .help          — Show this help                 ║
║  .status        — Health, hunger, position       ║
║  .pos           — Show current position          ║
║  .quit          — Disconnect and exit            ║
║  .reconnect     — Force disconnect + reconnect   ║
║  .join <ip> [port] — Connect to a server         ║
║  .leave         — Disconnect, stay online        ║
║                                                  ║
║  AFK CONTROLS                                    ║
║  .afk on        — Enable anti-AFK (jump+look)    ║
║  .afk off       — Disable anti-AFK               ║
║  .afk jump <s>  — Set jump interval (default 30) ║
║  .afk status    — Show AFK settings              ║
║                                                  ║
║  AUTOMATION                                      ║
║  .hit [on|off]  — Toggle auto-hit (sword swing)  ║
║  .eat [on|off]  — Toggle auto-eat (hold use)     ║
║  .sell          — Sell once (dump inv → GUI)     ║
║  .sell on|off   — Toggle auto-sell loop (30s)    ║
║  .sell debug    — Sell once + dump GUI/inventory ║
║  .ahsell <price>— AH sell loop (/ah sell price)  ║
║  .ahsell off    — Stop AH sell loop              ║
║  .sellgui on|off— GUI-click-loop sell (no button)║
║  .sellgui slots <13,0> [delayMs] — set clicks    ║
║  .sellgui debug — Dump currently-open GUI slots  ║
║  .macro list|show|add|script|run|loop|stop|undo  ║
║         |delete  — your own click/wait/cmd macros║
║  .auto          — Show automation status         ║
║                                                  ║
║  TPA                                             ║
║  .tpa <player>  — Send /tpa <player>             ║
║  .tpaccept      — Accept TPA request             ║
║  .tpadeny       — Deny TPA request               ║
║                                                  ║
║  DONUTSMP SHORTCUTS                              ║
║  .warp <name>   — /warp spawn, crates, shop...   ║
║  .home          — /home                          ║
║  .bal           — /bal                           ║
║  .pay <p> <amt> — /pay <player> <amount>         ║
║  .kit           — /kit                           ║
╚══════════════════════════════════════════════════╝
`;

const GAMEPLAY_HELP_TEXT = `
GAMEPLAY
  .pull [x y z] [face] Use configured pearl pull trapdoor, or exact coords if given
  .mine <block> [n]    Mine loaded blocks/ores, e.g. .mine diamond_ore 3
  .mine stop           Stop active mining task
  .worldinfo           Show world tracker state (loaded chunks, block updates)
  .scan <block>        Scan for blocks around current position
  .blockat <x> <y> <z> Check what block is at a position
`;

class InputHandler {
  constructor(bot) {
    this.bot = bot;
    this.protocol = bot.protocol;
    this.state = bot.state;
    this.gameplay = bot.gameplay;
    this.afkManager = null;  // set later
  }

  setAfkManager(afk) {
    this.afkManager = afk;
  }

  async handle(rawInput, opts = {}) {
    const input = rawInput.trim();
    if (!input) return;

    // Server command: /something
    if (input.startsWith('/')) {
      return this._sendCommand(input);
    }

    // Bot command: .something
    if (input.startsWith('.')) {
      return this._handleBotCommand(input, opts);
    }

    // Regular chat message
    return this._sendChat(input);
  }

  async _sendChat(message) {
    try {
      await this.protocol.sendChat(message);
      console.log(`\x1b[36m[YOU]\x1b[0m ${message}`);
    } catch (e) {
      console.log(`\x1b[31m[ERROR] Can't send: ${e.message}\x1b[0m`);
    }
  }

  async _sendCommand(command) {
    try {
      await this.protocol.sendCommand(command);
      console.log(`\x1b[33m[CMD]\x1b[0m ${command}`);
    } catch (e) {
      console.log(`\x1b[31m[ERROR] Can't send: ${e.message}\x1b[0m`);
    }
  }

  async _handleReconnect() {
    console.log('\x1b[33m[RECONNECT]\x1b[0m Disconnecting to force a fresh reconnect...');
    try {
      // Clear any stuck backoff/retry state first so the disconnect below
      // always kicks off a fresh, immediate reconnect cycle — not a no-op
      // swallowed by the state machine's "already in a cycle" debounce guard.
      this.bot.reconnect?.stop();
      await this.protocol.disconnect('Manual reconnect requested');
    } catch (e) {
      console.log(`\x1b[31m[RECONNECT]\x1b[0m ${e.message}`);
    }
  }

  async _handleJoin(args) {
    const address = args[0];
    if (!address) {
      console.log('\x1b[31mUsage: .join <address> [port] [version]\x1b[0m');
      return;
    }
    const port = args[1] ? parseInt(args[1], 10) : undefined;
    const version = args[2] || undefined;
    console.log(`\x1b[33m[JOIN]\x1b[0m Connecting to ${address}${port ? ':' + port : ''}${version ? ` (version ${version})` : ''}...`);
    const result = await this.bot.joinServer(address, port, version);
    if (result.ok) console.log('\x1b[32m[JOIN]\x1b[0m Connected.');
    else console.log(`\x1b[31m[JOIN]\x1b[0m Failed: ${result.error}`);
  }

  async _handleBotCommand(input, opts = {}) {
    const parts = input.slice(1).split(/\s+/);
    const cmd = parts[0]?.toLowerCase();
    const args = parts.slice(1);

    switch (cmd) {
      case 'help':
        console.log(HELP_TEXT);
        console.log(GAMEPLAY_HELP_TEXT);
        break;

      case 'status':
        this._showStatus();
        break;

      case 'pos':
        this._showPosition();
        break;

      case 'pull':
        await this._handlePull(args);
        break;

      case 'mine':
        await this._handleMine(args);
        break;

      case 'quit':
      case 'exit':
      case 'disconnect':
        if (opts.source === 'discord') {
          // .quit from Discord would kill the whole process — including the
          // Discord bot itself — leaving no way to bring it back without a
          // manual Render restart. Redirect to .leave instead, which keeps
          // the process (and Discord control) alive.
          console.log('\x1b[33m[QUIT]\x1b[0m .quit was requested from Discord — redirecting to .leave instead (keeps the process alive).');
          await this.bot.leaveServer();
          break;
        }
        console.log('\x1b[33mDisconnecting...\x1b[0m');
        await this.bot.stop();
        process.exit(0);
        break;

      case 'reconnect':
        await this._handleReconnect();
        break;

      case 'join':
        await this._handleJoin(args);
        break;

      case 'leave':
        console.log('\x1b[33m[LEAVE]\x1b[0m Leaving server (staying online)...');
        await this.bot.leaveServer();
        break;

      case 'say':
        if (args.length) await this._sendChat(args.join(' '));
        else console.log('\x1b[31mUsage: .say <message>\x1b[0m');
        break;

      case 'cmd':
        if (args.length) await this._sendCommand('/' + args.join(' '));
        else console.log('\x1b[31mUsage: .cmd <command>\x1b[0m');
        break;

      // AFK commands
      case 'afk':
        this._handleAfk(args);
        break;

      // Automation toggles
      case 'hit':
        this._handleAutomationToggle('hit', args);
        break;

      case 'eat':
        this._handleAutomationToggle('eat', args);
        break;

      case 'auto':
        this._showAutomationStatus();
        break;

      case 'sell':
        await this._handleSell(args);
        break;

      case 'ahsell':
      case 'ah':
        this._handleAhSell(args);
        break;

      case 'sellgui':
        this._handleSellGui(args);
        break;

      case 'macro':
        await this._handleMacro(args);
        break;

      // TPA shortcuts
      case 'tpa':
        if (args.length) await this._sendCommand(`/tpa ${args.join(' ')}`);
        else console.log('\x1b[31mUsage: .tpa <player>\x1b[0m');
        break;

      case 'tpaccept':
        await this._sendCommand('/tpaccept');
        break;

      case 'tpadeny':
      case 'tpdeny':
        await this._sendCommand('/tpdeny');
        break;

      // DonutSMP shortcuts
      case 'warp':
        if (args.length) await this._sendCommand(`/warp ${args.join(' ')}`);
        else console.log('\x1b[31mUsage: .warp <name>  (spawn, crates, shop, pvp)\x1b[0m');
        break;

      case 'home':
        await this._sendCommand('/home');
        break;

      case 'spawn':
        await this._sendCommand('/warp spawn');
        break;

      case 'bal':
      case 'balance':
        await this._sendCommand('/bal');
        break;

      case 'pay':
        if (args.length >= 2) await this._sendCommand(`/pay ${args[0]} ${args[1]}`);
        else console.log('\x1b[31mUsage: .pay <player> <amount>\x1b[0m');
        break;

      case 'kit':
        await this._sendCommand('/kit');
        break;

      case 'worldinfo':
        this._showWorldInfo();
        break;

      case 'scan':
        this._handleScan(args);
        break;

      case 'blockat':
        this._handleBlockAt(args);
        break;

      case 'inv':
        this._showInventory();
        break;

      default:
        console.log(`\x1b[31mUnknown command: .${cmd}  (type .help)\x1b[0m`);
    }
  }

  /**
   * .hit / .eat  → toggle
   * .hit on|off  → set explicitly
   * .hit status  → show automation status
   */
  _handleAutomationToggle(kind, args) {
    const auto = this.bot.automation;
    if (!auto) {
      console.log('\x1b[31mAutomation not loaded\x1b[0m');
      return;
    }

    const sub = args[0]?.toLowerCase();
    if (sub === 'status') {
      this._showAutomationStatus();
      return;
    }

    const isOn = kind === 'hit' ? auto.isHitOn() : auto.isEatOn();
    let target;
    if (sub === 'on')       target = true;
    else if (sub === 'off') target = false;
    else if (!sub)          target = !isOn;          // bare command toggles
    else {
      console.log(`\x1b[31mUsage: .${kind} on|off|status\x1b[0m`);
      return;
    }

    const result = kind === 'hit' ? auto.setHit(target) : auto.setEat(target);
    const label  = kind === 'hit' ? 'Auto-hit' : 'Auto-eat';
    if (result) {
      const st = auto.getStatus();
      const detail = kind === 'hit'
        ? `slot ${st.hitSlot}, every ${st.hitInterval / 1000}s`
        : `slot ${st.eatSlot}, ${st.eatDuration / 1000}s every ${st.eatInterval / 1000}s`;
      console.log(`\x1b[32m✓ ${label} ENABLED\x1b[0m (${detail})`);
    } else {
      console.log(`\x1b[33m✗ ${label} disabled\x1b[0m`);
    }
  }

  /**
   * .sell           → run one sell cycle now
   * .sell on|off    → toggle the 3-min auto-sell loop
   * .sell debug     → run one sell cycle with full container/inventory dump
   * .sell status    → show automation status
   */
  async _handleSell(args) {
    const auto = this.bot.automation;
    if (!auto) {
      console.log('\x1b[31mAutomation not loaded\x1b[0m');
      return;
    }
    const sub = args[0]?.toLowerCase();

    if (sub === 'status') { this._showAutomationStatus(); return; }

    if (sub === 'on' || sub === 'off') {
      const on = auto.setSell(sub === 'on');
      console.log(on
        ? `\x1b[32m✓ Auto-sell ENABLED\x1b[0m (every ${auto.getStatus().sellInterval / 1000}s)`
        : '\x1b[33m✗ Auto-sell disabled\x1b[0m');
      return;
    }

    if (sub && sub !== 'debug' && sub !== 'now') {
      console.log('\x1b[31mUsage: .sell [on|off|debug|status]\x1b[0m');
      return;
    }

    // Bare `.sell` or `.sell debug` → run one cycle immediately.
    const debug = sub === 'debug';
    console.log(`\x1b[36m[SELL]\x1b[0m Running ${debug ? 'debug ' : ''}sell cycle...`);
    try {
      const result = debug ? await auto.sellDebug() : await auto.sellOnce();
      if (!result.ok) {
        console.log(`\x1b[33m[SELL]\x1b[0m Cycle did not complete: ${result.reason || 'unknown'}`);
      } else {
        console.log(`\x1b[32m[SELL]\x1b[0m Done — moved ${result.moved}, uncertain ${result.uncertain || 0}, skipped ${result.skipped}${result.amount ? `, earned ${result.amount}` : ''}`);
      }
    } catch (e) {
      console.log(`\x1b[31m[SELL]\x1b[0m ${e.message}`);
    }
  }

  /**
   * .ahsell <price>  → start continuous /ah sell <price> loop
   * .ahsell off      → stop
   * .ahsell status   → show status
   */
  _handleAhSell(args) {
    const auto = this.bot.automation;
    if (!auto) {
      console.log('\x1b[31mAutomation not loaded\x1b[0m');
      return;
    }
    const sub = args[0]?.toLowerCase();

    if (!sub || sub === 'help') {
      console.log('\x1b[31mUsage: .ahsell <price> | .ahsell off | .ahsell status\x1b[0m');
      return;
    }
    if (sub === 'status') {
      const st = auto.getAhSellStatus?.() || {};
      if (!st.active) {
        console.log('\x1b[33m[AHSELL]\x1b[0m inactive');
        return;
      }
      const wait = st.limitWaitMs > 0 ? `, limit cooldown ${Math.ceil(st.limitWaitMs / 1000)}s` : '';
      console.log(`\x1b[32m[AHSELL]\x1b[0m active @ $${st.price} — listed ${st.sold}${wait}`);
      return;
    }
    if (sub === 'off' || sub === 'stop') {
      auto.stopAhSell?.();
      console.log('\x1b[33m✗ AH sell stopped\x1b[0m');
      return;
    }

    const price = Number(sub);
    if (!Number.isFinite(price) || price < 0) {
      console.log('\x1b[31mUsage: .ahsell <price>  e.g. .ahsell 5000\x1b[0m');
      return;
    }

    // Always kill GUI /sell first — even if setAhSell also does it — so stacks
    // never get dumped via the sell chest while AH is listing them.
    if (auto.isSellOn?.()) {
      auto.setSell?.(false);
      console.log('\x1b[33m[AHSELL]\x1b[0m Disabled .sell / auto-sell so items are not /sell-dumped');
    }

    const r = auto.setAhSell?.(price);
    if (!r?.ok) {
      console.log(`\x1b[31m[AHSELL]\x1b[0m Could not start: ${r?.error || 'unknown'}`);
      return;
    }
    console.log(`\x1b[32m✓ AH sell ENABLED\x1b[0m — listing every inventory item for $${price} via /ah sell`);
    console.log('\x1b[90m  (GUI .sell forced OFF; splits stacks → hotbar L→R; auction limit → wait 5 min & resume)\x1b[0m');
  }

  /**
   * .sellgui on/off      → toggle the GUI-click-loop sell
   * .sellgui slots 13,0  → configure the click sequence (optionally: .sellgui slots 13,0 1000 for delayMs)
   * .sellgui debug       → dump the currently-open GUI's slots
   * .sellgui status      → show current state
   * For servers with no single sell-confirm button — see /help for the Discord equivalents.
   */
  _handleSellGui(args) {
    const auto = this.bot.automation;
    if (!auto) { console.log('\x1b[31mAutomation not loaded\x1b[0m'); return; }
    const sub = args[0]?.toLowerCase();

    if (sub === 'status' || !sub) {
      const cfg = auto.getSellGuiConfig?.() || { clickSlots: [], delayMs: 1000 };
      const on = auto.isSellGuiOn?.();
      console.log(`\x1b[36m[SELLGUI]\x1b[0m ${on ? '\x1b[32mON' : '\x1b[31mOFF'}\x1b[0m — slots [${cfg.clickSlots.join(', ')}], ${cfg.delayMs}ms between clicks`);
      return;
    }

    if (sub === 'slots') {
      const slots = (args[1] || '').split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n >= 0);
      if (!slots.length) { console.log('\x1b[31mUsage: .sellgui slots 13,0 [delayMs]\x1b[0m'); return; }
      const delayMs = args[2] ? parseInt(args[2], 10) : undefined;
      const applied = auto.setSellGuiClicks(slots, delayMs);
      console.log(`\x1b[32m[SELLGUI]\x1b[0m Click sequence set to [${applied.clickSlots.join(', ')}], ${applied.delayMs}ms between clicks`);
      return;
    }

    if (sub === 'debug') {
      const dump = auto.sellGuiDebugDump?.() || { open: false, slots: [] };
      if (!dump.open) { console.log('\x1b[33m[SELLGUI]\x1b[0m No GUI is currently open'); return; }
      if (!dump.slots.length) { console.log('\x1b[33m[SELLGUI]\x1b[0m GUI is open but every slot is empty'); return; }
      console.log('\x1b[36m[SELLGUI] Open GUI slots:\x1b[0m');
      for (const s of dump.slots) console.log(`  Slot ${s.slot}: ${s.label || s.name}${s.count > 1 ? ` x${s.count}` : ''}`);
      return;
    }

    if (sub === 'on' || sub === 'off') {
      if (sub === 'on' && !(auto.getSellGuiConfig?.().clickSlots || []).length) {
        console.log('\x1b[31m[SELLGUI]\x1b[0m No click slots configured yet — run .sellgui slots <13,0> first');
        return;
      }
      const on = auto.setSellGui(sub === 'on');
      console.log(on ? '\x1b[32m✓ /sellgui loop ENABLED\x1b[0m' : '\x1b[33m✗ /sellgui loop disabled\x1b[0m');
      return;
    }

    console.log('\x1b[31mUsage: .sellgui [on|off|status|debug|slots <13,0> [delayMs]]\x1b[0m');
  }

  _showAutomationStatus() {
    const auto = this.bot.automation;
    if (!auto) {
      console.log('\x1b[31mAutomation not loaded\x1b[0m');
      return;
    }
    const s = auto.getStatus();
    const on  = '\x1b[32mON\x1b[0m';
    const off = '\x1b[31mOFF\x1b[0m';
    console.log(`\x1b[36m[AUTO]\x1b[0m hit: ${s.hit ? on : off}  (slot ${s.hitSlot}, every ${s.hitInterval / 1000}s)`);
    console.log(`\x1b[36m[AUTO]\x1b[0m eat: ${s.eat ? on : off}  (slot ${s.eatSlot}, ${s.eatDuration / 1000}s every ${s.eatInterval / 1000}s)${s.eating ? '  \x1b[33m[eating now]\x1b[0m' : ''}`);
    console.log(`\x1b[36m[AUTO]\x1b[0m sell: ${s.sell ? on : off}  (every ${s.sellInterval / 1000}s)${s.selling ? '  \x1b[33m[selling now]\x1b[0m' : ''}`);
    if (s.ahSell) {
      const wait = s.ahLimitWaitMs > 0 ? `, limit wait ${Math.ceil(s.ahLimitWaitMs / 1000)}s` : '';
      console.log(`\x1b[36m[AUTO]\x1b[0m ahsell: ${on}  ($${s.ahSellPrice}, listed ${s.ahSold}${wait})${s.selling ? '  \x1b[33m[selling now]\x1b[0m' : ''}`);
    } else {
      console.log(`\x1b[36m[AUTO]\x1b[0m ahsell: ${off}`);
    }
    console.log(`\x1b[36m[AUTO]\x1b[0m sellgui: ${s.sellGui ? on : off}  (slots [${(s.sellGuiClickSlots || []).join(', ')}], ${s.sellGuiDelayMs}ms/click)${s.selling ? '  \x1b[33m[selling now]\x1b[0m' : ''}`);
    for (const line of macroStatusLines(s.macro, { schedulerRunning: s.running })) {
      console.log(`\x1b[36m[AUTO]\x1b[0m ${line}`);
    }
  }

  /**
   * .macro list | show <n> | add <n> <action> [value] | script <n> a | b | c
   *        | run <n> | loop <n> [seconds] | stop | undo <n> | delstep <n> <#> | delete <n> | status
   * Actions: click, clickname, wait, cmd, open, waitgui, put, close, say
   */
  async _handleMacro(args) {
    const auto = this.bot.automation;
    if (!auto?.macros) { console.log('\x1b[31mMacros not available\x1b[0m'); return; }
    const sub = (args[0] || 'status').toLowerCase();
    const name = args[1];
    const tag = '\x1b[36m[MACRO]\x1b[0m';
    const fail = (m) => console.log(`\x1b[31m[MACRO]\x1b[0m ${m}`);
    const showSteps = (steps) => steps.forEach((st, i) => console.log(`  ${String(i + 1).padStart(2)}. ${Macro.describeStep(st)}`));

    switch (sub) {
      case 'status': {
        const st = auto.getStatus();
        for (const line of macroStatusLines(st.macro, { schedulerRunning: st.running })) console.log(`${tag} ${line}`);
        return;
      }
      case 'list': {
        const list = auto.macros.listMacros();
        if (!list.length) { console.log(`${tag} no macros yet — try: .macro add <name> open /sell`); return; }
        for (const m of list) console.log(`${tag} ${m.name} — ${m.steps} step(s)${m.looping ? ' [looping]' : ''}`);
        return;
      }
      case 'show': {
        const m = name && auto.macros.getMacro(name);
        if (!m) { fail(`No macro named "${name || ''}"`); return; }
        console.log(`${tag} ${m.name}:`); showSteps(m.steps);
        console.log(`  script: ${m.steps.map(Macro.stepToText).join(' | ')}`);
        return;
      }
      case 'add': {
        if (!name || args.length < 3) { fail('Usage: .macro add <name> <action> [value]   e.g. .macro add sell open /sell'); return; }
        const r = Macro.parseStep(args.slice(2).join(' '));
        if (!r.ok) { fail(r.error); return; }
        const res = auto.macros.addSteps(name, r.steps);
        if (!res.ok) { fail(res.error); return; }
        console.log(`${tag} ${res.created ? 'created' : 'updated'} "${res.name}" (${res.steps.length} steps):`); showSteps(res.steps);
        console.log(`  next: ${Macro.suggestNext(res.steps, { guiOpen: !!auto.sellGuiDebugDump?.().open }).join('  |  ')}`);
        return;
      }
      case 'script': {
        if (!name || args.length < 3) { fail('Usage: .macro script <name> open /sell | put | click 13 | wait 1s | close'); return; }
        const parsed = Macro.parseScript(args.slice(2).join(' '));
        if (!parsed.ok) { fail(parsed.error); return; }
        const res = auto.macros.setScript(name, parsed.steps);
        if (!res.ok) { fail(res.error); return; }
        console.log(`${tag} saved "${res.name}" (${res.steps.length} steps):`); showSteps(res.steps);
        return;
      }
      case 'undo': {
        const res = auto.macros.undoStep(name);
        if (!res.ok) { fail(res.error); return; }
        console.log(`${tag} removed last step from "${res.name}"`); showSteps(res.steps);
        return;
      }
      case 'delstep': {
        const res = auto.macros.deleteStep(name, args[2]);
        if (!res.ok) { fail(res.error); return; }
        console.log(`${tag} removed a step from "${res.name}"`); showSteps(res.steps);
        return;
      }
      case 'delete': {
        const res = auto.macros.deleteMacro(name);
        if (!res.ok) { fail(res.error); return; }
        if (res.loopStopped) auto.stopMacroLoop();
        console.log(`${tag} deleted "${res.name}"`);
        return;
      }
      case 'run': {
        if (!name) { fail('Usage: .macro run <name>'); return; }
        const r = await auto.runMacro(name);
        if (r.ok) console.log(`${tag} "${r.name}" finished — ${r.steps}/${r.total} steps`);
        else if (r.cancelled) console.log(`${tag} "${name}" stopped after ${r.steps ?? 0} step(s)`);
        else fail(`"${r.name || name}" failed — ${r.error}`);
        return;
      }
      case 'loop': {
        if (!name) { fail('Usage: .macro loop <name> [seconds]'); return; }
        const seconds = args[2] ? parseFloat(args[2]) : 5;
        if (!Number.isFinite(seconds) || seconds < 1) { fail('Seconds must be a number ≥ 1'); return; }
        const res = auto.startMacroLoop(name, Math.round(seconds * 1000));
        if (!res.ok) { fail(res.error); return; }
        console.log(`${tag} loop "${res.name}" ON — every ${seconds}s (pauses for manual macros/guiclick, resumes by itself). Stop: .macro stop`);
        return;
      }
      case 'stop': {
        const res = auto.stopAllMacros();
        console.log(`${tag} ${res.wasLooping ? 'loop stopped' : 'no loop was running'}; in-flight run cancelled`);
        return;
      }
      default:
        fail('Usage: .macro [status|list|show|add|script|undo|delstep|delete|run|loop|stop] — actions: ' + Macro.ACTIONS.map((a) => a.key).join(', '));
    }
  }

  _handleAfk(args) {
    const sub = args[0]?.toLowerCase();

    if (!this.afkManager) {
      console.log('\x1b[31mAFK manager not loaded\x1b[0m');
      return;
    }

    switch (sub) {
      case 'on':
        this.afkManager.start();
        console.log('\x1b[32m✓ Anti-AFK enabled (jump + random look)\x1b[0m');
        break;
      case 'off':
        this.afkManager.stop();
        console.log('\x1b[33m✗ Anti-AFK disabled\x1b[0m');
        break;
      case 'jump':
        const interval = parseInt(args[1]) || 30;
        this.afkManager.setJumpInterval(interval);
        console.log(`\x1b[32m✓ Jump interval: ${interval}s\x1b[0m`);
        break;
      case 'status':
        const status = this.afkManager.getStatus();
        console.log(`  AFK: ${status.active ? '\x1b[32mON\x1b[0m' : '\x1b[31mOFF\x1b[0m'}`);
        console.log(`  Jump interval: ${status.jumpInterval}s`);
        console.log(`  Jumps sent: ${status.jumpCount}`);
        break;
      default:
        console.log('Usage: .afk on|off|jump <secs>|status');
    }
  }

  async _handlePull(args = []) {
    if (!this.gameplay) {
      console.log('\x1b[31mGameplay controller not loaded\x1b[0m');
      return;
    }

    const explicitTarget = this._parseBlockTarget(args);
    console.log(`\x1b[36m[PULL]\x1b[0m ${explicitTarget ? `Using target ${explicitTarget.position.x}, ${explicitTarget.position.y}, ${explicitTarget.position.z}...` : 'Searching for pearl pull trapdoor...'}`);
    try {
      const result = await this.gameplay.pull(explicitTarget || {});
      console.log(`${result.ok ? '\x1b[32m[PULL]\x1b[0m' : '\x1b[31m[PULL]\x1b[0m'} ${result.message}`);
    } catch (e) {
      console.log(`\x1b[31m[PULL]\x1b[0m ${e.message}`);
    }
  }

  async _handleMine(args) {
    if (!this.gameplay) {
      console.log('\x1b[31mGameplay controller not loaded\x1b[0m');
      return;
    }

    const target = args[0]?.toLowerCase();
    if (!target) {
      console.log('\x1b[31mUsage: .mine <block/ore> [count]  or  .mine stop\x1b[0m');
      return;
    }

    const count = Number.parseInt(args[1], 10);
    console.log(`\x1b[36m[MINE]\x1b[0m ${target === 'stop' ? 'Stopping mining...' : `Mining ${target}${Number.isFinite(count) ? ` x${count}` : ''}...`}`);
    try {
      const result = await this.gameplay.mine(target, Number.isFinite(count) ? { count } : {});
      console.log(`${result.ok ? '\x1b[32m[MINE]\x1b[0m' : '\x1b[31m[MINE]\x1b[0m'} ${result.message}`);
    } catch (e) {
      console.log(`\x1b[31m[MINE]\x1b[0m ${e.message}`);
    }
  }

  _showStatus() {
    const p = this.state.player || {};
    const s = this.state.session || {};
    const connected = this.protocol.isConnected();
    const uptime = s.connectedAt ? Math.round((Date.now() - s.connectedAt) / 1000) : 0;

    console.log(`
  ┌─────────────────────────────────┐
  │ Status: ${connected ? '\x1b[32mCONNECTED\x1b[0m' : '\x1b[31mDISCONNECTED\x1b[0m'}             │
  │ Health: \x1b[31m❤ ${p.health ?? '?'}/20\x1b[0m              │
  │ Hunger: \x1b[33m🍖 ${p.hunger ?? '?'}/20\x1b[0m              │
  │ Position: ${Math.round(p.position?.x ?? 0)}, ${Math.round(p.position?.y ?? 0)}, ${Math.round(p.position?.z ?? 0)}
  │ Uptime: ${uptime}s                      │
  └─────────────────────────────────┘`);
  }

  _showPosition() {
    const pos = this.state.player?.position;
    if (pos) {
      console.log(`  Position: X=${pos.x.toFixed(2)}  Y=${pos.y.toFixed(2)}  Z=${pos.z.toFixed(2)}`);
    } else {
      console.log('  Position: unknown');
    }
  }

  _showWorldInfo() {
    if (!this.gameplay?.world) {
      console.log('\x1b[31mWorld tracker not available\x1b[0m');
      return;
    }
    const stats = this.gameplay.world.getStats();
    console.log(`\x1b[36m[WORLD]\x1b[0m Loaded chunks: ${stats.loadedChunks}`);
    console.log(`\x1b[36m[WORLD]\x1b[0m Received chunks: ${stats.receivedChunks}`);
    console.log(`\x1b[36m[WORLD]\x1b[0m Failed chunks: ${stats.failedChunks}`);
    console.log(`\x1b[36m[WORLD]\x1b[0m Block updates: ${stats.blockUpdates}`);
    console.log(`\x1b[36m[WORLD]\x1b[0m Tracked items: ${stats.trackedItems}`);
    if (stats.chunkWarning) console.log(`\x1b[33m[WORLD]\x1b[0m Warning: ${stats.chunkWarning}`);
  }

  _handleScan(args) {
    if (!this.gameplay?.world) {
      console.log('\x1b[31mWorld tracker not available\x1b[0m');
      return;
    }
    const query = args[0]?.toLowerCase();
    if (!query) {
      console.log('\x1b[31mUsage: .scan <block>  e.g. .scan spruce_trapdoor\x1b[0m');
      return;
    }
    const origin = this.state.player?.position || { x: 0, y: 0, z: 0 };
    const results = this.gameplay.world.findBlocks({
      origin,
      radius: 48,
      yRadius: 16,
      limit: 10,
      match: (block) => this.gameplay.world.matcher.matches(block, query),
    });
    if (!results.length) {
      console.log(`\x1b[33m[SCAN]\x1b[0m No ${query} found within 48 blocks`);
      return;
    }
    console.log(`\x1b[32m[SCAN]\x1b[0m Found ${results.length} ${query}:`);
    for (const r of results) {
      const dist = Math.sqrt(r.distanceSq).toFixed(1);
      console.log(`  ${r.block?.name || 'unknown'} at ${r.position.x}, ${r.position.y}, ${r.position.z} (dist=${dist}, runtime=${r.runtimeId}, source=${r.source || 'chunk'})`);
    }
  }

  _handleBlockAt(args) {
    if (!this.gameplay?.world) {
      console.log('\x1b[31mWorld tracker not available\x1b[0m');
      return;
    }
    if (args.length < 3) {
      console.log('\x1b[31mUsage: .blockat <x> <y> <z>\x1b[0m');
      return;
    }
    const [x, y, z] = args.map(Number);
    if (![x, y, z].every(Number.isFinite)) {
      console.log('\x1b[31mInvalid coordinates\x1b[0m');
      return;
    }
    const entry = this.gameplay.world.getBlock({ x, y, z });
    if (!entry) {
      const loaded = this.gameplay.world.isChunkLoaded({ x, y, z });
      const received = this.gameplay.world.isChunkReceived({ x, y, z });
      console.log(`\x1b[33m[BLOCK]\x1b[0m No data at ${x}, ${y}, ${z} (chunk loaded=${loaded}, received=${received})`);
    } else {
      console.log(`\x1b[32m[BLOCK]\x1b[0m ${entry.block?.name || 'unknown'} at ${x}, ${y}, ${z} (runtime=${entry.runtimeId}, source=${entry.source || 'chunk'})`);
    }
  }

  _parseBlockTarget(args) {
    if (!args || args.length < 3) return null;
    const [x, y, z] = args.slice(0, 3).map((value) => Number(value));
    if (![x, y, z].every(Number.isFinite)) return null;
    const face = Number(args[3]);
    return {
      position: { x, y, z },
      ...(Number.isFinite(face) ? { face } : {}),
    };
  }
  _showInventory() {
    const slots = this.bot.state?.inventory?.slots || [];
    const heldSlot = this.bot.state?.inventory?.heldSlot || 0;
    const resolveName = this.gameplay?._resolveItemName?.bind(this.gameplay);
    console.log(`[INV] Hotbar (held=${heldSlot}):`);
    for (let i = 0; i < Math.min(9, slots.length); i++) {
      const s = slots[i];
      if (!s || (Number(s.network_id ?? s.id ?? 0) === 0)) {
        console.log(`  [${i}] (empty)`);
        continue;
      }
      const nid = Number(s.network_id ?? s.id ?? 0);
      const name = resolveName ? resolveName(s) : `id_${nid}`;
      const count = s.count ?? 1;
      const marker = i === heldSlot ? ' ◄' : '  ';
      console.log(`  [${i}]${marker} ${name} x${count} (nid=${nid})`);
    }
  }
}

module.exports = { InputHandler };
