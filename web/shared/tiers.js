// Adaptive quality-tier selection with hysteresis. Pure module.
// Tier ids: 0 = A (best), 1 = B, 2 = C (lightest). "Downgrade" = id + 1.
//
// Rules
//  - Bad report: drop rate > 2 %, any underrun, buffer < min(40 % of target, 25 ms), or RTT > 250 ms.
//  - Downgrade after 2 consecutive bad reports, or immediately on a severe
//    report (drop rate > 20 %), but never twice within `minDwellMs`.
//  - Upgrade only after `upgradeAfterMs` of continuous good reports
//    (drop rate 0, buffer >= 70 % of target, RTT < 120 ms) and only if the
//    capacity budget allows it.
//  - Flap guard: a downgrade within `flapWindowMs` of an upgrade doubles the
//    upgrade wait (up to `maxUpgradeAfterMs`); long stability halves it again.

import { LOWEST_TIER, HIGHEST_TIER } from './protocol.js';

export class TierSelector {
  constructor({
    initialTier = 0,
    minDwellMs = 4000,
    upgradeAfterMs = 15000,
    maxUpgradeAfterMs = 240000,
    flapWindowMs = 30000,
  } = {}) {
    this.tier = initialTier;
    this.minDwellMs = minDwellMs;
    this.baseUpgradeAfterMs = upgradeAfterMs;
    this.upgradeAfterMs = upgradeAfterMs;
    this.maxUpgradeAfterMs = maxUpgradeAfterMs;
    this.flapWindowMs = flapWindowMs;
    this.badStreak = 0;
    this.goodSinceMs = null;
    this.lastChangeMs = -Infinity;
    this.lastUpgradeMs = -Infinity;
    this.history = [];
  }

  static classify({ dropRate = 0, underruns = 0, bufferMs, targetMs, rttMs = 0 }) {
    // With auto (low) latency a small buffer is normal, so "low" is judged
    // against an absolute floor as well as against the target.
    const buf = Number.isFinite(bufferMs) ? bufferMs : Infinity;
    const lowBuf = targetMs > 0 && buf < Math.min(0.4 * targetMs, 25);
    const healthyBuf = !(targetMs > 0) || buf >= Math.min(0.7 * targetMs, 40);
    if (dropRate > 0.2) return 'severe';
    if (dropRate > 0.02 || underruns > 0 || lowBuf || rttMs > 250) return 'bad';
    if (dropRate === 0 && healthyBuf && rttMs < 120) return 'good';
    return 'ok';
  }

  /**
   * Feed one report (about once per second). `canUpgrade(nextTier)` lets the
   * server veto upgrades that would exceed the network budget.
   * Returns the new tier if it changed, otherwise null.
   */
  update(report, nowMs, canUpgrade = () => true) {
    const cls = TierSelector.classify(report);
    let change = null;

    if (cls === 'severe' || cls === 'bad') {
      this.goodSinceMs = null;
      this.badStreak++;
      const due = cls === 'severe' || this.badStreak >= 2;
      if (due && this.tier < LOWEST_TIER && nowMs - this.lastChangeMs >= this.minDwellMs) {
        if (nowMs - this.lastUpgradeMs < this.flapWindowMs) {
          this.upgradeAfterMs = Math.min(this.maxUpgradeAfterMs, this.upgradeAfterMs * 2);
        }
        change = this.tier + 1;
      }
    } else {
      this.badStreak = 0;
      if (cls === 'good') {
        if (this.goodSinceMs === null) this.goodSinceMs = nowMs;
        const stable = nowMs - this.goodSinceMs;
        if (
          this.tier > HIGHEST_TIER &&
          stable >= this.upgradeAfterMs &&
          nowMs - this.lastChangeMs >= this.upgradeAfterMs &&
          canUpgrade(this.tier - 1)
        ) {
          change = this.tier - 1;
          this.lastUpgradeMs = nowMs;
        }
        // Long stability relaxes the flap penalty.
        if (stable >= 4 * this.upgradeAfterMs && this.upgradeAfterMs > this.baseUpgradeAfterMs) {
          this.upgradeAfterMs = Math.max(this.baseUpgradeAfterMs, this.upgradeAfterMs / 2);
          this.goodSinceMs = nowMs;
        }
      } else {
        this.goodSinceMs = null;
      }
    }

    if (change !== null) {
      this.history.push({ at: nowMs, from: this.tier, to: change, cls });
      if (this.history.length > 50) this.history.shift();
      this.tier = change;
      this.lastChangeMs = nowMs;
      this.badStreak = 0;
      this.goodSinceMs = null;
    }
    return change;
  }

  /** Force a downgrade from outside (e.g. server-side send-queue drops). */
  forceDowngrade(nowMs) {
    if (this.tier >= LOWEST_TIER || nowMs - this.lastChangeMs < this.minDwellMs) return null;
    if (nowMs - this.lastUpgradeMs < this.flapWindowMs) {
      this.upgradeAfterMs = Math.min(this.maxUpgradeAfterMs, this.upgradeAfterMs * 2);
    }
    this.tier++;
    this.lastChangeMs = nowMs;
    this.goodSinceMs = null;
    this.badStreak = 0;
    return this.tier;
  }
}
