const RING_MAX_LINES = 2000;
const RING_MAX_BYTES = 1_048_576; // 1 MiB
const SINGLE_LINE_MAX_CHARS = 1_048_576;
const SCRIPT_MAX_BYTES = 52_428_800; // 50 MiB

export function capLongText(text: string, label: string): string {
  if (text.length <= SINGLE_LINE_MAX_CHARS) return text;
  const half = SINGLE_LINE_MAX_CHARS / 2 - 256;
  const head = text.slice(0, half);
  const tail = text.slice(-half);
  const omitted = text.length - head.length - tail.length;
  return `${head}\n… [${omitted} characters of this ${label} were not kept] …\n${tail}`;
}

/**
 * Bounded in-memory ring buffer backing `console.log`/`tail`/`buffer`/`dropped`.
 */
export class RingConsole {
  readonly lines: string[] = [];
  #lengths: number[] = [];
  #totalChars = 0;
  dropped = 0;

  push(line: string): void {
    const capped = capLongText(line, "console line");
    this.lines.push(capped);
    this.#lengths.push(capped.length);
    this.#totalChars += capped.length;
    while (
      this.lines.length > RING_MAX_LINES ||
      (this.#totalChars > RING_MAX_BYTES && this.lines.length > 1)
    ) {
      this.lines.shift();
      this.#totalChars -= this.#lengths.shift() ?? 0;
      this.dropped++;
    }
  }

  tail(count = 20): string {
    const n = count > 0 ? count : 20;
    const shown = this.lines.slice(-n);
    const hidden = this.lines.length - shown.length;
    return (hidden > 0 ? `…[+${hidden} lines]\n` : "") + shown.join("\n");
  }

  buffer(): string {
    return this.lines.join("\n");
  }
}

/**
 * Per-script stdout/stderr collector (50 MiB cap), with optional late-output forwarding.
 */
export class ScriptConsole {
  late?: (line: string) => void;
  #stdout: string[] = [];
  #stderr: string[] = [];
  #totalChars = 0;

  log(line: string): void {
    this.#append(this.#stdout, line);
  }

  warn(line: string): void {
    this.#append(this.#stderr, line);
  }

  getStdout(): string {
    return this.#stdout.join("\n");
  }

  getStderr(): string {
    return this.#stderr.join("\n");
  }

  clear(): void {
    this.#stdout.length = 0;
    this.#stderr.length = 0;
    this.#totalChars = 0;
  }

  #append(target: string[], line: string): void {
    if (this.late !== undefined) {
      this.late(target === this.#stderr ? `[stderr] ${line}` : line);
      return;
    }
    if (this.#totalChars >= SCRIPT_MAX_BYTES) return;
    this.#totalChars += line.length;
    target.push(line);
    if (this.#totalChars >= SCRIPT_MAX_BYTES) {
      target.push("[console output truncated at 50MB]");
    }
  }
}
