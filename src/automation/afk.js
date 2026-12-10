'use strict';

/**
 * automation/afk.js — Anti-AFK system
 *
 * Sends periodic jump + random head movement to prevent AFK kicks.
 */

class AfkManager {
  constructor(protocol, state) {
    this.protocol = protocol;
    this.state = state;
    this.active = false;
    this.jumpInterval = 30;  // seconds
    this.jumpCount = 0;
    this._jumpTimer = null;
    this._lookTimer = null;
  }

  start() {
    if (this.active) return;
    this.active = true;

    // Jump periodically
    this._jumpTimer = setInterval(() => {
      this._sendJump();
    }, this.jumpInterval * 1000);

    // Random look every 10-20 seconds
    this._scheduleLook();
  }

  stop() {
    this.active = false;
    if (this._jumpTimer) { clearInterval(this._jumpTimer); this._jumpTimer = null; }
    if (this._lookTimer) { clearTimeout(this._lookTimer); this._lookTimer = null; }
  }

  setJumpInterval(seconds) {
    this.jumpInterval = Math.max(5, Math.min(300, seconds));
    if (this.active) {
      // Restart with new interval
      this.stop();
      this.start();
    }
  }

  getStatus() {
    return {
      active: this.active,
      jumpInterval: this.jumpInterval,
      jumpCount: this.jumpCount,
    };
  }

  _sendJump() {
    if (!this.protocol.isConnected() || !this.protocol._client) return;

    try {
      // BUG FIX: this always sent the OLD standalone `player_action` jump
      // packet. Modern Bedrock servers (1.21.80+, this codebase's default
      // target — DonutSMP included) expect jump/movement through the
      // ongoing `player_auth_input` stream instead; a standalone
      // player_action jump is generally just ignored, so AFK jumping
      // silently did nothing on any current server. Route through the same
      // mechanism _sendRandomLook already correctly uses, when available;
      // fall back to the legacy packet only for servers pinned below
      // 1.21.80 via MC_SERVER_VERSION, where player_auth_input isn't sent
      // at all (see protocol/client.js's _sendPlayerAuthInput guard).
      const usesModernInput = this.protocol._isAtLeast
        && this.protocol._isAtLeast('1.21.80')
        && typeof this.protocol._sendPlayerAuthInput === 'function';

      if (usesModernInput) {
        this._sendModernJump();
      } else {
        const entityId = this.state.player?.entityRuntimeId;
        if (!entityId) return;
        this.protocol._client.queue('player_action', {
          runtime_entity_id: entityId,
          action:            'jump',
          position:          { x: 0, y: 0, z: 0 },
          result_position:   { x: 0, y: 0, z: 0 },
          face:              0,
        });
      }

      this.jumpCount++;
    } catch {}
  }

  /**
   * Simulates a jump arc by feeding a few frames of raised Y position
   * through setGameplayInputState -> _sendPlayerAuthInput (the same public
   * hook the gameplay/movement layer uses) — this is what the server
   * actually reads as "the player jumped" on 1.21.80+, unlike the old
   * standalone player_action packet.
   */
  _sendModernJump() {
    const pos = this.state.player?.position;
    if (!pos) return;
    const baseY = pos.y;
    const arc = [0.42, 0.35, 0.20, 0.08, 0]; // simple rise-then-fall, ~5 frames @60ms ≈ real jump duration
    let i = 0;
    const step = () => {
      if (!this.active || !this.protocol.isConnected?.()) { this.protocol.clearGameplayInputState?.(); return; }
      if (i >= arc.length) { this.protocol.clearGameplayInputState?.(); return; }
      this.protocol.setGameplayInputState?.({ position: { x: pos.x, y: baseY + arc[i], z: pos.z } });
      try { this.protocol._sendPlayerAuthInput(); } catch {}
      i++;
      setTimeout(step, 60);
    };
    step();
  }

  _sendRandomLook() {
    if (!this.protocol.isConnected() || !this.protocol._client) return;

    try {
      const pos = this.state.player?.position;
      if (!pos) return;

      // Random yaw change (-30 to +30 degrees)
      const currentYaw = this.state.player?.rotation?.yaw ?? 0;
      const yaw = currentYaw + (Math.random() - 0.5) * 60;
      const pitch = (Math.random() - 0.5) * 20;

      if (this.state.player) {
        this.state.player.rotation = { pitch, yaw };
      }

      if (typeof this.protocol._sendPlayerAuthInput === 'function') {
        this.protocol._sendPlayerAuthInput();
      }
    } catch {}
  }

  _scheduleLook() {
    if (!this.active) return;
    const delay = 10000 + Math.random() * 10000; // 10-20 seconds
    this._lookTimer = setTimeout(() => {
      this._sendRandomLook();
      this._scheduleLook();
    }, delay);
  }
}

module.exports = { AfkManager };
