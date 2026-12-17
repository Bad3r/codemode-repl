import { readFileSync } from "node:fs";

function loadDeclaration(filename: string): string {
  return readFileSync(new URL(`../assets/declarations/${filename}`, import.meta.url), "utf8");
}

export const DECLARATIONS = {
  core: {
    bash: {
      sync: loadDeclaration("core.bash.sync.d.ts"),
      async: loadDeclaration("core.bash.async.d.ts"),
    },
    powershell: {
      sync: loadDeclaration("core.powershell.sync.d.ts"),
      async: loadDeclaration("core.powershell.async.d.ts"),
    },
  },
} as const;
