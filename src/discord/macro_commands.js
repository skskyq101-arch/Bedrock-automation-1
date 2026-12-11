'use strict';

/**
 * discord/macro_commands.js — the /macro slash command.
 *
 *   /macro build name:                  BUTTON BUILDER — tap slots/buttons, no typing (easiest)
 *   /macro add name: action: [value:]   append ONE step (autocomplete suggests
 *                                        actions, GUI slots, wait times, commands)
 *   /macro script name: steps:           whole macro in one line:  click 13 | wait 1s | close
 *   /macro show name:                    numbered steps (+ copy-paste script line)
 *   /macro list
 *   /macro undo name:  /macro delstep name: step:  /macro delete name:
 *   /macro run name:                     run once (pauses the loop macro, loop resumes after)
 *   /macro loop name: [seconds:]         loop every N seconds (default 5)
 *   /macro stop                          stop loop + anything running
 *   /macro status
 */

const {
  SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const M = require('../automation/actions/macro');
const { isEmptySlot, itemName, itemDisplayName } = require('../automation/actions/auto_sell');

const READ_ONLY_SUBCOMMANDS = new Set(['list', 'show', 'status']);

const clean = (s) => String(s ?? '').replace(/§./g, '').trim();
const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

function buildMacroCommand(sessionOpt) {
  const nameOpt = (o, desc = 'Macro name, e.g. sellloop') =>
    o.setName('name').setDescription(desc).setRequired(true).setAutocomplete(true);

  return new SlashCommandBuilder()
    .setName('macro')
    .setDescription('Build & run macros: GUI clicks, waits, commands, inventory put, close…')
    .addSubcommand((sc) => sc.setName('build')
      .setDescription('EASIEST: build a macro with buttons — tap GUI slots, no typing needed')
      .addStringOption((o) => nameOpt(o, 'Macro name — existing macros are suggested; a new name creates one'))
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('add')
      .setDescription('Add ONE step to a macro (creates it if new) — suggestions show as you type')
      .addStringOption((o) => nameOpt(o, 'Macro name — existing macros are suggested; a new name creates one'))
      .addStringOption((o) => o.setName('action').setDescription('What to do — pick a suggestion (click, wait, cmd, put, close…)').setRequired(true).setAutocomplete(true))
      .addStringOption((o) => o.setName('value').setDescription('Slot / time / command / text — suggestions depend on the action').setRequired(false).setAutocomplete(true))
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('script')
      .setDescription('Create/replace a macro from one line, e.g.  open /sell | put | click 13 | wait 1s | close')
      .addStringOption((o) => nameOpt(o))
      .addStringOption((o) => o.setName('steps').setDescription('Steps separated by |  e.g. open /sell | put | click 13 | wait 1s | close').setRequired(true))
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('show')
      .setDescription("Show a macro's steps")
      .addStringOption((o) => nameOpt(o))
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('list')
      .setDescription("List this session's macros")
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('undo')
      .setDescription("Remove a macro's last step")
      .addStringOption((o) => nameOpt(o))
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('delstep')
      .setDescription('Remove one step by its number (see /macro show)')
      .addStringOption((o) => nameOpt(o))
      .addIntegerOption((o) => o.setName('step').setDescription('Step number to remove').setRequired(true).setMinValue(1))
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('delete')
      .setDescription('Delete a whole macro')
      .addStringOption((o) => nameOpt(o))
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('run')
      .setDescription('Run a macro once (pauses the loop macro, which resumes afterwards)')
      .addStringOption((o) => nameOpt(o))
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('loop')
      .setDescription('Run a macro in a loop (survives reconnects) — stop with /macro stop')
      .addStringOption((o) => nameOpt(o))
      .addIntegerOption((o) => o.setName('seconds').setDescription('Pause between runs, seconds (default 5)').setRequired(false).setMinValue(1).setMaxValue(86400))
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('stop')
      .setDescription('Stop the loop macro and anything currently running')
      .addStringOption((o) => sessionOpt(o, false)))
    .addSubcommand((sc) => sc.setName('status')
      .setDescription('Show macro / loop state')
      .addStringOption((o) => sessionOpt(o, false)));
}

// ── Formatting (also used by /status) ───────────────────────────────────────

function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

/**
 * Lines describing macro state for /status. `schedulerRunning` lets a loop
 * that is armed-but-waiting (disconnected / reconnecting) show as ARMED
 * instead of a misleading ON.
 */
function macroStatusLines(ms, { schedulerRunning = true } = {}) {
  if (!ms) return ['Macro: ⚪ OFF'];
  const lines = [];
  if (ms.running) {
    lines.push(`Macro: 🟢 RUNNING "${ms.runName}" — step ${ms.stepIndex}/${ms.stepTotal}${ms.runMode === 'loop' ? ' (loop)' : ''}`);
  } else {
    lines.push(`Macro: ⚪ idle — ${ms.count ? `${ms.count} saved [${clip(ms.names.join(', '), 80)}]` : 'none saved'}`);
  }
  if (ms.loopArmed) {
    const every = `${Math.round(ms.loopIntervalMs / 1000)}s`;
    if (ms.loopPausedFor) {
      lines.push(`Macro loop: ⏸️ PAUSED for ${ms.loopPausedFor} — "${ms.loopName}" resumes automatically`);
    } else if (!schedulerRunning) {
      lines.push(`Macro loop: 🟡 ARMED "${ms.loopName}" every ${every} — resumes when connected`);
    } else {
      lines.push(`Macro loop: 🟢 LOOP "${ms.loopName}" every ${every} — ${ms.loopOkIterations}/${ms.loopIterations} runs ok${ms.loopLastError ? `, last error: ${clip(ms.loopLastError, 80)}` : ''}`);
    }
  }
  if (ms.lastRun && !ms.running) {
    const lr = ms.lastRun;
    lines.push(`Last run: "${lr.name}" ${lr.cancelled ? '⏹️ cancelled' : lr.ok ? '✅' : '❌'} ${lr.steps}/${lr.total} steps · ${ago(lr.at)}${lr.error ? ` — ${clip(lr.error, 100)}` : ''}`);
  }
  return lines;
}

function stepsBlock(steps) {
  if (!steps.length) return '_(no steps yet)_';
  const lines = steps.slice(0, 30).map((s, i) => `\`${String(i + 1).padStart(2, ' ')}.\` ${M.describeStep(s)}`);
  if (steps.length > 30) lines.push(`… and ${steps.length - 30} more`);
  return lines.join('\n');
}

function scriptLine(steps) {
  return steps.map(M.stepToText).join(' | ');
}

function guiHint(auto) {
  const dump = auto.sellGuiDebugDump?.();
  if (!dump?.open || !dump.slots?.length) return '';
  const shown = dump.slots.slice(0, 8).map((s) => `${s.slot}=${clip(clean(s.label || s.name), 18)}`).join(', ');
  return `\n🪟 GUI open now: ${shown}${dump.slots.length > 8 ? ', …' : ''}`;
}

function usageText() {
  return M.ACTIONS.map((a) => `\`${a.usage}\` — ${a.desc}`).join('\n');
}

// ── Command handler ─────────────────────────────────────────────────────────

/**
 * @param {object} p
 * @param {import('discord.js').ChatInputCommandInteraction} p.interaction
 * @param {object} p.bot
 * @param {string} p.sessionId
 * @param {(payload:any)=>Promise<void>} p.safeReply
 */
async function handleMacro({ interaction, bot, sessionId, safeReply }) {
  const sub = interaction.options.getSubcommand();
  const auto = bot.automation;
  if (!auto?.macros) { await safeReply({ content: '❌ Macros are not available on this session.', ephemeral: true }); return; }
  const opt = (n) => interaction.options.getString(n);
  const name = opt('name');

  switch (sub) {
    case 'build': {
      const c = M.sanitizeName(name);
      if (!c) { await safeReply({ content: '❌ Macro name must be 1-32 characters: letters, numbers, `_`, `-`', ephemeral: true }); return; }
      builders.set(`${sessionId}|${c}`, { live: true });
      await safeReply(renderPanel(bot, sessionId, c));
      return;
    }

    case 'add': {
      const r = M.parseStepParts(opt('action'), opt('value'));
      if (!r.ok) {
        await safeReply({ content: `❌ ${r.error}\n\n**Actions:**\n${usageText()}`, ephemeral: true });
        return;
      }
      const res = auto.macros.addSteps(name, r.steps);
      if (!res.ok) { await safeReply({ content: `❌ ${res.error}`, ephemeral: true }); return; }
      const added = r.steps.map(M.describeStep).join(' + ');
      const next = M.suggestNext(res.steps, { guiOpen: !!auto.sellGuiDebugDump?.().open });
      await safeReply(
        `${res.created ? '🆕' : '➕'} **${sessionId}** · macro **${res.name}** — step ${res.steps.length}: ${added}\n${stepsBlock(res.steps)}\n`
        + `💡 Next you might add: ${next.map((x) => `\`${x}\``).join(', ')}  ·  when done: \`/macro run name:${res.name}\` or \`/macro loop name:${res.name}\`${guiHint(auto)}`,
      );
      return;
    }

    case 'script': {
      const parsed = M.parseScript(opt('steps'));
      if (!parsed.ok) { await safeReply({ content: `❌ ${parsed.error}\n\n**Actions:**\n${usageText()}`, ephemeral: true }); return; }
      const res = auto.macros.setScript(name, parsed.steps);
      if (!res.ok) { await safeReply({ content: `❌ ${res.error}`, ephemeral: true }); return; }
      await safeReply(`${res.replaced ? '♻️ Replaced' : '🆕 Created'} macro **${res.name}** on **${sessionId}** (${res.steps.length} steps):\n${stepsBlock(res.steps)}\nRun it: \`/macro run name:${res.name}\``);
      return;
    }

    case 'show': {
      const m = auto.macros.getMacro(name);
      if (!m) { await safeReply({ content: `❌ No macro named "${name}". Try \`/macro list\`.`, ephemeral: true }); return; }
      await safeReply(`📜 **${sessionId}** · macro **${m.name}** (${m.steps.length} steps)\n${stepsBlock(m.steps)}\n\`${clip(scriptLine(m.steps), 900)}\``);
      return;
    }

    case 'list': {
      const list = auto.macros.listMacros();
      if (!list.length) { await safeReply(`ℹ️ **${sessionId}** has no macros yet. Start with \`/macro add\` (suggestions will guide you) or \`/macro script\`.`); return; }
      await safeReply(`📚 **${sessionId}** macros:\n${list.map((m) => `• **${m.name}** — ${m.steps} step${m.steps === 1 ? '' : 's'}${m.looping ? ' 🔁 looping' : ''}`).join('\n')}`);
      return;
    }

    case 'undo': {
      const res = auto.macros.undoStep(name);
      if (!res.ok) { await safeReply({ content: `❌ ${res.error}`, ephemeral: true }); return; }
      await safeReply(`↩️ Removed last step (${M.describeStep(res.removed)}) from **${res.name}**:\n${stepsBlock(res.steps)}`);
      return;
    }

    case 'delstep': {
      const res = auto.macros.deleteStep(name, interaction.options.getInteger('step', true));
      if (!res.ok) { await safeReply({ content: `❌ ${res.error}`, ephemeral: true }); return; }
      await safeReply(`🗑️ Removed step (${M.describeStep(res.removed)}) from **${res.name}**:\n${stepsBlock(res.steps)}`);
      return;
    }

    case 'delete': {
      const res = auto.macros.deleteMacro(name);
      if (!res.ok) { await safeReply({ content: `❌ ${res.error}`, ephemeral: true }); return; }
      if (res.loopStopped) auto.stopMacroLoop();
      await safeReply(`🗑️ Deleted macro **${res.name}**${res.loopStopped ? ' (its loop was stopped too)' : ''}.`);
      return;
    }

    case 'run': {
      await interaction.deferReply();
      const loopNote = auto.isMacroLoopOn() ? '\n🔁 The loop macro was paused for this and resumes automatically.' : '';
      const r = await auto.runMacro(name);
      if (r.ok) await safeReply(`✅ **${sessionId}** · **${r.name}** finished — ${r.steps}/${r.total} steps.${loopNote}`);
      else if (r.cancelled) await safeReply(`⏹️ **${sessionId}** · **${r.name || name}** was stopped after ${r.steps ?? 0} step(s).${loopNote}`);
      else await safeReply(`❌ **${sessionId}** · **${r.name || name}** failed — ${r.error}${loopNote}`);
      return;
    }

    case 'loop': {
      const seconds = interaction.options.getInteger('seconds') ?? 5;
      const res = auto.startMacroLoop(name, seconds * 1000);
      if (!res.ok) { await safeReply({ content: `❌ ${res.error}`, ephemeral: true }); return; }
      await safeReply(`🔁 **${sessionId}** · loop **${res.name}** is now **ON** — ${res.steps} steps, every ${seconds}s after each run. Survives reconnects. Running another macro or \`/guiclick\` pauses it and it resumes by itself. Stop: \`/macro stop\`.`);
      return;
    }

    case 'stop': {
      const res = auto.stopAllMacros();
      await safeReply(`⏹️ **${sessionId}**: macro loop ${res.wasLooping ? '**stopped**' : 'was not running'}; anything in progress is being cancelled. (Saved macros are kept.)`);
      return;
    }

    case 'status': {
      const st = auto.getStatus();
      await safeReply(`**${sessionId}** macros\n${macroStatusLines(st.macro, { schedulerRunning: st.running }).join('\n')}`);
      return;
    }

    default:
      await safeReply({ content: 'Unknown /macro subcommand.', ephemeral: true });
  }
}

// ── Autocomplete (the "suggestions") ────────────────────────────────────────

const WAIT_PRESETS = [250, 500, 1000, 1500, 2000, 3000, 5000, 10000];
const COMMON_COMMANDS = ['/sell', '/ah', '/shop', '/warp', '/spawn', '/tpaccept', '/bal', '/kit'];

function matches(text, typed) {
  if (!typed) return true;
  return String(text).toLowerCase().includes(String(typed).toLowerCase());
}

/**
 * Suggestions for the focused option of /macro add (and macro names for the
 * other subcommands). Always returns ≤25 {name,value} choices.
 */
/** Player-inventory slot suggestions: "5 · Compass (hotbar, held)". Shared with /guiclick. */
function invSlotChoices(bot, typed = '') {
  const inv = bot?.state?.inventory?.slots || [];
  const held = Number(bot?.state?.inventory?.heldSlot || 0);
  const out = [];
  for (let i = 0; i < 36; i++) {
    if (isEmptySlot(inv[i])) continue;
    const label = clean(itemDisplayName(inv[i]) || itemName(inv[i]));
    const where = i < 9 ? (i === held ? 'hotbar, held' : 'hotbar') : 'inventory';
    if (matches(`${i} ${label}`, typed)) out.push({ name: clip(`${i} · ${label} (${where})`, 100), value: i });
  }
  return out.slice(0, 25);
}

function macroAutocomplete(interaction, bot) {
  const focused = interaction.options.getFocused(true);
  const typed = String(focused.value ?? '').trim();
  const auto = bot?.automation;
  const choices = [];
  const push = (name, value) => {
    if (choices.length < 25) choices.push({ name: clip(name, 100), value: clip(String(value), 100) });
  };

  if (focused.name === 'name') {
    for (const m of auto?.macros?.listMacros?.() || []) {
      if (matches(m.name, typed)) push(`${m.name} (${m.steps} steps${m.looping ? ', looping' : ''})`, m.name);
    }
    return choices;
  }

  if (focused.name === 'action') {
    // Put the context-aware next step first (⭐), then everything else.
    const macroName = interaction.options.getString('name');
    const existing = macroName ? auto?.macros?.getMacro?.(macroName) : null;
    // Rank by the ORDER of the suggestions (best next step first), not just
    // membership — otherwise `wait` outranks `waitgui` after a cmd step.
    const rank = new Map();
    M.suggestNext(existing?.steps || [], { guiOpen: !!auto?.sellGuiDebugDump?.().open })
      .forEach((t, i) => { const k = t.split(/\s+/)[0]; if (!rank.has(k)) rank.set(k, i); });
    const suggested = new Set(rank.keys());
    const rankOf = (a) => (rank.has(a.key) ? rank.get(a.key) : 99);
    const ordered = [...M.ACTIONS].sort((a, b) => rankOf(a) - rankOf(b));
    for (const a of ordered) {
      if (matches(a.key, typed) || matches(a.desc, typed)) {
        push(`${suggested.has(a.key) ? '⭐ ' : ''}${a.key} — ${a.desc}`, a.key);
      }
    }
    return choices;
  }

  if (focused.name === 'value') {
    const action = (interaction.options.getString('action') || '').trim().toLowerCase().split(/\s+/)[0];
    const dump = auto?.sellGuiDebugDump?.() || { open: false, slots: [] };

    if (action === 'click') {
      if (dump.open && dump.slots.length) {
        for (const s of dump.slots) {
          const label = clean(s.label || s.name);
          if (matches(`${s.slot} ${label}`, typed)) push(`${s.slot} · ${label}${s.count > 1 ? ` ×${s.count}` : ''}`, s.slot);
        }
      } else {
        // No GUI open: offer the slots that are usually buttons, and say so.
        for (const n of [0, 4, 11, 13, 15, 22, 31, 40, 45, 49, 53]) if (matches(n, typed)) push(`${n} (open the GUI first to see real slot names)`, n);
      }
      if (/^\d+$/.test(typed) && !choices.some((c) => c.value === typed)) choices.unshift({ name: `slot ${typed}`, value: typed });
      return choices.slice(0, 25);
    }

    if (action === 'clickname') {
      const seen = new Set();
      for (const s of dump.slots || []) {
        const label = clean(s.label || s.name);
        if (label && !seen.has(label) && matches(label, typed)) { seen.add(label); push(label, label); }
      }
      return choices;
    }

    if (action === 'wait' || action === 'sleep' || action === 'delay') {
      for (const ms of WAIT_PRESETS) {
        const label = ms >= 1000 ? `${ms / 1000}s` : `${ms}ms`;
        if (matches(ms, typed) || matches(label, typed)) push(`${label}  (${ms} ms)`, ms);
      }
      return choices;
    }

    if (action === 'waitgui') {
      for (const ms of [3000, 6000, 10000, 15000]) push(`${ms / 1000}s timeout`, ms);
      return choices;
    }

    if (action === 'cmd' || action === 'open') {
      const seen = new Set();
      const used = [];
      for (const m of auto?.macros?.listMacros?.() || []) {
        for (const st of auto.macros.getMacro(m.name)?.steps || []) if (st.type === 'cmd') used.push(st.text);
      }
      for (const c of [...used, ...COMMON_COMMANDS]) {
        if (!seen.has(c) && matches(c, typed)) { seen.add(c); push(c, c); }
      }
      if (typed && !seen.has(typed)) choices.unshift({ name: clip(typed.startsWith('/') ? typed : `/${typed}`, 100), value: clip(typed.startsWith('/') ? typed : `/${typed}`, 100) });
      return choices.slice(0, 25);
    }

    if (action === 'put') {
      push('all inventory items', 'all');
      const inv = bot?.state?.inventory?.slots || [];
      for (let i = 0; i < 36; i++) {
        if (isEmptySlot(inv[i])) continue;
        const label = clean(itemDisplayName(inv[i]) || itemName(inv[i]));
        if (matches(`${i} ${label}`, typed)) push(`inventory slot ${i} · ${label}`, i);
      }
      return choices;
    }

    if (action === 'invclick' || action === 'use' || action === 'invuse' || action === 'useitem') {
      for (const it of invSlotChoices(bot, typed)) push(it.name, it.value);
      if (!choices.length) push('0 (inventory is empty / not loaded yet — run /inv)', 0);
      return choices;
    }
    return choices; // say / close: free text, nothing to suggest
  }

  return choices;
}


// ── Button builder (/macro build) ───────────────────────────────────────────
//
// A message with a dropdown of the REAL slots of the GUI that is open right
// now plus buttons for the other actions. Every tap appends a step; in LIVE
// mode (default) the step is also executed immediately, so the GUI you are
// building against is the real one and you can see the next screen.

const builders = new Map();            // "session|macro" -> { live }
const BUILDER_PREFIX = 'mb';

const cid = (sessionId, name, action) => `${BUILDER_PREFIX}|${sessionId}|${name}|${action}`;

function renderPanel(bot, sessionId, name, { note = '', done = false } = {}) {
  const auto = bot.automation;
  const macro = auto.macros.getMacro(name) || { steps: [] };
  const st = builders.get(`${sessionId}|${name}`) || { live: true };

  if (done) {
    const embed = new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle(`✅ Macro "${name}" saved`)
      .setDescription(`${stepsBlock(macro.steps)}\n\n\`${clip(scriptLine(macro.steps), 900)}\``)
      .setFooter({ text: `Session ${sessionId}` });
    if (note) embed.addFields({ name: 'Result', value: clip(note, 1000) });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(cid(sessionId, name, 'runnow')).setLabel('▶ Run once').setStyle(ButtonStyle.Primary).setDisabled(!macro.steps.length),
      new ButtonBuilder().setCustomId(cid(sessionId, name, 'loop5')).setLabel('🔁 Loop every 5s').setStyle(ButtonStyle.Success).setDisabled(!macro.steps.length),
      new ButtonBuilder().setCustomId(cid(sessionId, name, 'stopall')).setLabel('⏹ Stop').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(cid(sessionId, name, 'reopen')).setLabel('✏️ Keep editing').setStyle(ButtonStyle.Secondary),
    );
    return { content: '', embeds: [embed], components: [row] };
  }

  const dump = auto.sellGuiDebugDump?.() || { open: false, slots: [] };
  const guiText = dump.open && dump.slots.length
    ? clip(dump.slots.slice(0, 12).map((x) => `\`${x.slot}\` ${clip(clean(x.label || x.name), 24)}${x.count > 1 ? ` ×${x.count}` : ''}`).join(' · ') + (dump.slots.length > 12 ? ' …' : ''), 1000)
    : '_No GUI open. Tap **📂 Open GUI…** and type the command (e.g. `/sell`)._';

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`🧱 Macro builder — ${name}`)
    .setDescription(macro.steps.length ? stepsBlock(macro.steps) : '_No steps yet. Start with **📂 Open GUI…**_')
    .addFields(
      { name: '🪟 GUI right now', value: guiText },
      { name: st.live ? '🟢 Live mode ON' : '⚪ Live mode OFF', value: st.live ? 'Each step is also **executed now** so you can see the next screen.' : 'Steps are only recorded, not executed.' },
    )
    .setFooter({ text: `Session ${sessionId} · pick a slot from the dropdown to add a click` });
  if (note) embed.addFields({ name: 'Last action', value: clip(note, 1000) });

  const select = new StringSelectMenuBuilder()
    .setCustomId(cid(sessionId, name, 'click'))
    .setPlaceholder(dump.open && dump.slots.length ? '👆 Click a slot in the open GUI…' : 'No GUI open — use 📂 Open GUI first');
  if (dump.open && dump.slots.length) {
    select.addOptions(dump.slots.slice(0, 25).map((x) => ({
      label: clip(`${x.slot} · ${clean(x.label || x.name)}${x.count > 1 ? ` ×${x.count}` : ''}`, 100),
      description: clip(clean(x.name), 100) || undefined,
      value: String(x.slot),
    })));
  } else {
    select.addOptions([{ label: '(nothing to click yet)', value: '-1' }]).setDisabled(true);
  }

  const btn = (action, label, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(cid(sessionId, name, action)).setLabel(label).setStyle(style);

  return {
    content: '',
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(select),
      new ActionRowBuilder().addComponents(
        btn('wait1', '⏱ Wait 1s'), btn('wait3', '⏱ Wait 3s'), btn('put', '📥 Put inventory'),
        btn('close', '❌ Close GUI'), btn('refresh', '🔄 Refresh'),
      ),
      new ActionRowBuilder().addComponents(
        btn('open', '📂 Open GUI…', ButtonStyle.Primary), btn('cmd', '⌨ Command…'), btn('say', '💬 Say…'),
        btn('undo', '↩ Undo'), btn('done', '✅ Done', ButtonStyle.Success),
      ),
      new ActionRowBuilder().addComponents(
        btn('live', st.live ? '🟢 Live: ON (tap to turn off)' : '⚪ Live: OFF (tap to turn on)', st.live ? ButtonStyle.Success : ButtonStyle.Secondary),
      ),
    ],
  };
}

function modalFor(sessionId, name, kind) {
  const cfg = {
    open: { title: 'Open a GUI', label: 'Command that opens it (e.g. /sell)', ph: '/sell', action: 'openm' },
    cmd:  { title: 'Run a command', label: 'Command (e.g. /bal)', ph: '/bal', action: 'cmdm' },
    say:  { title: 'Send a chat message', label: 'Message', ph: 'hello', action: 'saym' },
  }[kind];
  return new ModalBuilder()
    .setCustomId(cid(sessionId, name, cfg.action))
    .setTitle(cfg.title)
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('text').setLabel(cfg.label).setPlaceholder(cfg.ph).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(200),
    ));
}

/**
 * Handles every button / dropdown / modal of the builder.
 * @param {import('discord.js').Interaction} interaction
 */
async function handleBuilderInteraction(interaction, { bot, sessionId }) {
  const [, , name, action] = String(interaction.customId).split('|');
  const auto = bot?.automation;
  const reply = (payload) => interaction.reply({ ...payload, ephemeral: true }).catch(() => {});
  if (!auto?.macros) { await reply({ content: '❌ That session is not available anymore.' }); return; }
  const key = `${sessionId}|${name}`;
  if (!builders.has(key)) builders.set(key, { live: true });        // survives a bot restart
  const st = builders.get(key);

  // Modals must be opened as the FIRST response.
  if (interaction.isButton() && ['open', 'cmd', 'say'].includes(action)) {
    await interaction.showModal(modalFor(sessionId, name, action)).catch(() => {});
    return;
  }

  // Everything else may take a while (live runs) → acknowledge first.
  try { await interaction.deferUpdate(); } catch { return; }
  const edit = (payload) => interaction.editReply(payload).catch(() => {});

  let note = '';
  const add = async (steps, { run = false } = {}) => {
    const res = auto.macros.addSteps(name, steps);
    if (!res.ok) { note = `❌ ${res.error}`; return false; }
    note = `➕ ${steps.map(M.describeStep).join(' + ')}`;
    if (run && st.live) {
      const r = await auto.macros.runSteps(steps, 'macro builder');
      if (r.ok) { note += ' — ✅ ran'; await new Promise((r2) => setTimeout(r2, 600)); }
      else note += ` — ⚠️ ${r.cancelled ? 'cancelled' : r.error} (step is still saved; use ↩ Undo to remove it)`;
    }
    return true;
  };

  switch (action) {
    case 'click': {
      const slot = Number(interaction.values?.[0]);
      if (!Number.isInteger(slot) || slot < 0) { note = 'Nothing to click yet.'; break; }
      await add([{ type: 'click', slot }], { run: true });
      break;
    }
    case 'wait1': await add([{ type: 'wait', ms: 1000 }]); break;
    case 'wait3': await add([{ type: 'wait', ms: 3000 }]); break;
    case 'put':   await add([{ type: 'put' }], { run: true }); break;
    case 'close': await add([{ type: 'close' }], { run: true }); break;
    case 'refresh': note = '🔄 refreshed'; break;
    case 'undo': {
      const r = auto.macros.undoStep(name);
      note = r.ok ? `↩ removed: ${M.describeStep(r.removed)}` : `❌ ${r.error}`;
      break;
    }
    case 'live': st.live = !st.live; note = st.live ? '🟢 Live mode on' : '⚪ Live mode off'; break;
    case 'openm': case 'cmdm': case 'saym': {
      const text = String(interaction.fields?.getTextInputValue('text') ?? '').trim();
      const verb = action === 'openm' ? 'open' : action === 'cmdm' ? 'cmd' : 'say';
      const parsed = M.parseStep(`${verb} ${text}`);
      if (!parsed.ok) note = `❌ ${parsed.error}`;
      else await add(parsed.steps, { run: true });
      break;
    }
    case 'done': await edit(renderPanel(bot, sessionId, name, { done: true })); return;
    case 'reopen': break;
    case 'runnow': {
      const r = await auto.runMacro(name);
      const msg = r.ok ? `✅ ran ${r.steps}/${r.total} steps` : r.cancelled ? '⏹ stopped' : `❌ ${r.error}`;
      await edit(renderPanel(bot, sessionId, name, { done: true, note: msg }));
      return;
    }
    case 'loop5': {
      const r = auto.startMacroLoop(name, 5000);
      await edit(renderPanel(bot, sessionId, name, { done: true, note: r.ok ? '🔁 Loop ON — every 5s after each run. Pauses for other macros / /guiclick and resumes by itself.' : `❌ ${r.error}` }));
      return;
    }
    case 'stopall': {
      const r = auto.stopAllMacros();
      await edit(renderPanel(bot, sessionId, name, { done: true, note: r.wasLooping ? '⏹ Loop stopped' : '⏹ Nothing was looping' }));
      return;
    }
    default: note = 'Unknown button';
  }
  await edit(renderPanel(bot, sessionId, name, { note }));
}

module.exports = {
  BUILDER_PREFIX,
  renderPanel,
  handleBuilderInteraction,
  buildMacroCommand,
  handleMacro,
  macroAutocomplete,
  invSlotChoices,
  macroStatusLines,
  READ_ONLY_SUBCOMMANDS,
};
