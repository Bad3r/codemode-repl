import { readFileSync } from "node:fs";

function loadPrelude(filename: string): string {
  return readFileSync(new URL(`../assets/preludes/${filename}`, import.meta.url), "utf8");
}

export const PRELUDES = {
  bunlink: loadPrelude("bunlink.prelude.js"),
  kernel: loadPrelude("kernel.prelude.js"),
  shell: loadPrelude("shell.prelude.js"),
  file: loadPrelude("file.prelude.js"),
  running: loadPrelude("running.prelude.js"),
} as const;

export type PreludeName = keyof typeof PRELUDES;
