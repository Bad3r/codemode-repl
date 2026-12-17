export interface EvalLedgerEntry {
  id: number;
  snippet: string;
  startedAt: number;
  state: "waiting" | "running" | "detached" | "late";
  settled: boolean;
  abort: () => string;
}

export interface EvalListEntry {
  id: number;
  snippet: string;
  runningMs: number;
  state: "waiting" | "running" | "detached" | "late";
  self: boolean;
}

const MAX_SNIPPET_CHARS = 80;

function makeSnippet(code: string): string {
  const firstLine = code.trim().split("\n", 1)[0]?.trim() ?? "";
  return firstLine.length > MAX_SNIPPET_CHARS
    ? `${firstLine.slice(0, MAX_SNIPPET_CHARS)}…`
    : firstLine;
}

/**
 * Tracks in-flight / detached evals so scripts can inspect `running()` and
 * call `.abort()` on another running script.
 */
export class EvalLedger {
  #entries = new Map<number, EvalLedgerEntry>();
  #nextId = 1;

  dispatch(
    code: string,
    run: (evalId: number, abortController: AbortController) => Promise<unknown>,
    opts: { detachAfterMs?: number; onSettled?: (evalId: number, result: unknown, error?: unknown) => void } = {},
  ): {
    evalId: number;
    promise: Promise<{ settled: boolean; value?: unknown; error?: unknown }>;
    abortController: AbortController;
  } {
    const evalId = this.#nextId++;
    const abortController = new AbortController();
    const entry: EvalLedgerEntry = {
      id: evalId,
      snippet: makeSnippet(code),
      startedAt: Date.now(),
      state: "running",
      settled: false,
      abort: () => {
        if (entry.settled && entry.state !== "late") return "already finished";
        abortController.abort(new Error(`Aborted eval #${evalId}`));
        return "";
      },
    };
    this.#entries.set(evalId, entry);

    const execPromise = run(evalId, abortController)
      .then((value) => {
        entry.settled = true;
        this.#entries.delete(evalId);
        opts.onSettled?.(evalId, value);
        return { settled: true, value };
      })
      .catch((error) => {
        entry.settled = true;
        this.#entries.delete(evalId);
        opts.onSettled?.(evalId, undefined, error);
        return { settled: true, error };
      });

    if (opts.detachAfterMs === undefined) {
      return { evalId, promise: execPromise, abortController };
    }

    const detachPromise = new Promise<{ settled: boolean }>((resolve) => {
      const timer = setTimeout(() => {
        if (!entry.settled) entry.state = "detached";
        resolve({ settled: false });
      }, opts.detachAfterMs);
      timer.unref?.();
      execPromise.finally(() => clearTimeout(timer));
    });

    return {
      evalId,
      promise: Promise.race([execPromise, detachPromise]),
      abortController,
    };
  }

  markLate(evalId: number, abortFn?: () => void): void {
    const entry = this.#entries.get(evalId);
    if (entry) {
      entry.state = "late";
      entry.settled = true;
      if (abortFn) {
        entry.abort = () => {
          abortFn();
          this.#entries.delete(evalId);
          return "";
        };
      }
    }
  }

  remove(evalId: number): void {
    this.#entries.delete(evalId);
  }

  list(selfId?: number): EvalListEntry[] {
    const now = Date.now();
    return [...this.#entries.values()].map((e) => ({
      id: e.id,
      snippet: e.snippet,
      runningMs: Math.max(0, now - e.startedAt),
      state: e.state,
      self: selfId !== undefined && e.id === selfId,
    }));
  }

  abort(id: number): string {
    const entry = this.#entries.get(id);
    if (!entry) return "no such running eval";
    return entry.abort();
  }
}
