import { createHash, randomUUID } from "node:crypto";
import type { AstNode } from "../parser/parse.js";
import { full, simple } from "../parser/walk.js";
import { isVmContextOrProxy } from "../vm/hardening.ts";
import {
  AT_MAP,
  STEP_FN,
  ReplSyntaxError,
  findReplIife,
  instrumentScript,
  parseScript,
  stripInstrumentation,
} from "./instrument.ts";

export const SCRIPT_FILENAME = "repl-tool-code.js";

const MAX_PARSE_ERRORS = 5;
const MAX_LINE_TEXT = 200;
const LINE_OFFSET_MOD = 20_000;
const LINE_OFFSET_STRIDE = 100_000;
const MAX_THROWN_FRAMES = 4;
const MAX_FRAME_EXPR_CHARS = 200;
const MAX_FRAME_FN_CHARS = 80;
const MAX_STACK_SCAN_CHARS = 4000;
const KEEP_LOCAL_HELPERS = new Set(["log", "preview", "sleep"]);
const SET_OPERATORS = ["=", "??=", "||="];
const IMPORT_KIND_LABELS: Record<string, string> = {
  "import-statement": "import",
  "dynamic-import": "import",
  "require-call": "require",
};

// --- Error classes ---

export class ReplParseError extends Error {
  constructor(code: string, err: unknown) {
    super(formatParseErrors(code, err));
    this.name = "ReplParseError";
    this.stack = undefined;
  }
}

export class ReplGlobalOverwriteError extends Error {
  readonly names: string[];
  constructor(names: string[]) {
    const quoted = names.map((n) => `\`${n}\``);
    const list =
      quoted.length === 1
        ? `${quoted[0]}, which is already a global here`
        : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}, which are already globals here`;
    super(
      `The script did not run: it would overwrite ${list} (a helper, a tool or a JavaScript built-in). A top-level declaration, or an assignment to a name the script does not declare itself, writes the global and so changes it for every later script. Use another name, or declare it inside a function, where it stays local.`,
    );
    this.name = "ReplGlobalOverwriteError";
    this.names = names;
    this.stack = undefined;
  }
}

const poisonedErrors = new WeakSet<object>();

export class VMContextPoisonedError extends Error {
  readonly key: string;
  constructor(key: string) {
    super(
      `REPL sandbox code made the global '${key}' non-configurable; the host cannot restore it`,
    );
    this.name = "VMContextPoisonedError";
    this.key = key;
    poisonedErrors.add(this);
  }
}

export function isVMContextPoisonedError(err: unknown): err is VMContextPoisonedError {
  return typeof err === "object" && err !== null && poisonedErrors.has(err);
}

export class ReplOpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplOpError";
  }
}

export const SCRIPT_OVER_MSG =
  "[Tool call not made: the script that started this code has returned and none of its calls is still running, and after that the code it left behind can make no more calls. Nobody stopped or declined this call. To run these steps, await them inside one script.]";

export class ScriptOverError extends Error {
  constructor() {
    super(SCRIPT_OVER_MSG);
    this.name = "ScriptOverError";
  }
}

export const MCP_TOOL_ERROR_NAME = "McpToolError";

export class McpToolError extends Error {
  readonly toolName: string;
  readonly error: string;
  readonly detailJson?: string;

  constructor(toolName: string, error: string) {
    super(error);
    this.name = MCP_TOOL_ERROR_NAME;
    this.toolName = toolName;
    this.error = error;
    const trimmed = error.trim();
    let detailJson: string | undefined;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object") detailJson = trimmed;
      } catch {
        // Leave detailJson undefined when error body is not JSON
      }
    }
    this.detailJson = detailJson;
  }
}

// --- Parse error formatting ---

function errorEntries(err: unknown): { message: string; position: { line?: number; column?: number; lineText?: string } }[] {
  const list = err instanceof AggregateError ? err.errors : [err];
  return list.map((item) => ({
    message:
      item instanceof Error || (typeof item === "object" && item !== null && "message" in item)
        ? String((item as { message: unknown }).message)
        : String(item),
    position:
      typeof item === "object" && item !== null && "position" in item
        ? (((item as { position?: unknown }).position as any) ?? {})
        : {},
  }));
}

function formatParseErrors(code: string, err: unknown): string {
  const entries = errorEntries(err);
  const lines = ["The script did not run: it failed to parse, so nothing in it was executed."];
  for (const { message, position } of entries.slice(0, MAX_PARSE_ERRORS)) {
    const loc =
      typeof position.line === "number" && typeof position.column === "number"
        ? `line ${position.line}:${position.column}  `
        : "";
    lines.push(`  ${loc}${message}`);
    if (typeof position.lineText === "string" && position.lineText !== "") {
      lines.push(`    ${position.lineText.slice(0, MAX_LINE_TEXT)}`);
    }
  }
  if (entries.length > MAX_PARSE_ERRORS) {
    lines.push(`  … and ${entries.length - MAX_PARSE_ERRORS} more`);
  }
  if (code.includes("`")) {
    lines.push(
      "A template literal ends at the next backtick and `${` starts an interpolation, so text that contains either (RST ``code``, a shell ${VAR}, a Python f-string) is safer in a '…' or \"…\" string, or read from a file.",
    );
  }
  if (code.includes("'''") || code.includes('"""')) {
    lines.push(
      "JavaScript has no triple-quoted strings: use a template literal, or join lines with \\n.",
    );
  }
  return lines.join("\n");
}

function positionOf(code: string, place?: { line: number; column: number }) {
  return (
    place && {
      line: place.line,
      column: place.column + 1,
      lineText: code.split("\n")[place.line - 1],
    }
  );
}

// --- Transpilation (Bun.Transpiler with AST fallback for Node) ---

type TranspilerLike = {
  scanImports: (code: string) => { kind: string }[];
  transformSync: (code: string) => string;
};

let cachedBunTranspiler: TranspilerLike | undefined;

function getBunTranspiler(): TranspilerLike | undefined {
  if (cachedBunTranspiler) return cachedBunTranspiler;
  const g = globalThis as Record<string, any>;
  if (typeof g.Bun?.Transpiler === "function") {
    cachedBunTranspiler = new g.Bun.Transpiler({
      loader: "js",
      replMode: true,
      macro: false,
    });
    return cachedBunTranspiler;
  }
  return undefined;
}

function findDisallowedImportKind(transpiler: TranspilerLike, code: string): string | undefined {
  let imports: { kind: string }[] | undefined;
  try {
    imports = transpiler.scanImports(code.replace(/^#!.*/, ""));
  } catch {
    return undefined;
  }
  for (const { kind } of imports) {
    const label = IMPORT_KIND_LABELS[kind];
    if (label) return label;
  }
  return undefined;
}

function liftTopLevelReturns(code: string, marker: string): string {
  let ast: AstNode;
  try {
    ast = parseScript(code);
  } catch (err) {
    if (err instanceof ReplSyntaxError) {
      throw Object.assign(err, { position: positionOf(code, err.place) });
    }
    throw err;
  }
  let out = "";
  let cursor = 0;
  simple(ast, {
    ReturnStatement({ start, end, argument }, ancestors) {
      if (ancestors.some((a) => "params" in a || a.type === "StaticBlock")) return;
      out += `${code.slice(cursor, start)}${marker}${start}: throw`;
      cursor = start + 6;
      if (!argument) out += end === cursor ? " void 0;" : " void 0";
    },
  });
  return out + code.slice(cursor);
}

function transformWithReturnSupport(transpiler: TranspilerLike, code: string): string {
  try {
    return transpiler.transformSync(code);
  } catch (err) {
    const list = err instanceof AggregateError ? err.errors : [err];
    const nonReturn = list.filter(
      (e) => !(e instanceof Error ? e.message : String(e)).startsWith("Top-level return cannot be used"),
    );
    if (nonReturn.length > 0) throw new AggregateError(nonReturn);

    const marker = `_${randomUUID().replaceAll("-", "")}`;
    const rewritten = liftTopLevelReturns(code, marker);
    if (findDisallowedImportKind(transpiler, rewritten)) throw err;
    let transformed: string;
    try {
      transformed = transpiler.transformSync(rewritten);
    } catch {
      throw err;
    }
    const re = new RegExp(`^( *)${marker}(\\d+):\\n *throw `, "gm");
    const count = new Set([...transformed.matchAll(re)].map((m) => m[2])).size;
    if (count !== rewritten.split(marker).length - 1) throw err;
    transformed = transformed.replace(re, "$1return ");
    if (transformed.includes(marker)) throw err;
    return transformed;
  }
}

function pickEarlierSyntaxError(a: unknown, b: unknown) {
  const normalize = (err: unknown) =>
    errorEntries(err).map(({ message, position }) =>
      position.line === 1 &&
      typeof position.column === "number" &&
      typeof position.lineText === "string"
        ? {
            message,
            position: {
              line: 1,
              column: position.column - 1,
              lineText: position.lineText.replace(/^[(;]/, ""),
            },
          }
        : { message, position },
    );
  const aList = normalize(a).filter((e) => e.position.lineText !== ")");
  const bList = normalize(b);
  const ap = aList[0]?.position ?? {};
  const bp = bList[0]?.position ?? {};
  const cmp =
    Number(ap.line ?? 0) - Number(bp.line ?? 0) ||
    Number(ap.column ?? 0) - Number(bp.column ?? 0);
  return new AggregateError(cmp > 0 ? aList : bList);
}

function transformNodeFallback(code: string): string {
  const ast = parseScript(code);
  let disallowed: string | undefined;
  full(ast, (node) => {
    if (node.type === "ImportDeclaration" || node.type === "ImportExpression") {
      disallowed ??= "import";
    } else if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "require"
    ) {
      disallowed ??= "require";
    }
  });
  if (disallowed) {
    throw new Error(
      `Module loading (${disallowed}) is not available in REPL — the vm context is sealed. Use the tool globals instead: await Read({file_path: '...'}), await Glob({pattern: '...'}), the registered shell tool, etc.`,
    );
  }
  const topVars = new Set<string>();
  const patches: { start: number; end: number; text: string }[] = [];
  const fnHoists: string[] = [];

  for (const stmt of ast.body) {
    if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations) collectBindingNames(decl.id, topVars);
      if (stmt.kind === "const" || stmt.kind === "let") {
        // Rewrite top-level `const a = 1` / `let b` into assignments (or void 0 for bare let)
        const kwLen = stmt.kind.length;
        const hasInit = stmt.declarations.some((d: AstNode) => d.init !== null);
        if (!hasInit) {
          patches.push({ start: stmt.start, end: stmt.end, text: "" });
        } else {
          const assignments = stmt.declarations
            .map((d: AstNode) =>
              d.init
                ? `${code.slice(d.id.start, d.id.end)} = ${code.slice(d.init.start, d.init.end)}`
                : `${code.slice(d.id.start, d.id.end)} = void 0`,
            )
            .join(", ");
          patches.push({ start: stmt.start, end: stmt.end, text: `${assignments};` });
        }
        void kwLen;
      }
    } else if (stmt.type === "FunctionDeclaration" && stmt.id) {
      topVars.add(stmt.id.name);
      fnHoists.push(`this.${stmt.id.name} = ${stmt.id.name};`);
    } else if (stmt.type === "ClassDeclaration" && stmt.id) {
      topVars.add(stmt.id.name);
      patches.push({
        start: stmt.start,
        end: stmt.start + 5,
        text: `${stmt.id.name} = class`,
      });
    }
  }

  const last = ast.body.at(-1);
  if (last?.type === "ExpressionStatement") {
    patches.push({
      start: last.start,
      end: last.end,
      text: `return { __proto__: null, value: (${code.slice(last.expression.start, last.expression.end)}) };`,
    });
  }

  let body = "";
  let cursor = 0;
  for (const p of patches.sort((a, b) => a.start - b.start)) {
    body += code.slice(cursor, p.start) + p.text;
    cursor = p.end;
  }
  body += code.slice(cursor);

  const varDecls = [...topVars].map((name) => `var ${name};`).join("\n");
  const hoistBlock = fnHoists.join("\n");
  return `${varDecls}\n(async () => {\n${hoistBlock}\n${body}\n})();`;
}

function clearUninitializedLets(originalCode: string, transpiledCode: string): string {
  let body: AstNode[];
  try {
    body = /\blet\b/.test(originalCode) ? parseScript(originalCode).body : [];
  } catch {
    return transpiledCode;
  }
  const collectVarNames = (stmts: AstNode[], kind: string) =>
    stmts.flatMap((s) =>
      s.type === "VariableDeclaration" && s.kind === kind
        ? s.declarations.flatMap((d: AstNode) =>
            d.id.type === "Identifier" && !d.init ? [d.id.name as string] : [],
          )
        : [],
    );

  const bareLets = collectVarNames(body, "let");
  if (bareLets.length === 0) return transpiledCode;

  const transpiledAst = parseScript(transpiledCode);
  const iifeBody = findReplIife(transpiledAst)?.body;
  if (iifeBody?.type !== "BlockStatement") return transpiledCode;

  const hoistedVars = new Set(collectVarNames(transpiledAst.body, "var"));
  const lastDirective = iifeBody.body.findLast(
    (s: AstNode) => s.type === "ExpressionStatement" && s.directive !== undefined,
  );
  const insertAt = lastDirective?.end ?? iifeBody.start + 1;
  const resets = bareLets
    .filter((name) => hoistedVars.has(name))
    .map((name) => `void(${name}=void 0);`)
    .join("");
  return transpiledCode.slice(0, insertAt) + resets + transpiledCode.slice(insertAt);
}

export function transpileRepl(code: string): string {
  const bunTranspiler = getBunTranspiler();
  if (!bunTranspiler) {
    try {
      return instrumentScript(transformNodeFallback(code));
    } catch (err) {
      if (err instanceof ReplSyntaxError) {
        throw new ReplParseError(code, {
          message: err.message,
          position: positionOf(code, err.place),
        });
      }
      throw err;
    }
  }

  const importKind = findDisallowedImportKind(bunTranspiler, code);
  if (importKind) {
    throw new Error(
      `Module loading (${importKind}) is not available in REPL — the vm context is sealed. Use the tool globals instead: await Read({file_path: '...'}), await Glob({pattern: '...'}), the registered shell tool, etc.`,
    );
  }

  let transformed: string;
  try {
    transformed = transformWithReturnSupport(bunTranspiler, code);
  } catch (err) {
    let parseErr: unknown = err;
    if (code.trimStart().startsWith("{")) {
      try {
        transformed = transformWithReturnSupport(bunTranspiler, `(${code})`);
        parseErr = undefined;
      } catch (parenErr) {
        try {
          transformed = transformWithReturnSupport(bunTranspiler, `;\n${code}`);
          parseErr = undefined;
        } catch (semiErr) {
          parseErr = pickEarlierSyntaxError(parenErr, semiErr);
        }
      }
    }
    if (parseErr !== undefined) {
      throw new ReplParseError(code, parseErr);
    }
  }

  try {
    return instrumentScript(clearUninitializedLets(code, transformed!));
  } catch (err) {
    if (!(err instanceof ReplSyntaxError)) throw err;
    let originalErr: ReplSyntaxError | undefined;
    try {
      parseScript(code);
    } catch (e) {
      if (e instanceof ReplSyntaxError && e.message === err.message) originalErr = e;
    }
    throw new ReplParseError(code, {
      message: err.message,
      position: positionOf(code, originalErr?.place),
    });
  }
}

// --- Global overwrite check & helper shadowing ---

function collectBindingNames(
  pattern: AstNode,
  outNames: Set<string>,
  outGlobalThisProps?: Set<string>,
): void {
  switch (pattern.type) {
    case "Identifier":
      outNames.add(pattern.name);
      return;
    case "MemberExpression": {
      const { object, property } = pattern;
      if (object.type !== "Identifier" || object.name !== "globalThis") return;
      if (!pattern.computed && property.type === "Identifier") {
        outGlobalThisProps?.add(property.name);
      } else if (property.type === "Literal" && typeof property.value === "string") {
        outGlobalThisProps?.add(property.value);
      }
      return;
    }
    case "ArrayPattern":
      for (const elem of pattern.elements) {
        if (elem) collectBindingNames(elem, outNames, outGlobalThisProps);
      }
      return;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        collectBindingNames(
          prop.type === "RestElement" ? prop.argument : prop.value,
          outNames,
          outGlobalThisProps,
        );
      }
      return;
    case "AssignmentPattern":
      collectBindingNames(pattern.left, outNames, outGlobalThisProps);
      return;
    case "RestElement":
      collectBindingNames(pattern.argument, outNames, outGlobalThisProps);
      return;
    default:
      return;
  }
}

function enclosingVarScope(ancestors: AstNode[]): AstNode | undefined {
  return ancestors
    .slice(0, -1)
    .findLast(
      (n) =>
        n.type === "FunctionDeclaration" ||
        n.type === "FunctionExpression" ||
        n.type === "ArrowFunctionExpression" ||
        n.type === "StaticBlock" ||
        n.type === "Program",
    );
}

function getScopeSet(map: Map<AstNode, Set<string>>, scope: AstNode): Set<string> {
  let set = map.get(scope);
  if (!set) {
    set = new Set();
    map.set(scope, set);
  }
  return set;
}

export function checkGlobalOverwrite(
  code: string,
  isGlobalName: (name: string) => boolean,
  mode: "model" | "mod" = "model",
): void {
  const ast = parseScript(code);
  const topDecls = new Set<string>();
  const topDeclNodes = new Set<AstNode>();
  const writes: { name: string; isMember: boolean; scopes: AstNode[] }[] = [];
  const localsByScope = new Map<AstNode, Set<string>>();

  const recordWrite = (target: AstNode, ancestors: AstNode[]) => {
    const bare = new Set<string>();
    const member = new Set<string>();
    collectBindingNames(target, bare, member);
    for (const name of bare) {
      if (isGlobalName(name)) writes.push({ name, isMember: false, scopes: [...ancestors] });
    }
    for (const name of member) {
      if (isGlobalName(name)) writes.push({ name, isMember: true, scopes: [...ancestors] });
    }
  };

  for (const stmt of ast.body) {
    if (stmt.type === "VariableDeclaration") {
      topDeclNodes.add(stmt);
      for (const d of stmt.declarations) collectBindingNames(d.id, topDecls);
    }
  }

  full(ast, (node, ancestors) => {
    const parent = ancestors.at(-2);
    switch (node.type) {
      case "AssignmentExpression":
        recordWrite(node.left, ancestors);
        return;
      case "UpdateExpression":
        recordWrite(node.argument, ancestors);
        return;
      case "ForInStatement":
      case "ForOfStatement":
        if (node.left.type !== "VariableDeclaration") recordWrite(node.left, ancestors);
        return;
      case "VariableDeclaration": {
        if (topDeclNodes.has(node)) return;
        const scope =
          node.kind === "var"
            ? enclosingVarScope(ancestors)
            : parent?.type === "SwitchCase"
              ? ancestors.at(-3)
              : parent;
        if (scope) {
          for (const d of node.declarations) {
            collectBindingNames(d.id, getScopeSet(localsByScope, scope));
          }
        }
        return;
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const fnLocals = getScopeSet(localsByScope, node);
        for (const param of node.params) collectBindingNames(param, fnLocals);
        if (node.id) {
          const targetScope = node.type === "FunctionDeclaration" ? parent : node;
          if (targetScope) getScopeSet(localsByScope, targetScope).add(node.id.name);
        }
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression":
        if (node.id) {
          const targetScope = node.type === "ClassDeclaration" ? parent : node;
          if (targetScope) getScopeSet(localsByScope, targetScope).add(node.id.name);
        }
        return;
      case "CatchClause":
        if (node.param) collectBindingNames(node.param, getScopeSet(localsByScope, node));
        return;
      default:
        return;
    }
  });

  const overwritten = new Set([...topDecls].filter(isGlobalName));
  for (const { name, isMember, scopes } of writes) {
    if (isMember && mode === "mod") continue;
    const lookup = isMember ? "globalThis" : name;
    if (!scopes.some((s) => localsByScope.get(s)?.has(lookup))) overwritten.add(name);
  }
  if (overwritten.size > 0) {
    throw new ReplGlobalOverwriteError([...overwritten]);
  }
}

export function shouldKeepHelperLocal(name: string, toolNames: Set<string>): boolean {
  return KEEP_LOCAL_HELPERS.has(name) && !toolNames.has(name);
}

export function localizeShadowedHelpers(
  code: string,
  shouldKeepLocal: (name: string) => boolean,
): { code: string; kept: string[] } {
  const ast = parseScript(code);
  const iifeBody = findReplIife(ast)?.body;
  const topVars = ast.body.slice(0, -1).map((stmt) => ({
    statement: stmt,
    names:
      stmt.type === "VariableDeclaration"
        ? stmt.declarations.flatMap((d: AstNode) =>
            d.id.type === "Identifier" ? [d.id.name as string] : [],
          )
        : [],
  }));
  const kept = [...new Set(topVars.flatMap(({ names }) => names.filter(shouldKeepLocal)))];
  if (kept.length === 0 || iifeBody?.type !== "BlockStatement") {
    return { code, kept: [] };
  }

  const patches = topVars.map(({ statement, names }) => {
    const remaining = names.filter((n: string) => !kept.includes(n));
    return {
      start: statement.start,
      end: statement.end,
      text: remaining.length > 0 ? `var ${remaining.join(", ")};` : "",
    };
  });

  const hoistedFns = new Set<string>();
  for (const [idx, stmt] of iifeBody.body.entries()) {
    if (stmt.type === "FunctionDeclaration" && kept.includes(stmt.id.name)) {
      const fnName = stmt.id.name as string;
      hoistedFns.add(fnName);
      const prev = iifeBody.body[idx - 1];
      if (prev && code.slice(prev.start, prev.end) === `this.${fnName} = ${fnName};`) {
        patches.push({ start: prev.start, end: prev.end, text: "" });
      }
    }
  }

  const lastDir = iifeBody.body.findLast(
    (s: AstNode) => s.type === "ExpressionStatement" && s.directive !== undefined,
  );
  const insertAt = lastDir?.end ?? iifeBody.start + 1;
  const localDecls = kept.map((n) => (hoistedFns.has(n) ? n : `${n} = this.${n}`));
  patches.push({ start: insertAt, end: insertAt, text: `var ${localDecls.join(", ")};` });

  let out = "";
  let cursor = 0;
  for (const p of patches.sort((a, b) => a.start - b.start)) {
    out += code.slice(cursor, p.start) + p.text;
    cursor = p.end;
  }
  return { code: out + code.slice(cursor), kept };
}

export function formatKeptHelpersWarning(kept: string[]): string {
  const list = kept.map((n) => `\`${n}\``).join(", ");
  return `This script's own ${list} stayed in this script, because ${
    kept.length === 1 ? "a helper has that name" : "helpers have those names"
  } here. Later scripts get the ${kept.length === 1 ? "helper" : "helpers"} again, not this script's ${
    kept.length === 1 ? "value" : "values"
  }.`;
}

// --- Unset variable tracking ---

function assignedTargetsInStatement(stmt: AstNode): string[] {
  const prop =
    stmt.type === "ReturnStatement" && stmt.argument?.type === "ObjectExpression"
      ? stmt.argument.properties.at(-1)
      : undefined;
  const expr =
    stmt.type === "ExpressionStatement"
      ? stmt.expression
      : prop?.type === "Property"
        ? prop.value
        : undefined;
  if (expr?.type !== "AssignmentExpression" || !SET_OPERATORS.includes(expr.operator)) {
    return [];
  }
  const { left } = expr;
  if (
    left.type === "MemberExpression" &&
    left.object.type === "ThisExpression" &&
    left.property.type === "Identifier"
  ) {
    return [left.property.name];
  }
  const names = new Set<string>();
  collectBindingNames(left, names);
  return [...names];
}

function unsetReadError(name: string): string {
  return `ReferenceError: ${name} has no value. An earlier script declared it but ended before setting it. Nothing in this script ran. Set ${name} first.`;
}

function instrumentReachability(code: string, trackedUnset: Set<string>, slot: number) {
  const ast = parseScript(code);
  const iifeBody = findReplIife(ast)?.body;
  const stmts: AstNode[] = (iifeBody?.type === "BlockStatement" ? iifeBody.body : []).filter(
    (s: AstNode) => s.type !== "ExpressionStatement" || s.directive === undefined,
  );
  const declared = new Set<string>();
  for (const s of ast.body) {
    if (s.type === "VariableDeclaration") {
      for (const d of s.declarations) collectBindingNames(d.id, declared);
    }
  }
  const sets = stmts.map((s) =>
    assignedTargetsInStatement(s).filter((n) => declared.has(n) || trackedUnset.has(n)),
  );
  const allAssigned = new Set(sets.flat());

  const readIds = new Set<string>();
  const writtenIds = new Set<string>();
  const typeofIds = new Set<string>();
  let hasDynamicGlobalLookup = false;

  const markDynamicOrMember = (parent?: AstNode) => {
    if (parent?.type === "MemberExpression" && !parent.computed && parent.property.type === "Identifier") {
      typeofIds.add(parent.property.name);
    } else {
      hasDynamicGlobalLookup = true;
    }
  };

  if (trackedUnset.size > 0) {
    simple(ast, {
      Identifier(node, ancestors) {
        const parent = ancestors.at(-2);
        const isLoopVar =
          (parent?.type === "ForOfStatement" || parent?.type === "ForInStatement") &&
          parent.left === node;
        const isTypeof = parent?.type === "UnaryExpression" && parent.operator === "typeof";
        (isLoopVar ? writtenIds : isTypeof ? typeofIds : readIds).add(node.name);
        if (node.name === "self" || node.name === "globalThis") markDynamicOrMember(parent);
      },
      ThisExpression(_node, ancestors) {
        if (!ancestors.some((a) => /^(Function|Class)/.test(a.type))) {
          markDynamicOrMember(ancestors.at(-2));
        }
      },
      VariablePattern(node, ancestors) {
        const parent = ancestors.at(-2);
        (parent?.type === "AssignmentExpression" && !SET_OPERATORS.includes(parent.operator)
          ? readIds
          : writtenIds
        ).add(node.name);
      },
    });
  }

  const readUnset = [...trackedUnset].filter(
    (n) => !hasDynamicGlobalLookup && readIds.has(n) && !writtenIds.has(n) && !typeofIds.has(n),
  );
  const guardCode = readUnset
    .map((n) => `if(typeof ${n}==='undefined')throw ${JSON.stringify(unsetReadError(n))};`)
    .join("");
  const shouldPatch = guardCode !== "" || sets.some((s) => s.length > 0);
  let patched = "";
  let cursor = 0;
  if (shouldPatch) {
    for (const [idx, stmt] of stmts.entries()) {
      patched += `${code.slice(cursor, stmt.start)}${idx === 0 ? guardCode : ""}${AT_MAP}[${slot}]=${idx};`;
      cursor = stmt.start;
    }
  }
  return {
    code: patched + code.slice(cursor),
    sets,
    bare: [...declared].filter((n) => !allAssigned.has(n)),
    refusals: readUnset.map(unsetReadError),
  };
}

export class PreparedScript {
  readonly slot: number;
  started = false;
  returned = false;
  #tracker: UnsetTracker;
  #info: ReturnType<typeof instrumentReachability>;
  #finalReach?: { reached: number | undefined };

  constructor(
    tracker: UnsetTracker,
    slot: number,
    info: ReturnType<typeof instrumentReachability>,
  ) {
    this.#tracker = tracker;
    this.slot = slot;
    this.#info = info;
  }

  get code(): string {
    return this.#info.code;
  }

  end(): void {
    const { names } = this.#tracker;
    const { done, notSet } = this.#computeOutcome();
    for (const n of done) names.delete(n);
    for (const n of notSet) names.add(n);
    this.#finalReach = { reached: this.#currentReach() };
    this.#tracker.release(this.slot);
  }

  namesNotSet(): string[] {
    return this.#computeOutcome().notSet;
  }

  isUnsetRead(thrown: unknown): boolean {
    return (
      typeof thrown === "string" &&
      this.#currentReach() === undefined &&
      this.#info.refusals.includes(thrown)
    );
  }

  #currentReach(): number | undefined {
    return this.#finalReach ? this.#finalReach.reached : this.#tracker.reached(this.slot);
  }

  #computeOutcome() {
    if (!this.started) return { done: new Set<string>(), notSet: [] as string[] };
    const { sets, bare } = this.#info;
    const count = (this.#currentReach() ?? 0) + (this.returned ? 1 : 0);
    const done = new Set([...(this.returned ? bare : []), ...sets.slice(0, count).flat()]);
    const notSet = [...new Set(sets.slice(count).flat())].filter((n) => !done.has(n));
    return { done, notSet };
  }
}

export class UnsetTracker {
  readonly names = new Set<string>();
  #reached = new Map<number, number | undefined>();
  #nextSlot = 0;

  track(code: string, enforceReadGuard: boolean): PreparedScript {
    const slot = this.#nextSlot++;
    this.#reached.set(slot, undefined);
    return new PreparedScript(
      this,
      slot,
      instrumentReachability(code, enforceReadGuard ? this.names : new Set(), slot),
    );
  }

  reach(slot: number, statementIndex: number): void {
    if (this.#reached.has(slot)) this.#reached.set(slot, statementIndex);
  }

  reached(slot: number): number | undefined {
    return this.#reached.get(slot);
  }

  release(slot: number): void {
    this.#reached.delete(slot);
  }
}

// --- Home tilde path tracking ---

export function isTildePath(p: string): boolean {
  return p === "~" || p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"));
}

const TILDE_BARE_RE = /^~[/.]*$/;
const LEADING_SPACE_PATH_RE = /^\s+([./\\]|[a-z]:)/i;
const STRING_PREDICATE_METHODS =
  /^(startsWith|endsWith|includes|indexOf|lastIndexOf|match|matchAll|search|test|replace|replaceAll|split|has)$/;
const WRITE_TOOLS = new Set(["Write", "Edit"]);
const PATH_TOOLS = new Set([...WRITE_TOOLS, "Read", "Glob", "Grep"]);
const PATH_KEYS = new Set(["file_path", "path"]);
const HOME_ADVICE =
  "For the home folder, start the path with a string typed in this script, such as '~/'.";

export class HomePathTracker {
  #sharedSpellings: Set<string>;
  #scriptSpellings = new Set<string>();
  #note: (line: string) => void;
  #notedMessages = new Set<string>();
  #sawBareTilde = false;

  constructor(sharedSpellings: Set<string>, note: (line: string) => void) {
    this.#sharedSpellings = sharedSpellings;
    this.#note = note;
  }

  note(code: string): void {
    if (!code.includes("~")) return;
    full(parseScript(code), (node, ancestors) => {
      const parent = ancestors.at(-2);
      const target = node.type === "Property" && !node.computed ? node.key : node;
      const lit =
        target.type === "Literal"
          ? target.value
          : target.type === "TemplateLiteral" && parent?.type !== "TaggedTemplateExpression"
            ? target.quasis[0]?.value.cooked
            : undefined;
      if (
        typeof lit !== "string" ||
        !/^~(\/|$)/.test(lit) ||
        parent?.type === "SwitchCase" ||
        ((parent?.type === "NewExpression" || parent?.type === "CallExpression") &&
          parent.callee.type === "Identifier" &&
          parent.callee.name === "RegExp") ||
        (parent?.type === "MemberExpression" &&
          parent.property.type === "Identifier" &&
          parent.property.name === "length") ||
        (parent?.type === "BinaryExpression" && parent.operator !== "+") ||
        (parent?.type === "CallExpression" &&
          parent.callee.type === "MemberExpression" &&
          parent.callee.property.type === "Identifier" &&
          STRING_PREDICATE_METHODS.test(parent.callee.property.name))
      ) {
        return;
      }
      if (lit === "~") {
        this.#sawBareTilde = true;
        return;
      }
      this.#scriptSpellings.add(lit);
      if (!TILDE_BARE_RE.test(lit)) this.#sharedSpellings.add(lit);
    });
  }

  admits(path: string, normalized = path): boolean {
    if (!isTildePath(path)) return false;
    if (this.#matchesAllowed(normalized, [...this.#scriptSpellings, ...this.#sharedSpellings])) {
      return true;
    }
    this.#warnOnce(path, `~ was read as a folder in the working directory. ${HOME_ADVICE}`);
    return false;
  }

  checkedInput(toolName: string, input: unknown): unknown {
    if (!PATH_TOOLS.has(toolName) || input === null || typeof input !== "object" || Array.isArray(input)) {
      return input;
    }
    const obj = input as Record<string, unknown>;
    const copy = { ...obj };
    for (const key of PATH_KEYS) {
      const val = copy[key];
      const isWrite = WRITE_TOOLS.has(toolName) || (key === "file_path" && copy.edits !== undefined);
      if (val !== undefined) {
        copy[key] = Array.isArray(val)
          ? val.map((item) => this.#checkPathValue(item, isWrite))
          : this.#checkPathValue(val, isWrite);
      }
    }
    return copy;
  }

  #checkPathValue(val: unknown, isWrite: boolean): unknown {
    if (typeof val !== "string") return val;
    const tilde = isTildePath(val);
    if (!tilde && !LEADING_SPACE_PATH_RE.test(val)) return val;
    if (!isWrite) return this.admits(val, val) ? val : `./${val}`;
    if (this.#sharedSpellings.has(val) || this.#matchesAllowed(val, [...this.#scriptSpellings])) {
      return val;
    }
    const reason = tilde
      ? "Nothing was written: ~ isn't expanded in this path."
      : "Nothing was written: the path starts with white space.";
    this.#warnOnce(
      val,
      tilde ? `${reason} ${HOME_ADVICE} For a folder named ~, start it with './'.` : reason,
    );
    throw new ReplOpError(reason);
  }

  #matchesAllowed(path: string, spellings: string[]): boolean {
    if (path === "~" && this.#sawBareTilde) return true;
    return spellings.some(
      (prefix) =>
        path === prefix ||
        (path.startsWith(prefix) &&
          !path
            .trimEnd()
            .slice(prefix.lastIndexOf("/") + 1)
            .split(/[\\/]/)
            .some((seg) => /^[. ]{2,}$/.test(seg))),
    );
  }

  #warnOnce(path: string, message: string): void {
    if (!this.#notedMessages.has(message)) {
      this.#notedMessages.add(message);
      const short = path.length > 200 ? `${path.slice(0, 200)}…` : path;
      this.#note(`[path ${JSON.stringify(short)}: ${message}]`);
    }
  }
}

// --- Full script preparation + stack trace line mapping ---

export interface PrepareScriptContext {
  toolNames: Set<string>;
  unset: UnsetTracker;
  homePaths: HomePathTracker;
  warn: (line: string) => void;
}

export function prepareScript(
  ctx: PrepareScriptContext,
  code: string,
  mode: "model" | "mod",
  isGlobalName: (name: string) => boolean,
): PreparedScript {
  const { code: localized, kept } = localizeShadowedHelpers(transpileRepl(code), (name) =>
    shouldKeepHelperLocal(name, ctx.toolNames),
  );
  checkGlobalOverwrite(localized, isGlobalName, mode);
  ctx.homePaths.note(localized);
  const prepared = ctx.unset.track(localized, mode === "model");
  if (kept.length > 0 && mode === "model") {
    ctx.warn(formatKeptHelpersWarning(kept));
  }
  return prepared;
}

export function lineOffsetFor(code: string): number {
  return (
    ((createHash("sha256").update(code).digest().readUInt32BE(0) % LINE_OFFSET_MOD) + 1) *
    LINE_OFFSET_STRIDE
  );
}

export function formatThrownWhere(
  stack: string,
  preparedCode: string,
  filename = SCRIPT_FILENAME,
): string {
  const firstAt = stack.indexOf("\n    at ");
  if (firstAt === -1) return "";
  const lines = preparedCode.split("\n");
  const baseLine = lineOffsetFor(preparedCode) + 1;
  const frames: string[] = [];

  for (const line of stack.slice(firstAt + 1, firstAt + 1 + MAX_STACK_SCAN_CHARS).split("\n")) {
    if (frames.length === MAX_THROWN_FRAMES) break;
    const match = /^\s*at (?:async )?(?:(\S[^()]*?) \()?([^\s():]+):(\d+):\d+\)?$/.exec(line);
    if (!match || match[2] !== filename) continue;
    const idx = Number(match[3]) - baseLine;
    if (!(idx >= 0 && idx < lines.length)) continue;
    const stmt = stripInstrumentation(lines[idx] ?? "")
      .replaceAll(new RegExp(`${STEP_FN}\\(\\)[;,]|${AT_MAP}\\[\\d+\\]=\\d+;`, "g"), "")
      .trim();
    if (stmt === "" || stmt === "})();") continue;
    const cleaned =
      lines[idx - 1]?.trim() === "__proto__: null," ? stmt.replace(/^value: /, "") : stmt;
    const fnName = match[1] ?? "<anonymous>";
    const fnShort =
      fnName.length > MAX_FRAME_FN_CHARS ? `${fnName.slice(0, MAX_FRAME_FN_CHARS)}…` : fnName;
    const exprShort =
      cleaned.length > MAX_FRAME_EXPR_CHARS
        ? `${cleaned.slice(0, MAX_FRAME_EXPR_CHARS)}…`
        : cleaned;
    const entry = `  in ${fnShort}: ${exprShort}`;
    if (entry !== frames.at(-1)) frames.push(entry);
  }

  if (frames.length === 0) return "";
  return ["Thrown at (statements quoted from the script as it ran, which is reformatted):", ...frames].join(
    "\n",
  );
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !isVmContextOrProxy(value)
  );
}
