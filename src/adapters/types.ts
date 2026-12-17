import type { EvalListEntry } from "../runtime/eval-ledger.ts";

export interface ToolCallContext {
  cwd: string;
  signal: AbortSignal;
  evalId?: number;
  toolUseId: string;
}

export interface ToolDefinition<TInput = any, TOutput = any> {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  isMcp?: boolean;
  validateInput?: (input: TInput) => { ok: true; data: TInput } | { ok: false; error: string };
  execute: (input: TInput, ctx: ToolCallContext) => Promise<TOutput> | TOutput;
}

export type BeforeToolCallDecision =
  | { allow: true; updatedInput?: unknown }
  | { allow: false; reason: string };

export type BeforeToolCallHook = (ctx: {
  toolName: string;
  input: unknown;
  evalId?: number;
  isMcp: boolean;
}) => Promise<BeforeToolCallDecision> | BeforeToolCallDecision;

export interface ShellExecRequest {
  command: string;
  cwd: string;
  timeoutMs?: number;
  signal: AbortSignal;
}

export interface ShellExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  error?: string;
  interrupted?: boolean;
  returnCodeInterpretation?: string;
  persistedOutputPath?: string;
  persistedOutputSize?: number;
  stdoutTruncated?: boolean;
  inlineChars?: number;
  withheld?: boolean;
  backgroundTaskId?: string;
  backgroundOutputPath?: string;
  timedOutAfterMs?: number;
  backgroundedByUser?: boolean;
}

export interface ShellAdapter {
  readonly kind: "bash" | "powershell";
  exec(req: ShellExecRequest): Promise<ShellExecResult>;
}

export interface FileReadRequest {
  path: string;
  cwd: string;
  offset?: number;
  limit?: number;
  probe?: boolean;
  isHelpersRead?: boolean;
  signal: AbortSignal;
}

export type FileReadResult =
  | { ok: { content: string; totalLines?: number; startLine?: number } }
  | { error: string; missing?: boolean; present?: boolean };

export interface FileWriteRequest {
  path: string;
  cwd: string;
  content: string;
  signal: AbortSignal;
}

export type FileWriteResult = { ok: { bytes: number } } | { error: string };

export interface FileEditRequest {
  path: string;
  cwd: string;
  old: string;
  next: string;
  all: boolean;
  signal: AbortSignal;
}

export type FileEditResult = { ok: { replacements: number } } | { error: string };

export interface FileAdapter {
  readFile(req: FileReadRequest): Promise<FileReadResult>;
  writeFile(req: FileWriteRequest): Promise<FileWriteResult>;
  editOnce(req: FileEditRequest): Promise<FileEditResult>;
}

export interface ToolSearchEntry {
  name: string;
  about: string;
  input: string;
  output?: string;
}

export interface ToolDescribeEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  output?: string;
}

export interface ToolDiscoveryProvider {
  searchTools(query: string, max?: number): Promise<ToolSearchEntry[]>;
  describeTool(name: string): Promise<ToolDescribeEntry | { error: string }>;
}

export interface HostAdapters {
  cwd?: string | (() => string);
  setCwd?: (dir: string) => void;
  shell?: ShellAdapter | false;
  fs?: FileAdapter | false;
  tools?: ToolDefinition[];
  beforeToolCall?: BeforeToolCallHook;
  discovery?: ToolDiscoveryProvider;
  mcpErrorsThrow?: boolean;
  maxToolCallsPerScript?: number;
  memoryLimitBytes?: number;
  evals?: {
    list: () => EvalListEntry[];
    abort: (id: number) => string;
  };
}

export interface ToolCallEvent {
  toolUseId: string;
  toolName: string;
  toolInput: unknown;
  phase: "start" | "executing" | "complete" | "error";
  result?: unknown;
  error?: string;
  nativeTimeoutMs?: number;
}

export interface EvalOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  mode?: "model" | "mod";
  evalId?: number;
  onProgress?: (event: ToolCallEvent) => void;
  onLateLog?: (line: string) => void;
}

export interface EvalResult {
  evalId?: number;
  code: string;
  result: unknown;
  stdout: string;
  stderr: string;
  error?: string;
  toolsUsed?: string[];
  durationMs: number;
  stoppedBy?: "clock" | "budget" | "memory" | "timeout" | "abort" | "call_cap";
}

export interface ReplSessionOptions extends HostAdapters {
  asyncLane?: boolean;
  consoleIsRing?: boolean;
  defaultTimeoutMs?: number;
  turnTimeoutMs?: number;
  maxOutputChars?: number;
  detachAfterMs?: number;
  toolName?: string;
  onAsyncSettle?: (result: EvalResult) => void;
  onLateLog?: (evalId: number, text: string) => void;
}
