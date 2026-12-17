import { AsyncResource } from "node:async_hooks";

export interface TimerOwner {
  readonly ended: boolean;
  readonly outside: boolean;
  readonly timers: Set<number>;
  refuseTimer(onRefused?: () => void): void;
}

export interface TurnNotifier {
  start(owner: TimerOwner): void;
  resume(owner: TimerOwner): void;
}

const OUTSIDE_TIMER_BASE = 1_073_741_824; // 2^30

/**
 * Tracks armed setTimeout / setInterval / sleep timers per script execution
 * and automatically clears them when the script ends.
 */
export class TimerRegistry {
  readonly armed = new Map<number, { owner: TimerOwner; clear: () => void }>();
  readonly #turns: TurnNotifier;
  #nextId = 1;
  #nextOutsideId = OUTSIDE_TIMER_BASE;

  constructor(turns: TurnNotifier) {
    this.#turns = turns;
  }

  arm(
    owner: TimerOwner,
    ms: number | undefined,
    repeats: boolean,
    onFire: (id: number) => void,
    onRefused?: () => void,
  ): number {
    if (owner.ended) {
      owner.refuseTimer(
        onRefused &&
          AsyncResource.bind(() => {
            this.#turns.start(owner);
            onRefused();
          }),
      );
      return 0;
    }
    const id = owner.outside ? this.#nextOutsideId++ : this.#nextId++;
    const delay = typeof ms === "number" && Number.isFinite(ms) ? ms : 0;
    const fire = () => {
      if (!repeats) {
        owner.timers.delete(id);
        this.armed.delete(id);
      }
      this.#turns.start(owner);
      onFire(id);
    };
    const armedMap = this.armed;
    function onInterval(this: ReturnType<typeof setInterval>) {
      if (armedMap.has(id)) fire();
      else clearInterval(this);
    }
    const clear = repeats
      ? clearInterval.bind(undefined, setInterval(onInterval, delay))
      : clearTimeout.bind(undefined, setTimeout(fire, delay));

    owner.timers.add(id);
    this.armed.set(id, { owner, clear });
    return id;
  }

  disarm(id: number): void {
    const entry = this.armed.get(id);
    if (entry === undefined) return;
    entry.clear();
    entry.owner.timers.delete(id);
    this.armed.delete(id);
  }

  clearAll(): void {
    for (const id of [...this.armed.keys()]) {
      this.disarm(id);
    }
  }

  clearOf(owner: TimerOwner): number {
    const count = owner.timers.size;
    for (const id of [...owner.timers]) {
      this.disarm(id);
    }
    return count;
  }
}
