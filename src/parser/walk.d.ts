import type { AstNode } from "./parse.js";

export type FullWalkerVisitor = (
  node: AstNode,
  ancestors: AstNode[],
  isPattern: boolean,
) => void;

export type SimpleWalkerVisitors = {
  Function?: (node: AstNode, ancestors: AstNode[]) => void;
  VariablePattern?: (node: AstNode, ancestors: AstNode[]) => void;
  [nodeType: string]:
    | ((node: AstNode, ancestors: AstNode[]) => void)
    | undefined;
};

export function full(ast: AstNode, visitor: FullWalkerVisitor): void;
export function simple(ast: AstNode, visitors: SimpleWalkerVisitors): void;
