export interface SourcePosition {
  line: number;
  column: number;
}

export interface SourceLocation {
  start: SourcePosition;
  end: SourcePosition;
}

export interface AstNode {
  type: string;
  start: number;
  end: number;
  loc?: SourceLocation;
  [key: string]: any;
}

export interface ProgramNode extends AstNode {
  type: "Program";
  body: AstNode[];
  sourceType: "script" | "module";
}

export interface ParseOptions {
  sourceType?: "script" | "module";
  allowAwaitOutsideFunction?: boolean;
  allowReturnOutsideFunction?: boolean;
  onRegExp?: (pattern: string, flags: string) => void;
  onToken?: (token: { type: string; start: number; end: number }) => void;
}

export function parse(input: string, options?: ParseOptions): ProgramNode;
