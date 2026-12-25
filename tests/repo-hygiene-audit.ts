import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { runtimeApp } from "./setup.ts";

interface TsNode {
  readonly kind: number;
  readonly parent?: TsNode;
  getStart(sourceFile?: TsSourceFile): number;
  getEnd(): number;
  getText(sourceFile?: TsSourceFile): string;
}

interface TsParameterNode extends TsNode {
  readonly name: TsNode;
  readonly initializer?: TsNode;
}

interface TsFunctionLikeNode extends TsNode {
  readonly name?: TsNode;
  readonly parameters?: readonly TsParameterNode[];
  readonly body?: TsNode;
}

interface TsNamedParentNode extends TsNode {
  readonly name?: TsNode;
  readonly initializer?: TsNode;
}

interface TsCallNode extends TsNode {
  readonly expression: TsNode;
  readonly arguments: readonly TsNode[];
}

interface TsBinaryNode extends TsNode {
  readonly left: TsNode;
  readonly right: TsNode;
  readonly operatorToken: { readonly kind: number };
}

interface TsPropertyAccessNode extends TsNode {
  readonly expression: TsNode;
  readonly questionDotToken?: TsNode;
  readonly name: { readonly text: string };
}

interface TsReturnNode extends TsNode {
  readonly expression?: TsNode;
}

interface TsElementAccessNode extends TsNode {
  readonly expression: TsNode;
  readonly questionDotToken?: TsNode;
  readonly argumentExpression: TsNode;
}

interface TsPropertyAssignmentNode extends TsNode {
  readonly name: TsNode;
  readonly initializer: TsNode;
}

interface TsObjectLiteralNode extends TsNode {
  readonly properties: readonly TsNode[];
}

interface TsArrayLiteralNode extends TsNode {
  readonly elements: readonly TsNode[];
}

interface TsExpressionWrapperNode extends TsNode {
  readonly expression: TsNode;
}

interface TsClassLikeNode extends TsNode {
  readonly name?: TsNode;
}

interface TsModuleDeclarationNode extends TsNode {
  readonly name: TsNode;
}

interface TsUnaryNode extends TsNode {
  readonly operator: number;
  readonly operand: TsNode;
}

interface TsDeleteNode extends TsNode {
  readonly expression: TsNode;
}

interface TsForInOrOfNode extends TsNode {
  readonly initializer: TsNode;
}

interface TsStringLikeNode extends TsNode {
  readonly text: string;
}

interface TsNamedImportsNode extends TsNode {
  readonly elements: readonly { readonly name: { readonly text: string }; readonly propertyName?: { readonly text: string } }[];
}

interface TsImportDeclarationNode extends TsNode {
  readonly moduleSpecifier: TsNode;
  readonly importClause?: {
    readonly name?: { readonly text: string };
    readonly namedBindings?: TsNode;
  };
}

interface TsSourceFile extends TsNode {
  getLineAndCharacterOfPosition(position: number): { readonly line: number; readonly character: number };
}

interface TsAuditApi {
  readonly ScriptTarget: { readonly ES2022: number };
  readonly ScriptKind: { readonly TS: number; readonly TSX: number };
  readonly SyntaxKind: Readonly<Record<string, number>>;
  createSourceFile(fileName: string, sourceText: string, languageVersion: number, setParentNodes?: boolean, scriptKind?: number): TsSourceFile;
  forEachChild(node: TsNode, cbNode: (node: TsNode) => void): void;
  isFunctionDeclaration(node: TsNode): node is TsFunctionLikeNode;
  isFunctionExpression(node: TsNode): node is TsFunctionLikeNode;
  isArrowFunction(node: TsNode): node is TsFunctionLikeNode;
  isMethodDeclaration(node: TsNode): node is TsFunctionLikeNode;
  isConstructorDeclaration(node: TsNode): node is TsFunctionLikeNode;
  isGetAccessorDeclaration(node: TsNode): node is TsFunctionLikeNode;
  isSetAccessorDeclaration(node: TsNode): node is TsFunctionLikeNode;
  isVariableDeclaration(node: TsNode): node is TsNamedParentNode;
  isObjectBindingPattern(node: TsNode): boolean;
  isArrayBindingPattern(node: TsNode): boolean;
  isPropertyAssignment(node: TsNode): node is TsPropertyAssignmentNode;
  isShorthandPropertyAssignment(node: TsNode): node is TsNamedParentNode;
  isSpreadAssignment(node: TsNode): node is TsExpressionWrapperNode;
  isSpreadElement(node: TsNode): node is TsExpressionWrapperNode;
  isParenthesizedExpression(node: TsNode): node is TsExpressionWrapperNode;
  isNonNullExpression(node: TsNode): node is TsExpressionWrapperNode;
  isAsExpression(node: TsNode): node is TsExpressionWrapperNode;
  isTypeAssertionExpression(node: TsNode): node is TsExpressionWrapperNode;
  isSatisfiesExpression(node: TsNode): node is TsExpressionWrapperNode;
  isClassDeclaration(node: TsNode): node is TsClassLikeNode;
  isClassExpression(node: TsNode): node is TsClassLikeNode;
  isModuleDeclaration(node: TsNode): node is TsModuleDeclarationNode;
  isBlock(node: TsNode): boolean;
  isDefaultClause(node: TsNode): boolean;
  isObjectLiteralExpression(node: TsNode): node is TsObjectLiteralNode;
  isArrayLiteralExpression(node: TsNode): node is TsArrayLiteralNode;
  isCallExpression(node: TsNode): node is TsCallNode;
  isPropertyAccessExpression(node: TsNode): node is TsPropertyAccessNode;
  isElementAccessExpression(node: TsNode): node is TsElementAccessNode;
  isBinaryExpression(node: TsNode): node is TsBinaryNode;
  isPrefixUnaryExpression(node: TsNode): node is TsUnaryNode;
  isPostfixUnaryExpression(node: TsNode): node is TsUnaryNode;
  isDeleteExpression(node: TsNode): node is TsDeleteNode;
  isIdentifier(node: TsNode): node is TsStringLikeNode;
  isNumericLiteral(node: TsNode): node is TsStringLikeNode;
  isStringLiteral(node: TsNode): node is TsStringLikeNode;
  isNoSubstitutionTemplateLiteral(node: TsNode): node is TsStringLikeNode;
  isTemplateHead(node: TsNode): node is TsStringLikeNode;
  isTemplateMiddle(node: TsNode): node is TsStringLikeNode;
  isTemplateTail(node: TsNode): node is TsStringLikeNode;
  isImportDeclaration(node: TsNode): node is TsImportDeclarationNode;
  isNamedImports(node: TsNode): node is TsNamedImportsNode;
  isNamespaceImport(node: TsNode): boolean;
  isComputedPropertyName(node: TsNode): boolean;
  isReturnStatement(node: TsNode): node is TsReturnNode;
  isIfStatement(node: TsNode): boolean;
  isConditionalExpression(node: TsNode): boolean;
  isForStatement(node: TsNode): boolean;
  isForInStatement(node: TsNode): node is TsForInOrOfNode;
  isForOfStatement(node: TsNode): node is TsForInOrOfNode;
  isVariableDeclarationList(node: TsNode): boolean;
  isWhileStatement(node: TsNode): boolean;
  isDoStatement(node: TsNode): boolean;
  isSwitchStatement(node: TsNode): boolean;
  isTryStatement(node: TsNode): boolean;
  isCaseClause(node: TsNode): boolean;
  isCatchClause(node: TsNode): boolean;
}

const require = createRequire(import.meta.url);
const ts = require(join(runtimeApp, "node_modules", "typescript")) as TsAuditApi;

export interface ComplexityWatermark {
  readonly lines?: number;
  readonly params?: number;
  readonly depth?: number;
  readonly branches?: number;
}

export const UNTOUCHED_MAIN_COMPLEXITY_BASELINE: Readonly<Record<string, string>> = {
  "client/controls.tsx": "860ab5ab5a6dbf09e2dd77bcd29640c9e7ed6334b5857fb80112c797c33b27d2",
  "shared/try-core/catalog-service.ts": "8b2a6c529152784d7f07bc1a34624d4daf7dee3a686fef7e213d41bbe3b11bdc",
  "shared/try-core/scorer.ts": "3e25655a3549c1ac6cfdc81b5202393e0bafb6e9ac47b3238403381234fe1e9f",
  "tests/auto-stow.test.ts": "928aa4f7d4591e57f99d8ed4080f9d94bdc1b08121381c68e32e7990d749cb8b",
};

export const LEGACY_COMPLEXITY_EXEMPTIONS: Readonly<Record<string, ComplexityWatermark>> = {
  "shared/try-core/auto-stow.ts::evaluateProjectStow": { branches: 25 },
  "shared/try-core/auto-stow.ts::runTwoPhaseStow": { branches: 24 },
};

const TLA_STATE_KEYS = new Set<string>([
  "parentState",
  "childState",
  "childDetached",
  "childWorktreeOpen",
  "pendingNotif",
  "admSlot1",
  "admSlot2",
  "claimDirty",
  "schedState",
  "stowFenceHeld",
  "fsMoveFenceHeld",
  "symlinkFailed",
  "symlinkPreserved",
  "aliasPublished",
  "committedWhileBusy",
  "committedOnError",
  "activityBudget",
]);

const ALLOWED_TRACE_NAMED_IMPORTS: Readonly<Record<string, ReadonlySet<string>>> = {
  "node:crypto": new Set(["createHash", "randomUUID"]),
  "node:fs": new Set(["writeFileSync", "appendFileSync"]),
  "node:fs/promises": new Set(["mkdtemp", "rm", "writeFile"]),
  "node:os": new Set(["tmpdir"]),
  "node:path": new Set(["join", "dirname", "resolve"]),
  "node:url": new Set(["fileURLToPath"]),
};

const RESTRICTED_GLOBAL_IDENTIFIERS = new Set([
  "Object",
  "Reflect",
  "JSON",
  "globalThis",
  "window",
  "self",
  "global",
]);

const FORBIDDEN_CODE_EXEC_IDENTIFIERS = new Set([
  "Proxy",
  "fromEntries",
  "toJSON",
  "require",
  "createRequire",
  "eval",
  "Function",
]);

function isAssignmentOperator(kind: number): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment! && kind <= ts.SyntaxKind.LastAssignment!;
}

function sha256Lf(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

function walkRepoFiles(dir: string, skipDir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === skipDir) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkRepoFiles(full, skipDir, out);
    else if (entry.isFile()) out.push(full);
  }
}

export function discoverAuditedTypeScriptFiles(repoRoot: string): string[] {
  const all: string[] = [];
  walkRepoFiles(repoRoot, ".git", all);
  const out: string[] = [];
  for (const full of all) {
    const rel = relative(repoRoot, full).replace(/\\/g, "/");
    if ((!rel.endsWith(".ts") && !rel.endsWith(".tsx")) || rel.endsWith(".d.ts")) continue;
    const baselineHash = UNTOUCHED_MAIN_COMPLEXITY_BASELINE[rel];
    if (baselineHash !== undefined && sha256Lf(readFileSync(full, "utf8")) === baselineHash) continue;
    out.push(rel);
  }
  return out.sort();
}

export function findPycacheOrPycFiles(repoRoot: string): string[] {
  const offenders: string[] = [];
  const visit = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const full = join(dir, entry.name);
      const rel = relative(repoRoot, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__") offenders.push(rel);
        visit(full);
      } else if (entry.isFile() && entry.name.endsWith(".pyc")) {
        offenders.push(rel);
      }
    }
  };
  visit(repoRoot);
  return offenders.sort();
}

function isFunctionLikeNode(node: TsNode): node is TsFunctionLikeNode {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function isControlNode(node: TsNode): boolean {
  return (
    ts.isIfStatement(node) ||
    ts.isConditionalExpression(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isSwitchStatement(node) ||
    ts.isTryStatement(node)
  );
}

function isBranchNode(node: TsNode): boolean {
  if (
    ts.isIfStatement(node) ||
    ts.isConditionalExpression(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isCaseClause(node) ||
    ts.isCatchClause(node)
  ) {
    return true;
  }
  if (!ts.isBinaryExpression(node)) return false;
  const op = node.operatorToken.kind;
  return (
    op === ts.SyntaxKind.AmpersandAmpersandToken ||
    op === ts.SyntaxKind.BarBarToken ||
    op === ts.SyntaxKind.QuestionQuestionToken
  );
}

function resolveFunctionLabel(node: TsFunctionLikeNode, sourceFile: TsSourceFile): string {
  const base: TsNode = node;
  if (node.name) return node.name.getText(sourceFile);
  if (ts.isConstructorDeclaration(base)) return "constructor";
  const parent = base.parent;
  if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.name) {
    return parent.name.getText(sourceFile);
  }
  if (parent && ts.isCallExpression(parent)) {
    const first = parent.arguments[0]?.getText(sourceFile).slice(0, 36) ?? "";
    return `${parent.expression.getText(sourceFile)}(${first})`;
  }
  const lc = sourceFile.getLineAndCharacterOfPosition(base.getStart(sourceFile));
  return `<anon@${lc.line + 1}>`;
}

export function measureFunctionComplexity(node: TsFunctionLikeNode, sourceFile: TsSourceFile) {
  const startLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
  const endLine = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line;
  let maxDepth = 0;
  let branches = 0;
  const walk = (cur: TsNode, depth: number): void => {
    if (cur !== node && isFunctionLikeNode(cur)) return;
    const nextDepth = isControlNode(cur) ? depth + 1 : depth;
    if (nextDepth > maxDepth) maxDepth = nextDepth;
    if (isBranchNode(cur)) branches += 1;
    ts.forEachChild(cur, (child) => walk(child, nextDepth));
  };
  for (const param of node.parameters ?? []) {
    walk(param.name, 0);
    if (param.initializer) walk(param.initializer, 0);
  }
  if (node.body) walk(node.body, 0);
  return {
    startLine: startLine + 1,
    lines: endLine - startLine + 1,
    params: node.parameters?.length ?? 0,
    depth: maxDepth,
    branches,
  };
}

function resolveControlContainerScopeName(node: TsNode): string | null {
  if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) return "<for>";
  if (ts.isWhileStatement(node) || ts.isDoStatement(node)) return "<loop>";
  if (ts.isIfStatement(node)) return "<if>";
  if (ts.isSwitchStatement(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) return "<switch>";
  if (ts.isTryStatement(node)) return "<try>";
  if (ts.isCatchClause(node)) return "<catch>";
  return null;
}

function resolveContainerScopeName(node: TsNode, sf: TsSourceFile): string | null {
  if (ts.isModuleDeclaration(node)) {
    return `namespace:${node.name.getText(sf)}`;
  }
  const controlScope = resolveControlContainerScopeName(node);
  if (controlScope !== null) return controlScope;
  if (ts.isBlock(node)) {
    return node.parent && isFunctionLikeNode(node.parent) ? null : "<block>";
  }
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    if (node.name) return `class:${node.name.getText(sf)}`;
    const parent = node.parent;
    if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.name) {
      return `class:${parent.name.getText(sf)}`;
    }
    return "class:<anon>";
  }
  if (ts.isObjectLiteralExpression(node)) {
    const parent = node.parent;
    if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.name) {
      return `object:${parent.name.getText(sf)}`;
    }
    return "object:<anon>";
  }
  return null;
}

export function auditSourceAstComplexity(source: string, relPath: string): string[] {
  const normRel = relPath.replace(/\\/g, "/");
  const kind = normRel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(normRel, source, ts.ScriptTarget.ES2022, true, kind);
  const violations: string[] = [];
  const consumedExemptions = new Set<string>();
  const scopeStack: string[] = [];

  const visit = (node: TsNode): void => {
    if (!isFunctionLikeNode(node)) {
      const containerLabel = resolveContainerScopeName(node, sf);
      if (containerLabel !== null) scopeStack.push(containerLabel);
      ts.forEachChild(node, visit);
      if (containerLabel !== null) scopeStack.pop();
      return;
    }
    const label = resolveFunctionLabel(node, sf);
    const scopePath = scopeStack.length > 0 ? `${scopeStack.join(" > ")} > ${label}` : label;
    const key = `${normRel}::${scopePath}`;
    const isDirectTopLevelFnDecl =
      ts.isFunctionDeclaration(node) && scopeStack.length === 0 && node.parent === sf;
    const candidateExempt = isDirectTopLevelFnDecl ? LEGACY_COMPLEXITY_EXEMPTIONS[key] : undefined;
    const m = measureFunctionComplexity(node, sf);
    let exempt: ComplexityWatermark | undefined;
    if (candidateExempt !== undefined) {
      if (consumedExemptions.has(key)) {
        violations.push(`${normRel}:${m.startLine} duplicate legacy complexity exemption '${key}'`);
      } else {
        consumedExemptions.add(key);
        exempt = candidateExempt;
      }
    }

    const maxLines = exempt?.lines ?? 110;
    const maxParams = exempt?.params ?? 4;
    const maxDepth = exempt?.depth ?? 4;
    const maxBranches = exempt?.branches ?? 22;
    if (m.lines > maxLines || m.params > maxParams || m.depth > maxDepth || m.branches > maxBranches) {
      violations.push(
        `${normRel}:${m.startLine} ${scopePath} (lines=${m.lines}/${maxLines}, params=${m.params}/${maxParams}, depth=${m.depth}/${maxDepth}, branches=${m.branches}/${maxBranches})`,
      );
    }
    scopeStack.push(label);
    ts.forEachChild(node, visit);
    scopeStack.pop();
  };
  visit(sf);
  return violations;
}

function propertyNameText(nameNode: TsNode, sf: TsSourceFile): string {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) return nameNode.text;
  return nameNode.getText(sf).replace(/^['"`]|['"`]$/g, "");
}

function isAllowedHasOwnToJson(node: TsNode): boolean {
  const parent = node.parent;
  if (!parent || !ts.isCallExpression(parent) || parent.arguments[1] !== node) return false;
  return (
    ts.isPropertyAccessExpression(parent.expression) &&
    ts.isIdentifier(parent.expression.expression) &&
    parent.expression.expression.text === "Object" &&
    parent.expression.name.text === "hasOwn"
  );
}

function isAllowedRelativeTraceModule(mod: string): boolean {
  if (mod === "./fakes.ts") return true;
  if (!mod.startsWith("../server/") && !mod.startsWith("../shared/")) return false;
  return !mod.slice(3).includes("..");
}

function auditSingleTraceImportDecl(
  node: TsImportDeclarationNode,
  fileLabel: string,
  violations: string[],
): { readonly hasScheduler: boolean; readonly hasLifecycle: boolean } {
  let hasScheduler = false;
  let hasLifecycle = false;
  if (!ts.isStringLiteral(node.moduleSpecifier)) {
    violations.push(`${fileLabel}: import module specifier must be a string literal`);
    return { hasScheduler, hasLifecycle };
  }
  const mod = node.moduleSpecifier.text;
  const builtinAllow = Object.hasOwn(ALLOWED_TRACE_NAMED_IMPORTS, mod)
    ? ALLOWED_TRACE_NAMED_IMPORTS[mod]
    : undefined;
  if (builtinAllow === undefined && !isAllowedRelativeTraceModule(mod)) {
    violations.push(`${fileLabel}: forbidden import module '${mod}'`);
    return { hasScheduler, hasLifecycle };
  }
  const clause = node.importClause;
  if (!clause || clause.name !== undefined) {
    violations.push(`${fileLabel}: default or side-effect import from '${mod}' is forbidden`);
    return { hasScheduler, hasLifecycle };
  }
  if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
    violations.push(`${fileLabel}: namespace import from '${mod}' is forbidden`);
    return { hasScheduler, hasLifecycle };
  }
  for (const el of clause.namedBindings.elements) {
    const orig = el.propertyName?.text ?? el.name.text;
    const local = el.name.text;
    if (orig === "default") {
      violations.push(`${fileLabel}: 'default' named import from '${mod}' is forbidden`);
    } else if (builtinAllow !== undefined && !builtinAllow.has(orig)) {
      violations.push(`${fileLabel}: forbidden named import '${orig}' from '${mod}'`);
    }
    if (orig === "DeferredGraduateScheduler" && local === "DeferredGraduateScheduler") hasScheduler = true;
    if (orig === "LifecycleService" && local === "LifecycleService") hasLifecycle = true;
  }
  return { hasScheduler, hasLifecycle };
}

function checkTraceImports(sf: TsSourceFile, fileLabel: string, violations: string[]): void {
  let hasScheduler = false;
  let hasLifecycle = false;
  const visit = (node: TsNode): void => {
    if (ts.isImportDeclaration(node)) {
      const found = auditSingleTraceImportDecl(node, fileLabel, violations);
      if (found.hasScheduler) hasScheduler = true;
      if (found.hasLifecycle) hasLifecycle = true;
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      violations.push(`${fileLabel}: dynamic import(...) is forbidden`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!hasScheduler) violations.push(`${fileLabel}: must import DeferredGraduateScheduler`);
  if (!hasLifecycle) violations.push(`${fileLabel}: must import LifecycleService`);
}

function isAstWrapperNode(node: TsNode): node is TsExpressionWrapperNode {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node)
  );
}

function countReturnStatements(root: TsNode): number {
  let count = 0;
  const walk = (cur: TsNode): void => {
    if (cur !== root && isFunctionLikeNode(cur)) return;
    if (ts.isReturnStatement(cur)) count += 1;
    ts.forEachChild(cur, walk);
  };
  walk(root);
  return count;
}

function findDirectBuildSnapshotFn(call: TsCallNode, sf: TsSourceFile): TsFunctionLikeNode | null {
  if (call.arguments.length !== 1 || !ts.isObjectLiteralExpression(call.arguments[0]!)) return null;
  const ret = call.parent;
  if (!ret || !ts.isReturnStatement(ret) || ret.expression !== call) return null;
  const block = ret.parent;
  if (!block || !ts.isBlock(block)) return null;
  const fn = block.parent;
  if (!fn || !ts.isFunctionDeclaration(fn) || fn.body !== block || fn.parent !== sf) return null;
  if (resolveFunctionLabel(fn, sf) !== "buildSnapshot") return null;
  if (countReturnStatements(block) !== 1) return null;
  return fn;
}

function isAllowedRestrictedGlobalIdentifier(id: TsStringLikeNode, sf: TsSourceFile): boolean {
  if (id.text !== "Object" && id.text !== "JSON") return false;
  const pa = id.parent;
  if (!pa || !ts.isPropertyAccessExpression(pa) || pa.expression !== id || pa.questionDotToken !== undefined) {
    return false;
  }
  const call = pa.parent;
  if (!call || !ts.isCallExpression(call) || call.expression !== pa) return false;
  if (call.arguments.some((arg) => ts.isSpreadElement(arg))) return false;
  const method = pa.name.text;
  const argc = call.arguments.length;
  if (id.text === "JSON") {
    return (method === "stringify" || method === "parse") && argc === 1;
  }
  if (method === "freeze") return argc === 1 && findDirectBuildSnapshotFn(call, sf) !== null;
  if (method === "hasOwn") return argc === 2;
  return (method === "isFrozen" || method === "keys") && argc === 1;
}

function isDirectOneArgCall(targetExpr: TsNode): boolean {
  const call = targetExpr.parent;
  if (!call || !ts.isCallExpression(call) || call.expression !== targetExpr) return false;
  return call.arguments.length === 1 && !ts.isSpreadElement(call.arguments[0]!);
}

function unwrapParentExpr(node: TsNode): { readonly outer: TsNode; readonly parent: TsNode | undefined } {
  let outer = node;
  while (outer.parent && isAstWrapperNode(outer.parent)) {
    outer = outer.parent;
  }
  return { outer, parent: outer.parent };
}

function isProcessWrapperOrPatternParent(cur: TsNode, parent: TsNode): boolean {
  if (isAstWrapperNode(parent) || ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)) return true;
  if (ts.isArrayLiteralExpression(parent) || ts.isObjectLiteralExpression(parent)) return true;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (ts.isPropertyAssignment(parent)) return parent.initializer === cur;
  if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) {
    return parent.expression === cur;
  }
  return false;
}

function hasNoAncestorMutation(root: TsNode): boolean {
  let cur: TsNode = root;
  while (cur.parent) {
    const parent = cur.parent;
    if (ts.isDeleteExpression(parent)) return false;
    if (
      (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
      (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      return false;
    }
    if (ts.isBinaryExpression(parent) && isAssignmentOperator(parent.operatorToken.kind) && parent.left === cur) {
      return false;
    }
    if ((ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === cur) {
      return false;
    }
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === cur &&
      parent.name !== undefined &&
      (ts.isObjectBindingPattern(parent.name) || ts.isArrayBindingPattern(parent.name))
    ) {
      return false;
    }
    if (!isProcessWrapperOrPatternParent(cur, parent)) break;
    cur = parent;
  }
  return true;
}

function isDirectCalleeOfCall(node: TsNode): boolean {
  const { outer, parent } = unwrapParentExpr(node);
  return Boolean(parent && ts.isCallExpression(parent) && parent.expression === outer);
}

function isAllowedProcessArgvRead(propAccess: TsNode): boolean {
  if (!hasNoAncestorMutation(propAccess)) return false;
  const { outer, parent } = unwrapParentExpr(propAccess);
  if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === outer) {
    if (parent.questionDotToken !== undefined) return false;
    const method = parent.name.text;
    if (method === "length") return hasNoAncestorMutation(parent) && !isDirectCalleeOfCall(parent);
    if (method !== "slice") return false;
    const { outer: sliceOuter, parent: sliceParent } = unwrapParentExpr(parent);
    if (!sliceParent || !ts.isCallExpression(sliceParent) || sliceParent.expression !== sliceOuter) return false;
    if (sliceParent.arguments.length > 2) return false;
    for (const arg of sliceParent.arguments) {
      if (ts.isSpreadElement(arg) || !ts.isNumericLiteral(unwrapAstExpr(arg))) return false;
    }
    return hasNoAncestorMutation(sliceParent);
  }
  if (parent && ts.isElementAccessExpression(parent) && parent.expression === outer) {
    if (parent.questionDotToken !== undefined) return false;
    const idx = unwrapAstExpr(parent.argumentExpression);
    if (!ts.isNumericLiteral(idx)) return false;
    return hasNoAncestorMutation(parent) && !isDirectCalleeOfCall(parent);
  }
  return false;
}

function isAllowedProcessEnvRead(propAccess: TsNode): boolean {
  if (!hasNoAncestorMutation(propAccess)) return false;
  const { outer, parent } = unwrapParentExpr(propAccess);
  if (!parent || !ts.isPropertyAccessExpression(parent) || parent.expression !== outer) return false;
  if (parent.questionDotToken !== undefined) return false;
  return hasNoAncestorMutation(parent) && !isDirectCalleeOfCall(parent);
}

function isAllowedProcessIdentifier(id: TsStringLikeNode): boolean {
  const pa = id.parent;
  if (!pa || !ts.isPropertyAccessExpression(pa) || pa.expression !== id || pa.questionDotToken !== undefined) {
    return false;
  }
  const member = pa.name.text;
  if (member === "argv") return isAllowedProcessArgvRead(pa);
  if (member === "env") return isAllowedProcessEnvRead(pa);
  if (member === "exit") return isDirectOneArgCall(pa);
  if (member !== "stdout") return false;
  const pa2 = pa.parent;
  if (!pa2 || !ts.isPropertyAccessExpression(pa2) || pa2.expression !== pa || pa2.name.text !== "write") {
    return false;
  }
  return isDirectOneArgCall(pa2);
}

function checkForbiddenCallsAndMeta(node: TsNode, sf: TsSourceFile, fileLabel: string, violations: string[]): void {
  if (ts.isComputedPropertyName(node)) {
    violations.push(`${fileLabel}: forbidden ComputedPropertyName '${node.getText(sf)}'`);
    return;
  }
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    violations.push(`${fileLabel}: forbidden accessor declaration '${resolveFunctionLabel(node, sf)}'`);
    return;
  }
  if (ts.isIdentifier(node)) {
    if (FORBIDDEN_CODE_EXEC_IDENTIFIERS.has(node.text)) {
      violations.push(`${fileLabel}: forbidden identifier '${node.text}'`);
    } else if (RESTRICTED_GLOBAL_IDENTIFIERS.has(node.text) && !isAllowedRestrictedGlobalIdentifier(node, sf)) {
      violations.push(`${fileLabel}: forbidden global reference '${node.text}'`);
    } else if (node.text === "process" && !isAllowedProcessIdentifier(node)) {
      violations.push(`${fileLabel}: forbidden process usage '${node.parent?.getText(sf) ?? "process"}'`);
    }
    return;
  }
  if (ts.isElementAccessExpression(node)) {
    const arg = unwrapAstExpr(node.argumentExpression);
    if ((ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text === "toJSON") {
      violations.push(`${fileLabel}: forbidden element access ["toJSON"]`);
    }
  }
  if (ts.isStringLiteral(node) && node.text === "toJSON" && !isAllowedHasOwnToJson(node)) {
    violations.push(`${fileLabel}: forbidden "toJSON" string literal outside Object.hasOwn(..., "toJSON")`);
  }
}

function unwrapAstExpr(node: TsNode): TsNode {
  let cur = node;
  while (isAstWrapperNode(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function collectElementAccessTargetNames(node: TsElementAccessNode, out: string[]): void {
  const arg = unwrapAstExpr(node.argumentExpression);
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
    out.push(arg.text);
    return;
  }
  for (const key of TLA_STATE_KEYS) out.push(key);
}

function extractTargetPropertyNames(target: TsNode, sf: TsSourceFile): string[] {
  const unwrapped = unwrapAstExpr(target);
  if (ts.isPropertyAccessExpression(unwrapped)) return [unwrapped.name.text];
  if (ts.isElementAccessExpression(unwrapped)) {
    const out: string[] = [];
    collectElementAccessTargetNames(unwrapped, out);
    return out;
  }
  if (ts.isIdentifier(unwrapped)) return [unwrapped.text];
  return [unwrapped.getText(sf)];
}

function collectObjectPatternNames(obj: TsObjectLiteralNode, sf: TsSourceFile, out: string[]): void {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      out.push(propertyNameText(prop.name, sf));
      collectAssignedTargetNames(prop.initializer, sf, out);
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name) {
      out.push(propertyNameText(prop.name, sf));
    } else if (ts.isSpreadAssignment(prop)) {
      collectAssignedTargetNames(prop.expression, sf, out);
    }
  }
}

function collectAssignedTargetNames(target: TsNode, sf: TsSourceFile, out: string[]): void {
  const unwrapped = unwrapAstExpr(target);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    out.push(unwrapped.name.text);
    return;
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    collectElementAccessTargetNames(unwrapped, out);
    return;
  }
  if (ts.isIdentifier(unwrapped)) {
    out.push(unwrapped.text);
    return;
  }
  if (ts.isBinaryExpression(unwrapped)) {
    collectAssignedTargetNames(unwrapped.left, sf, out);
    return;
  }
  if (ts.isSpreadAssignment(unwrapped) || ts.isSpreadElement(unwrapped)) {
    collectAssignedTargetNames(unwrapped.expression, sf, out);
    return;
  }
  if (ts.isObjectLiteralExpression(unwrapped)) {
    collectObjectPatternNames(unwrapped, sf, out);
    return;
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    for (const el of unwrapped.elements) collectAssignedTargetNames(el, sf, out);
  }
}

function reportAssignedStateKeyTargets(
  targetNode: TsNode,
  sf: TsSourceFile,
  fileLabel: string,
  violations: string[],
): void {
  const targets: string[] = [];
  collectAssignedTargetNames(targetNode, sf, targets);
  for (const prop of targets) {
    if (TLA_STATE_KEYS.has(prop)) {
      violations.push(`${fileLabel}: forbidden assignment targeting TLA+ state key '${prop}'`);
    }
  }
}

function checkForbiddenTraceLiterals(node: TsNode, fileLabel: string, violations: string[]): void {
  const isTextNode =
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node);
  if (!isTextNode) return;
  const t = node.text;
  if (t.includes(".jsonl")) violations.push(`${fileLabel}: forbidden .jsonl path literal`);
  if (t.includes("schedState") || t.includes("stowFenceHeld") || t.includes('{"state":')) {
    violations.push(`${fileLabel}: forbidden embedded trace-row literal`);
  }
}

function checkStateMutationsAndLiterals(node: TsNode, sf: TsSourceFile, fileLabel: string, violations: string[]): void {
  checkForbiddenTraceLiterals(node, fileLabel, violations);
  if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
    reportAssignedStateKeyTargets(node.left, sf, fileLabel, violations);
  }
  if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
    reportAssignedStateKeyTargets(node.initializer, sf, fileLabel, violations);
  }
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    for (const prop of extractTargetPropertyNames(node.operand, sf)) {
      if (TLA_STATE_KEYS.has(prop)) {
        violations.push(`${fileLabel}: forbidden ++/-- mutating TLA+ state key '${prop}'`);
      }
    }
  }
  if (ts.isDeleteExpression(node)) {
    for (const prop of extractTargetPropertyNames(node.expression, sf)) {
      if (TLA_STATE_KEYS.has(prop)) {
        violations.push(`${fileLabel}: forbidden delete targeting TLA+ state key '${prop}'`);
      }
    }
  }
}

function findFrozenBuildSnapshotFn(obj: TsObjectLiteralNode, sf: TsSourceFile): TsFunctionLikeNode | null {
  const parent = obj.parent;
  if (!parent || !ts.isCallExpression(parent)) return null;
  if (!isPropChain(parent.expression, ["Object", "freeze"])) return null;
  return findDirectBuildSnapshotFn(parent, sf);
}

function isPropChain(node: TsNode, parts: readonly string[]): boolean {
  let cur = node;
  for (let i = parts.length - 1; i >= 1; i -= 1) {
    if (!ts.isPropertyAccessExpression(cur) || cur.questionDotToken !== undefined) return false;
    if (cur.name.text !== parts[i]) return false;
    cur = cur.expression;
  }
  return ts.isIdentifier(cur) && cur.text === parts[0];
}

function isMethodCallWithIdentifierArg(
  node: TsNode,
  chain: readonly string[],
  argIdentifier: string,
): boolean {
  if (!ts.isCallExpression(node) || node.arguments.length !== 1) return false;
  if (!isPropChain(node.expression, chain)) return false;
  const arg0 = node.arguments[0]!;
  return ts.isIdentifier(arg0) && arg0.text === argIdentifier;
}

function isSlotAdmissionLiveExpr(node: TsNode, hName: string, slotProp: string): boolean {
  if (!ts.isBinaryExpression(node)) return false;
  if (node.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) return false;
  const left = node.left;
  if (
    !ts.isBinaryExpression(left) ||
    left.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    !isPropChain(left.left, [hName, slotProp]) ||
    left.right.kind !== ts.SyntaxKind.NullKeyword
  ) {
    return false;
  }
  const right = node.right;
  if (!ts.isCallExpression(right) || right.arguments.length !== 1) return false;
  if (!isPropChain(right.expression, [hName, "scheduler", "hasPendingAgentAdmission"])) return false;
  return isPropChain(right.arguments[0]!, [hName, slotProp]);
}

function isSymlinkPreservedLiveExpr(node: TsNode, hName: string): boolean {
  if (!ts.isBinaryExpression(node)) return false;
  if (node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return false;
  if (node.right.kind !== ts.SyntaxKind.TrueKeyword) return false;
  const left = node.left;
  if (!ts.isPropertyAccessExpression(left) || left.questionDotToken === undefined) return false;
  if (left.name.text !== "isSymlink") return false;
  return isMethodCallWithIdentifierArg(left.expression, [hName, "fs", "lstatEntrySync"], "SOURCE_PATH");
}

function verifyBuildSnapshotLiveGetters(
  seen: ReadonlyMap<string, TsNode>,
  hName: string,
  fileLabel: string,
  violations: string[],
): void {
  const checks: ReadonlyArray<readonly [string, (expr: TsNode) => boolean, string]> = [
    ["stowFenceHeld", (e) => isPropChain(e, [hName, "stowFenceOwner"]), `${hName}.stowFenceOwner`],
    ["fsMoveFenceHeld", (e) => isPropChain(e, [hName, "graduateHoldsFsMoveFence"]), `${hName}.graduateHoldsFsMoveFence`],
    ["admSlot1", (e) => isSlotAdmissionLiveExpr(e, hName, "slot1Token"), `${hName}.slot1Token !== null && ${hName}.scheduler.hasPendingAgentAdmission(${hName}.slot1Token)`],
    ["admSlot2", (e) => isSlotAdmissionLiveExpr(e, hName, "slot2Token"), `${hName}.slot2Token !== null && ${hName}.scheduler.hasPendingAgentAdmission(${hName}.slot2Token)`],
    ["schedState", (e) => isMethodCallWithIdentifierArg(e, [hName, "scheduler", "getObservedStatus"], "SOURCE_PATH"), `${hName}.scheduler.getObservedStatus(SOURCE_PATH)`],
    ["claimDirty", (e) => isMethodCallWithIdentifierArg(e, [hName, "scheduler", "isActiveClaimDirty"], "SOURCE_PATH"), `${hName}.scheduler.isActiveClaimDirty(SOURCE_PATH)`],
    ["aliasPublished", (e) => isMethodCallWithIdentifierArg(e, [hName, "scheduler", "hasPersistedAliasEntry"], "SOURCE_PATH"), `${hName}.scheduler.hasPersistedAliasEntry(SOURCE_PATH)`],
    ["symlinkPreserved", (e) => isSymlinkPreservedLiveExpr(e, hName), `${hName}.fs.lstatEntrySync(SOURCE_PATH)?.isSymlink === true`],
  ];
  for (const [key, predicate, expectedDesc] of checks) {
    const expr = seen.get(key);
    if (!expr || !predicate(expr)) {
      violations.push(`${fileLabel}: buildSnapshot.${key} must be exact live expression '${expectedDesc}'`);
    }
  }
}

function verifyBuildSnapshotMembers(
  ctx: { readonly obj: TsObjectLiteralNode; readonly fn: TsFunctionLikeNode; readonly sf: TsSourceFile },
  fileLabel: string,
  violations: string[],
): void {
  const { obj, fn, sf } = ctx;
  const seen = new Map<string, TsNode>();
  if (obj.properties.length !== TLA_STATE_KEYS.size) {
    violations.push(`${fileLabel}: buildSnapshot must have exactly ${TLA_STATE_KEYS.size} properties (got ${obj.properties.length})`);
  }
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
      violations.push(`${fileLabel}: buildSnapshot object must contain only plain non-computed PropertyAssignment members`);
      continue;
    }
    const key = propertyNameText(prop.name, sf);
    if (seen.has(key)) {
      violations.push(`${fileLabel}: duplicate key '${key}' in buildSnapshot`);
    }
    if (!TLA_STATE_KEYS.has(key)) {
      violations.push(`${fileLabel}: unexpected key '${key}' in buildSnapshot`);
    }
    seen.set(key, prop.initializer);
  }
  for (const reqKey of TLA_STATE_KEYS) {
    if (!seen.has(reqKey)) violations.push(`${fileLabel}: buildSnapshot missing TLA+ key '${reqKey}'`);
  }
  const param0 = fn.parameters?.[0]?.name;
  if (fn.parameters?.length !== 1 || !param0 || !ts.isIdentifier(param0)) {
    violations.push(`${fileLabel}: buildSnapshot must take exactly 1 identifier parameter`);
    return;
  }
  verifyBuildSnapshotLiveGetters(seen, param0.text, fileLabel, violations);
}

export function auditTraceProducerAst(source: string, fileLabel: string): string[] {
  const sf = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const violations: string[] = [];
  checkTraceImports(sf, fileLabel, violations);
  let snapshotLiteralCount = 0;

  const visit = (node: TsNode): void => {
    checkForbiddenCallsAndMeta(node, sf, fileLabel, violations);
    checkStateMutationsAndLiterals(node, sf, fileLabel, violations);
    if (ts.isObjectLiteralExpression(node)) {
      const snapFn = findFrozenBuildSnapshotFn(node, sf);
      const isBuildSnap = snapFn !== null;
      if (snapFn !== null) {
        snapshotLiteralCount += 1;
        verifyBuildSnapshotMembers({ obj: node, fn: snapFn, sf }, fileLabel, violations);
      }
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) {
          violations.push(`${fileLabel}: forbidden SpreadAssignment in object literal`);
          continue;
        }
        if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
          const name = prop.name ? propertyNameText(prop.name, sf) : "";
          if (name === "toJSON") violations.push(`${fileLabel}: forbidden object member 'toJSON'`);
          if (!isBuildSnap && TLA_STATE_KEYS.has(name)) {
            violations.push(`${fileLabel}: TLA+ key '${name}' forbidden in object literal outside buildSnapshot`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (snapshotLiteralCount !== 1) {
    violations.push(`${fileLabel}: expected exactly 1 Object.freeze({...}) buildSnapshot literal, found ${snapshotLiteralCount}`);
  }
  return violations;
}
