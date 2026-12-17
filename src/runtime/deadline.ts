export interface ClockSource {
  now(): number;
  monotonicNow(): number;
  setTimeout(fn: () => void, ms: number, opts?: { unref?: boolean }): () => void;
}

export const defaultClock: ClockSource = {
  now: () => Date.now(),
  monotonicNow: () => performance.now(),
  setTimeout: (fn, ms, opts) => {
    const id = setTimeout(fn, ms);
    if (opts?.unref) id.unref?.();
    return () => clearTimeout(id);
  },
};

const DRIFT_GRACE_MS = 1000;
const DRIFT_RETRY_MS = 5000;
const WATCHDOG_SLACK_MS = 5000;
const WATCHDOG_MULTIPLIER = 1.5;
const SHELL_EXTRA_MS = 30_000;
const DEFAULT_MAX_WALL_MS = 600_000;

export function scheduleDriftSafeTimeout(
  clock: ClockSource,
  fn: () => void,
  ms: number,
): () => void {
  const target = clock.now() + ms;
  let cancel = clock.setTimeout(
    () => {
      if (clock.now() - target <= DRIFT_GRACE_MS) {
        fn();
        return;
      }
      cancel = clock.setTimeout(fn, DRIFT_RETRY_MS, { unref: true });
    },
    ms,
    { unref: true },
  );
  return () => cancel();
}

/**
 * Pause-aware script deadline: ticks only while this script's synchronous JS
 * turn is running, pausing during awaited tool calls and when other scripts hold calls.
 */
export function createScriptDeadline(
  timeoutMs: number,
  onTimeout: () => void,
  clock: ClockSource = defaultClock,
) {
  let activeCalls = 0;
  let pausedForOthers = false;
  let remainingMs = timeoutMs;
  let startedAt = 0;
  let clearTimer: (() => void) | undefined;
  let expired = false;
  let extendedForSleep = false;
  let running = false;

  const isPaused = () => activeCalls > 0 || (pausedForOthers && !extendedForSleep);

  const fire = () => {
    expired = true;
    onTimeout();
  };

  const arm = () => {
    if (!running || expired || clearTimer !== undefined || isPaused()) return;
    if (remainingMs <= 0) {
      fire();
      return;
    }
    startedAt = clock.now();
    clearTimer = clock.setTimeout(onTick, remainingMs, { unref: true });
  };

  const deduct = (elapsed: number) => {
    if (!extendedForSleep && elapsed - remainingMs > DRIFT_GRACE_MS) {
      extendedForSleep = true;
      remainingMs = DRIFT_RETRY_MS;
    } else {
      remainingMs -= elapsed;
    }
  };

  const onTick = () => {
    clearTimer = undefined;
    deduct(Math.max(clock.now() - startedAt, remainingMs));
    arm();
  };

  const sync = () => {
    if (isPaused() && clearTimer !== undefined) {
      clearTimer();
      clearTimer = undefined;
      deduct(clock.now() - startedAt);
    }
    arm();
  };

  return {
    start(alreadySpentMs = 0) {
      running = true;
      if (alreadySpentMs > 0 && !expired) {
        deduct(alreadySpentMs);
        if (remainingMs <= 0) {
          fire();
          return;
        }
      }
      arm();
    },
    onToolStart() {
      activeCalls++;
      sync();
    },
    onToolEnd() {
      activeCalls--;
      sync();
    },
    pauseForOthers() {
      pausedForOthers = true;
      sync();
    },
    resumeFromOthers() {
      pausedForOthers = false;
      sync();
    },
    charge(ms: number) {
      if (!running || expired || !isPaused()) return;
      deduct(ms);
      if (remainingMs <= 0) {
        fire();
        return;
      }
      arm();
    },
    cancel() {
      expired = true;
      clearTimer?.();
      clearTimer = undefined;
    },
  };
}

export class SignalEmitter<Args extends unknown[] = []> {
  #listeners = new Set<(...args: Args) => void>();

  subscribe(fn: (...args: Args) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  emit(...args: Args): void {
    for (const fn of [...this.#listeners]) fn(...args);
  }
}

export interface PauseSource {
  self: unknown;
  outstanding: { count: number; changed: SignalEmitter<[unknown, "start" | "end"]> };
  ownTimers: () => number;
  subscribeTurns: (fn: () => void) => () => void;
}

export function createPauseTracker(opts: {
  deadline: ReturnType<typeof createScriptDeadline>;
  self: unknown;
  outstanding: PauseSource["outstanding"];
  ownTimers: () => number;
  subscribeTurns: (fn: () => void) => () => void;
  clock?: ClockSource;
  afterTurn?: (fn: () => void) => void;
}) {
  const {
    deadline,
    self,
    outstanding,
    ownTimers,
    subscribeTurns,
    clock = defaultClock,
    afterTurn = setImmediate,
  } = opts;

  let ownPending = 0;
  let totalPending = outstanding.count;
  let paused = false;

  const updatePause = () => {
    const shouldPause = totalPending > 0 && ownTimers() === 0;
    if (shouldPause !== paused) {
      paused = shouldPause;
      if (paused) {
        deadline.pauseForOthers();
        deadline.charge(0);
      } else {
        deadline.resumeFromOthers();
      }
    }
  };
  updatePause();

  let inTurn = false;
  let unattributedStart: number | undefined;

  const flushCharge = () => {
    if (unattributedStart !== undefined) {
      deadline.charge(clock.monotonicNow() - unattributedStart);
      unattributedStart = undefined;
    }
  };
  const maybeStartUnattributed = () => {
    if (inTurn && ownPending === 0 && paused) {
      unattributedStart = clock.monotonicNow();
    }
  };
  const onTurnStart = () => {
    flushCharge();
    inTurn = true;
    maybeStartUnattributed();
    afterTurn(() => {
      flushCharge();
      updatePause();
      inTurn = false;
    });
  };

  const unsubChanged = outstanding.changed.subscribe((owner, dir) => {
    flushCharge();
    const delta = dir === "start" ? 1 : -1;
    if (owner === self) ownPending += delta;
    else totalPending += delta;
    updatePause();
    maybeStartUnattributed();
  });
  const unsubTurns = subscribeTurns(onTurnStart);

  return {
    turnStarted: onTurnStart,
    stop() {
      unsubChanged();
      unsubTurns();
    },
  };
}

/**
 * Total wall-clock cap for a script, with `.hold()` while waiting on permission prompts.
 */
export function createWallClockLimit(
  limitMs: number,
  onExpire: () => void,
  clock: ClockSource = defaultClock,
) {
  let remaining = limitMs;
  let holds = 0;
  let extended = false;
  let cleared = false;
  let startTime = clock.monotonicNow();
  let cancel = scheduleDriftSafeTimeout(clock, onExpire, remaining);

  return {
    hold() {
      if (cleared) return () => {};
      holds++;
      if (holds === 1) {
        cancel();
        remaining -= clock.monotonicNow() - startTime;
        if (remaining < DRIFT_RETRY_MS && !extended) {
          extended = true;
          remaining = DRIFT_RETRY_MS;
        }
        remaining = Math.max(0, remaining);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds--;
        if (holds === 0 && !cleared) {
          startTime = clock.monotonicNow();
          cancel = scheduleDriftSafeTimeout(clock, onExpire, remaining);
        }
      };
    },
    left() {
      if (cleared) return Number.POSITIVE_INFINITY;
      return holds > 0 ? remaining : remaining - (clock.monotonicNow() - startTime);
    },
    clear() {
      cleared = true;
      cancel();
    },
  };
}

/**
 * Per-inner-tool-call watchdog so hung tools fail predictably instead of stalling forever.
 */
export function createToolWatchdog(
  onHang: (info: { toolUseId: string; toolName: string; nativeTimeoutMs?: number }, watchdogMs: number) => void,
  clock: ClockSource = defaultClock,
) {
  const armed = new Map<string, () => void>();
  return {
    arm(info: { toolUseId: string; toolName: string; nativeTimeoutMs?: number; isShell?: boolean }) {
      armed.get(info.toolUseId)?.();
      armed.delete(info.toolUseId);
      if (info.nativeTimeoutMs === undefined) return;
      const watchdogMs =
        Math.ceil(info.nativeTimeoutMs * WATCHDOG_MULTIPLIER) +
        WATCHDOG_SLACK_MS +
        (info.isShell ? SHELL_EXTRA_MS : 0);
      if (watchdogMs >= DEFAULT_MAX_WALL_MS) return;
      armed.set(
        info.toolUseId,
        scheduleDriftSafeTimeout(clock, () => {
          armed.delete(info.toolUseId);
          onHang(info, watchdogMs);
        }, watchdogMs),
      );
    },
    clear(toolUseId: string) {
      armed.get(toolUseId)?.();
      armed.delete(toolUseId);
    },
    cancel() {
      for (const stop of armed.values()) stop();
      armed.clear();
    },
  };
}

/**
 * Coalesces late `self.log(...)` lines emitted after an async eval settled.
 */
export function createLateLogBatcher(onBatch: (linesText: string) => void) {
  let lines: string[] = [];
  let chars = 0;
  let firstAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let discarded = false;

  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const batch = lines;
    lines = [];
    chars = 0;
    if (batch.length === 0) return;
    onBatch(batch.join("\n"));
  };

  return {
    push(line: string) {
      if (discarded) return;
      if (lines.length === 0) firstAt = Date.now();
      lines.push(line);
      chars += line.length + 1;
      if (lines.length >= 200 || chars >= 32_768) {
        flush();
        return;
      }
      if (timer !== undefined) clearTimeout(timer);
      const wait = Math.min(250, Math.max(0, 2000 - (Date.now() - firstAt)));
      timer = setTimeout(flush, wait);
      timer.unref?.();
    },
    flush,
    discard() {
      discarded = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      lines = [];
      chars = 0;
    },
  };
}
