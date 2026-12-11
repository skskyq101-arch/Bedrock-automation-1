const path = require('path');

const DEFAULT_CONFIG = {
  server: {
    address: '127.0.0.1',
    port: 19132,
    // 'latest' resolves at connect-time to protocol/client.js's
    // TESTED_LATEST_VERSION — that file is the ONE place that constant is
    // defined now. Do not hardcode a specific version string here; two
    // duplicate hardcoded defaults drifting out of sync with each other
    // (and with protocol/client.js's own constant) was the actual cause of
    // "Outdated Bedrock client" kicks even after that file's value was
    // updated. Override per-deployment with the MC_SERVER_VERSION env var
    // if you specifically need to pin an older version.
    version: 'latest',
    mtu: 1400,
    connectionTimeout: 30000,
    keepAliveInterval: 5000,
    chunkRadius: 8,
  },
  protocol: {
    queueMaxSize: 128,
    sendInterval: 50,
    compressionThreshold: 256,
    // Geyser anti-cheats (Boar on BattlePie / DonutSMP) read latency replies
    // in nanoseconds: responseTimestamp / 1_000_000 must match the id they
    // sent. Unscaled replies get "Boar > Timed out!" ~15s after spawn.
    // Real clients scale too. MC_LATENCY_SCALE=1 turns it off.
    networkStackLatencyScale: 1000000,
  },
  auth: {
    mode: 'offline',
    username: 'BedrockBot',
    clientId: '00000000441cc96b',
    redirectUri: 'https://login.live.com/oauth20_desktop.srf',
  },
  reconnect: {
    enabled: true,
    maxRetries: 3,
    baseDelay: 1000,
    maxDelay: 60000,
    multiplier: 2,
    jitterRange: 500,
    minDelay: 1000,
    maxAttemptsPerMin: 5,
    cooldownOnSuccess: 30000,
  },
  discord: {
    enabled: false,
    token: '',
    guildId: '',
    // Sessions, channel bindings, and the logs channel are NOT stored here —
    // they're created live via /newsession, /setchannel, /setlogschannel
    // and persisted to .auth_cache/sessions.json (see src/discord/sessions_store.js).
  },
  automation: {
    enabled: false,
    tickMs: 50,
    actions: {
      // Select the sword slot and swing every intervalMs (left-click auto-hit).
      // slot is 0-indexed: 0 = first hotbar slot. Put a sword there manually.
      autoHit: { enabled: false, slot: 0, intervalMs: 1000 },
      // Select the food slot and hold "use item" for durationMs every intervalMs.
      // slot is 0-indexed: 1 = second hotbar slot. Put food there manually.
      autoEat: { enabled: false, slot: 1, intervalMs: 300000, durationMs: 10000 },
      // Every intervalMs: run `command`, dump every inventory item into the
      // opened GUI, then close it (ESC) to complete the sale. Container ids are
      // ContainerSlotType names from the protocol; run `.sell debug` once to see
      // what your server's GUI uses and adjust if needed.
      autoSell: {
        enabled: false,
        intervalMs: 30000,             // 30 sec
        command: '/sell',
        inventoryContainer: 'hotbar_and_inventory', // source: player slots 0..35
        cursorContainer: 'cursor',
        guiContainer: 'container',     // destination: the sell GUI slots
        guiSize: 54,                   // double-chest sized GUI
        inventorySlots: 36,
        openTimeoutMs: 5000,
        perItemTimeoutMs: 2500,
        settleMs: 250,
        saleTimeoutMs: 5000,
        maxOpenRetries: 2,
        maxItemRetries: 1,
        saleRegex: '',                 // empty → default /\$[\d,]+(\.\d+)?/
        debug: false,
      },
      // Continuous /ah sell <price> loop (started via `.ahsell <price>`, not on spawn).
      ahSell: {
        intervalMs: 400,
        command: '/ah sell',
        inventoryContainer: 'hotbar_and_inventory',
        inventorySlots: 36,
        hotbarSize: 9,
        limitCooldownMs: 300000,       // 5 min after auction limit chat
        sellTimeoutMs: 4000,
        perMoveTimeoutMs: 1500,
        debug: false,
      },
    },
  },
  gameplay: {
    interaction: {
      usePlayerAuthInput: false,
    },
    movement: {
      speed: 4.0,
      tickMs: 50,
      arrivalRadius: 0.35,
      pathArrivalRadius: 0.6,
      maxNodes: 4096,
      positionReadyTimeout: 3000,
      useServerCorrections: true,
    },
    pull: {
      searchRadius: 32,
      yRadius: 8,
      interactRange: 4.5,
      confirmationTimeout: 1500,
      preferWaypoints: true,
      waypoints: [],
      standYOffsets: [0, -1, -2, 1],
      allowedBlocks: [
        'spruce_trapdoor',
        'oak_trapdoor',
        'birch_trapdoor',
        'jungle_trapdoor',
        'acacia_trapdoor',
        'dark_oak_trapdoor',
        'mangrove_trapdoor',
        'cherry_trapdoor',
        'bamboo_trapdoor',
        'crimson_trapdoor',
        'warped_trapdoor',
        'wooden_trapdoor',
        'trapdoor',
      ],
      deniedBlocks: [
        'copper_trapdoor',
        'exposed_copper_trapdoor',
        'weathered_copper_trapdoor',
        'oxidized_copper_trapdoor',
        'waxed_copper_trapdoor',
        'waxed_exposed_copper_trapdoor',
        'waxed_weathered_copper_trapdoor',
        'waxed_oxidized_copper_trapdoor',
      ],
    },
    mining: {
      searchRadius: 24,
      yRadius: 24,
      interactRange: 4.5,
      confirmationTimeout: 3500,
      maxBlocksPerCommand: 16,
      collectDrops: true,
      collectRadius: 8,
      requireInventoryGain: true,
      inventoryGainTimeout: 2500,
      autoSelectTool: true,
      standYOffsets: [0, 1, -1, 2, -2],
    },
  },
  ui: {
    historySize: 50,
    prompt: '> ',
  },
  logging: {
    level: 'info',
    timestamp: true,
  },
};

function deepMerge(target, source) {
  const result = { ...target };

  for (const key of Object.keys(source)) {
    const sourceValue = source[key];
    const targetValue = result[key];

    if (sourceValue === null || sourceValue === undefined) {
      continue;
    }

    if (Array.isArray(sourceValue)) {
      result[key] = sourceValue;
    } else if (typeof sourceValue === 'object' && sourceValue !== null) {
      if (typeof targetValue === 'object' && targetValue !== null) {
        result[key] = deepMerge(targetValue, sourceValue);
      } else {
        result[key] = sourceValue;
      }
    } else {
      result[key] = sourceValue;
    }
  }

  return result;
}

class ConfigManager {
  constructor() {
    this.config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    this.configPath = null;
  }

  load(configPath) {
    this.configPath = configPath;
    try {
      // Resolve relative to CWD so `node src/main.js --config foo.js` works
      const resolved = path.resolve(process.cwd(), configPath);
      const userConfig = require(resolved);
      this.config = deepMerge(DEFAULT_CONFIG, userConfig);
    } catch (e) {
      console.warn(`Failed to load config from ${configPath}, using defaults: ${e.message}`);
    }
    return this.config;
  }

  /**
   * Build config purely from environment variables + production-sensible
   * fallbacks — no config.js file required. This is the default path for
   * `npm start`: the process boots, Discord control comes online, and the
   * Minecraft server itself is only connected once MC_SERVER_ADDRESS is set
   * OR a `/join` (Discord) / `.join` (terminal) command supplies one.
   */
  loadFromEnv() {
    const env = process.env;
    const bool = (v, def) => (v === undefined || v === '' ? def : /^(1|true|yes|on)$/i.test(v));
    const int  = (v, def) => (v === undefined || v === '' ? def : parseInt(v, 10));

    const overrides = {
      server: {
        address: env.MC_SERVER_ADDRESS || this.config.server.address,
        port: int(env.MC_SERVER_PORT, this.config.server.port),
        version: env.MC_SERVER_VERSION || 'latest',
        chunkRadius: int(env.MC_CHUNK_RADIUS, 6),
      },
      protocol: {
        networkStackLatencyScale: int(env.MC_LATENCY_SCALE, this.config.protocol.networkStackLatencyScale),
      },
      auth: {
        mode: env.MC_AUTH_MODE || 'microsoft',
        username: env.MC_USERNAME || 'BedrockBot',
      },
      reconnect: {
        enabled: bool(env.RECONNECT_ENABLED, true),
        maxRetries: int(env.RECONNECT_MAX_RETRIES, 5),
      },
      automation: {
        enabled: bool(env.AUTOMATION_ENABLED, true),
        actions: {
          autoHit: { enabled: bool(env.AUTO_HIT, false) },
          autoEat: { enabled: bool(env.AUTO_EAT, false) },
          autoSell: { enabled: bool(env.AUTO_SELL, false) },
        },
      },
      discord: {
        enabled: bool(env.DISCORD_ENABLED, true),
        token: env.DISCORD_TOKEN || '',
        guildId: env.DISCORD_GUILD_ID || '',
      },
      logging: {
        level: env.LOG_LEVEL || 'info',
      },
    };

    this.config = deepMerge(this.config, overrides);
    // Only auto-connect on boot if a real address was explicitly given via
    // env. Otherwise the bot comes up idle (Discord + keepalive still start)
    // and waits for /join or .join to pick a server.
    this.autoConnect = !!env.MC_SERVER_ADDRESS;
    return this.config;
  }

  get(path) {
    const keys = path.split('.');
    let result = this.config;
    for (const key of keys) {
      result = result?.[key];
    }
    return result;
  }

  set(path, value) {
    const keys = path.split('.');
    let target = this.config;
    for (let i = 0; i < keys.length - 1; i++) {
      target = target[keys[i]];
    }
    target[keys[keys.length - 1]] = value;
  }

  getAll() {
    return JSON.parse(JSON.stringify(this.config));
  }

  mergeConfig(userConfig) {
    this.config = deepMerge(this.config, userConfig);
  }

  reset() {
    this.config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
}

module.exports = { ConfigManager, DEFAULT_CONFIG, deepMerge };
