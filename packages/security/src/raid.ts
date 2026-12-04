import type { RaidConfig } from "./config.js";

export type RaidLevel = "none" | "warning" | "lockdown_candidate";

export interface DetectorResult {
  level: RaidLevel;
  count: number;
  windowSeconds: number;
  /** Distinct accounts or targets seen in the window. */
  subjectIds: string[];
}

interface WindowEvent {
  at: number;
  id: string;
}

/** Fixed-capacity sliding window over timestamps, queried with any window size. */
class SlidingWindow {
  private events: WindowEvent[] = [];

  constructor(private readonly capacity = 5_000) {}

  add(id: string, at: number): void {
    this.events.push({ at, id });
    if (this.events.length > this.capacity) this.events = this.events.slice(-this.capacity);
  }

  query(at: number, windowMs: number): { count: number; ids: string[] } {
    const start = at - windowMs;
    const ids = new Set<string>();
    let count = 0;
    for (const event of this.events) {
      if (event.at > start) {
        count += 1;
        ids.add(event.id);
      }
    }
    return { count, ids: [...ids] };
  }

  clear(): void {
    this.events = [];
  }
}

const NONE: DetectorResult = { level: "none", count: 0, windowSeconds: 0, subjectIds: [] };

/**
 * In-memory raid detector for one bot process.
 *
 * Windows are intentionally process-local: a restart clears them, which is
 * safe because the durable record of a raid is the `raid_incidents` row that
 * the caller creates from a non-`none` result.
 */
export class RaidDetector {
  // One window per event type. Events are recorded once; each detector
  // threshold queries the window with its own size, so equal or overlapping
  // window sizes cannot double-count an event.
  private readonly joins = new SlidingWindow();
  private readonly leaves = new SlidingWindow();
  private readonly bans = new SlidingWindow();
  private readonly kicks = new SlidingWindow();
  private readonly lastAlertAt = new Map<string, number>();
  private joinFloodActiveUntil = 0;

  constructor(
    private config: RaidConfig,
    private readonly clock: () => number = Date.now,
  ) {}

  updateConfig(config: RaidConfig): void {
    this.config = config;
  }

  recordJoin(userId: string): DetectorResult {
    if (!this.config.enabled) return NONE;
    const now = this.clock();
    this.joins.add(userId, now);

    const lockdownState = this.joins.query(now, this.config.joinLockdownWindowSeconds * 1000);
    if (lockdownState.count >= this.config.joinLockdownCount) {
      this.joinFloodActiveUntil = now + this.config.joinLockdownWindowSeconds * 1000;
      return {
        level: "lockdown_candidate",
        count: lockdownState.count,
        windowSeconds: this.config.joinLockdownWindowSeconds,
        subjectIds: lockdownState.ids,
      };
    }
    const warningState = this.joins.query(now, this.config.joinWarningWindowSeconds * 1000);
    if (warningState.count >= this.config.joinWarningCount) {
      this.joinFloodActiveUntil = now + this.config.joinWarningWindowSeconds * 1000;
      return {
        level: "warning",
        count: warningState.count,
        windowSeconds: this.config.joinWarningWindowSeconds,
        subjectIds: warningState.ids,
      };
    }
    return NONE;
  }

  /** True while a recent join burst is still inside its window. */
  isJoinFloodActive(): boolean {
    return this.clock() < this.joinFloodActiveUntil;
  }

  recordLeave(userId: string): DetectorResult {
    if (!this.config.enabled) return NONE;
    const now = this.clock();
    this.leaves.add(userId, now);
    const state = this.leaves.query(now, this.config.leaveWarningWindowSeconds * 1000);
    if (state.count >= this.config.leaveWarningCount) {
      return {
        level: "warning",
        count: state.count,
        windowSeconds: this.config.leaveWarningWindowSeconds,
        subjectIds: state.ids,
      };
    }
    return NONE;
  }

  recordBan(targetId: string): DetectorResult {
    return this.recordModeration(this.bans, targetId);
  }

  recordKick(targetId: string): DetectorResult {
    return this.recordModeration(this.kicks, targetId);
  }

  private recordModeration(window: SlidingWindow, targetId: string): DetectorResult {
    if (!this.config.enabled) return NONE;
    const now = this.clock();
    window.add(targetId, now);
    const state = window.query(now, this.config.banKickWindowSeconds * 1000);
    if (state.count >= this.config.banKickWarningCount) {
      return {
        level: "warning",
        count: state.count,
        windowSeconds: this.config.banKickWindowSeconds,
        subjectIds: state.ids,
      };
    }
    return NONE;
  }

  /**
   * Returns true when an alert for `detector` may be sent. Calling it records
   * the alert time, so repeated calls inside the cooldown return false.
   */
  shouldAlert(detector: string): boolean {
    const now = this.clock();
    const cooldownMs = this.config.alertCooldownSeconds * 1000;
    const last = this.lastAlertAt.get(detector);
    if (last !== undefined && now - last < cooldownMs) return false;
    this.lastAlertAt.set(detector, now);
    return true;
  }

  reset(): void {
    for (const window of [this.joins, this.leaves, this.bans, this.kicks]) window.clear();
    this.lastAlertAt.clear();
    this.joinFloodActiveUntil = 0;
  }
}
