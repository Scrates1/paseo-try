import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runtimeApp } from "./setup.ts";
import {
  auditSourceAstComplexity,
  auditTraceProducerAst,
  discoverAuditedTypeScriptFiles,
  findPycacheOrPycFiles,
} from "./repo-hygiene-audit.ts";

const REPO_ROOT = join(fileURLToPath(import.meta.url), "..", "..");

const REQUIRED_GOVERNANCE_FILES = [
  "LICENSE",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "code-health.json",
  ".editorconfig",
  ".gitattributes",
  ".github/CODEOWNERS",
  ".github/dependabot.yml",
  ".github/workflows/ci.yml",
] as const;

const EXPECTED_REQUIRED_CHECKS = [
  "Hygiene, Code Health & Typecheck (Ubuntu)",
  "Hygiene, Code Health & Typecheck (Windows)",
  "Runtime & Paseo Compiler Suite (Ubuntu)",
] as const;

const SHA_PIN_RE = /^[^@\s]+@[0-9a-f]{40}$/;

function runPythonJson(args: readonly string[]): { status: number; stdout: string; stderr: string } {
  for (const bin of ["python3", "python"]) {
    try {
      const stdout = execFileSync(bin, ["-B", ...args], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { status: 0, stdout, stderr: "" };
    } catch (error: unknown) {
      const err = error as { code?: string; status?: number; stdout?: string; stderr?: string };
      if (err.code === "ENOENT") continue;
      return { status: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
    }
  }
  throw new Error("Neither python3 nor python is available in PATH");
}

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) out.push(full);
  }
  return out;
}

function listProductionTsFiles(): string[] {
  const candidates = [
    join(REPO_ROOT, "index.client.tsx"),
    join(REPO_ROOT, "index.server.ts"),
    ...walkTsFiles(join(REPO_ROOT, "client")),
    ...walkTsFiles(join(REPO_ROOT, "server")),
    ...walkTsFiles(join(REPO_ROOT, "shared")),
  ];
  return candidates.filter((file) => existsSync(file)).sort();
}

function stripYamlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) return line.slice(0, i);
  }
  return line;
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed[0] === trimmed[trimmed.length - 1] && (trimmed[0] === '"' || trimmed[0] === "'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

interface YamlLine {
  lineNo: number;
  indent: number;
  trimmed: string;
}

function parseYamlLines(source: string): YamlLine[] {
  const out: YamlLine[] = [];
  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < rawLines.length; i += 1) {
    const cleaned = stripYamlComment(rawLines[i]!.replace(/\t/g, "  "));
    const trimmed = cleaned.trim();
    if (!trimmed) continue;
    out.push({ lineNo: i + 1, indent: cleaned.length - cleaned.trimStart().length, trimmed });
  }
  return out;
}

function extractTopSection(lines: readonly YamlLine[], key: string): { header: YamlLine; body: YamlLine[] } | null {
  const headerRe = new RegExp(`^${key}\\s*:(?:\\s*(.*))?$`);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.indent !== 0 || !headerRe.test(line.trimmed)) continue;
    const body: YamlLine[] = [];
    for (let j = i + 1; j < lines.length && lines[j]!.indent > 0; j += 1) {
      body.push(lines[j]!);
    }
    return { header: line, body };
  }
  return null;
}

function auditTopPermissions(lines: readonly YamlLine[], label: string): string[] {
  const section = extractTopSection(lines, "permissions");
  if (!section) return [`${label}: missing top-level 'permissions'`];
  const inlineVal = section.header.trimmed.replace(/^permissions\s*:/, "").trim();
  if (inlineVal) {
    if (inlineVal === "{}") return [];
    const flowMatch = /^\{\s*contents\s*:\s*(read|none)\s*\}$/i.exec(inlineVal);
    return flowMatch ? [] : [`${label}:${section.header.lineNo}: top-level permissions must be least-privilege`];
  }
  const violations: string[] = [];
  let hasContentsRead = false;
  for (const item of section.body) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(item.trimmed);
    if (!kv) {
      violations.push(`${label}:${item.lineNo}: invalid permissions entry '${item.trimmed}'`);
      continue;
    }
    const level = unquoteYaml(kv[2]!).toLowerCase();
    if (level !== "read" && level !== "none") {
      violations.push(`${label}:${item.lineNo}: forbidden top-level permission '${kv[1]}: ${level}'`);
    } else if (kv[1] === "contents" && level === "read") {
      hasContentsRead = true;
    }
  }
  if (!hasContentsRead) violations.push(`${label}:${section.header.lineNo}: missing 'contents: read' in permissions`);
  return violations;
}

function parseInlineEventSubkeys(inline: string, subkeys: Set<string>): boolean {
  if (!inline.startsWith("{")) return false;
  let branchesMain = false;
  for (const pair of inline.slice(1, -1).split(",")) {
    const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(pair);
    if (!kv) continue;
    subkeys.add(kv[1]!);
    if (kv[1] === "branches" && /\bmain\b/.test(kv[2]!)) branchesMain = true;
  }
  return branchesMain;
}

function parseEventSubkeys(body: readonly YamlLine[], eventName: string): { present: boolean; inline: string; subkeys: Set<string>; branchesMain: boolean } {
  const subkeys = new Set<string>();
  let eventIndent = -1;
  let inline = "";
  let present = false;
  let branchesMain = false;
  let inBranches = false;
  let branchesIndent = -1;

  for (const line of body) {
    if (present && line.indent <= eventIndent) break;
    if (!present) {
      const m = new RegExp(`^${eventName}\\s*:(?:\\s*(.*))?$`).exec(line.trimmed);
      if (!m) continue;
      present = true;
      eventIndent = line.indent;
      inline = (m[1] ?? "").trim();
      branchesMain = parseInlineEventSubkeys(inline, subkeys);
      continue;
    }
    if (inBranches && line.indent <= branchesIndent) inBranches = false;
    if (inBranches && /^-\s*["']?main["']?\s*$/.test(line.trimmed)) branchesMain = true;
    const kv = /^([A-Za-z0-9_-]+)\s*:(?:\s*(.*))?$/.exec(line.trimmed);
    if (!kv || (inBranches && line.indent > branchesIndent)) continue;
    subkeys.add(kv[1]!);
    if (kv[1] === "branches") {
      inBranches = true;
      branchesIndent = line.indent;
      if (/\bmain\b/.test(kv[2] ?? "")) branchesMain = true;
    }
  }
  return { present, inline, subkeys, branchesMain };
}

function auditWorkflowTriggers(lines: readonly YamlLine[], label: string, requireCiMainTriggers: boolean): string[] {
  const section = extractTopSection(lines, "on");
  if (!section) return [`${label}: missing top-level 'on:' trigger`];
  const violations: string[] = [];
  const pr = parseEventSubkeys(section.body, "pull_request");
  for (const bad of ["paths", "paths-ignore", "branches-ignore", "types"]) {
    if (pr.subkeys.has(bad)) {
      violations.push(`${label}: pull_request trigger must not declare '${bad}' (risks PR check deadlock)`);
    }
  }
  if (requireCiMainTriggers) {
    const push = parseEventSubkeys(section.body, "push");
    if (!push.present || !push.branchesMain) violations.push(`${label}: missing push trigger targeting 'main'`);
    if (!pr.present || !pr.branchesMain) violations.push(`${label}: missing pull_request trigger targeting 'main'`);
  }
  return violations;
}

interface JobBlock {
  id: string;
  body: YamlLine[];
}

function findJobBlocks(lines: readonly YamlLine[]): JobBlock[] {
  const section = extractTopSection(lines, "jobs");
  if (!section || section.body.length === 0) return [];
  const jobIndent = section.body[0]!.indent;
  const blocks: JobBlock[] = [];
  let current: JobBlock | null = null;
  for (const line of section.body) {
    if (line.indent === jobIndent) {
      if (current) blocks.push(current);
      const match = /^([A-Za-z0-9_.-]+)\s*:\s*$/.exec(line.trimmed);
      current = match?.[1] ? { id: match[1], body: [] } : null;
      continue;
    }
    if (current) current.body.push(line);
  }
  if (current) blocks.push(current);
  return blocks;
}

function splitStepBlocks(stepsLines: readonly YamlLine[]): YamlLine[][] {
  if (stepsLines.length === 0) return [];
  const listIndent = stepsLines[0]!.indent;
  const steps: YamlLine[][] = [];
  let current: YamlLine[] = [];
  for (const line of stepsLines) {
    if (line.indent === listIndent && (line.trimmed === "-" || line.trimmed.startsWith("- "))) {
      if (current.length > 0) steps.push(current);
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    }
  }
  if (current.length > 0) steps.push(current);
  return steps;
}

function stepHasWithPersistCredentialsFalse(step: readonly YamlLine[]): boolean {
  let inWith = false;
  let withIndent = -1;
  for (const line of step) {
    const isListHead = line.trimmed.startsWith("- ");
    const keyIndent = isListHead ? line.indent + 2 : line.indent;
    const text = isListHead ? line.trimmed.slice(2).trim() : line.trimmed;

    if (inWith && keyIndent <= withIndent) inWith = false;
    if (inWith) {
      if (/^persist-credentials\s*:\s*false\b/i.test(text)) return true;
      continue;
    }
    const withMatch = /^with\s*:(?:\s*(.*))?$/.exec(text);
    if (!withMatch) continue;
    const inlineVal = (withMatch[1] ?? "").trim();
    if (inlineVal.startsWith("{") && /\bpersist-credentials\s*:\s*false\b/i.test(inlineVal)) return true;
    if (!inlineVal) {
      inWith = true;
      withIndent = keyIndent;
    }
  }
  return false;
}

function auditJobSteps(job: JobBlock, label: string): string[] {
  const violations: string[] = [];
  const propIndent = job.body[0]?.indent ?? -1;
  const stepsIdx = job.body.findIndex((l) => l.indent === propIndent && /^steps\s*:\s*$/.test(l.trimmed));
  if (stepsIdx < 0) return violations;

  const stepsLines: YamlLine[] = [];
  for (let i = stepsIdx + 1; i < job.body.length && job.body[i]!.indent > propIndent; i += 1) {
    stepsLines.push(job.body[i]!);
  }
  for (const step of splitStepBlocks(stepsLines)) {
    const usesLine = step.find((l) => /^(?:-\s+)?uses\s*:/.test(l.trimmed));
    if (!usesLine) continue;
    const ref = unquoteYaml(usesLine.trimmed.replace(/^(?:-\s+)?uses\s*:/, ""));
    if (ref.startsWith("./") || ref.startsWith("docker://")) continue;
    if (!SHA_PIN_RE.test(ref)) violations.push(`${label}:${usesLine.lineNo}: unpinned uses '${ref}'`);
    if (ref.toLowerCase().startsWith("actions/checkout") && !stepHasWithPersistCredentialsFalse(step)) {
      violations.push(`${label}:${usesLine.lineNo}: actions/checkout missing 'with.persist-credentials: false'`);
    }
  }
  return violations;
}

function auditWorkflowSource(source: string, label: string, requireCiMainTriggers = false): string[] {
  const lines = parseYamlLines(source);
  const violations = [
    ...auditTopPermissions(lines, label),
    ...auditWorkflowTriggers(lines, label, requireCiMainTriggers),
  ];
  const jobs = findJobBlocks(lines);
  if (jobs.length === 0) violations.push(`${label}: no jobs found`);
  for (const job of jobs) {
    const propIndent = job.body[0]?.indent ?? -1;
    const hasJobTimeout = job.body.some(
      (l) => l.indent === propIndent && /^timeout-minutes\s*:\s*[1-9]\d*\b/.test(l.trimmed),
    );
    if (!hasJobTimeout) violations.push(`${label}: job '${job.id}' missing job-level 'timeout-minutes'`);
    violations.push(...auditJobSteps(job, label));
  }
  return violations;
}

interface TsNode {
  readonly kind: number;
  readonly parent?: TsNode;
  getStart(sourceFile?: TsSourceFile): number;
  getEnd(): number;
  getText(sourceFile?: TsSourceFile): string;
}

interface TsFunctionLikeNode extends TsNode {
  readonly name?: TsNode;
  readonly parameters?: readonly TsNode[];
  readonly body?: TsNode;
}

interface TsConstructorNode extends TsFunctionLikeNode {
  readonly _ctorBrand?: never;
}

interface TsNamedBindingNode extends TsNode {
  readonly name?: TsNode;
}

interface TsCallNode extends TsNode {
  readonly expression: TsNode;
  readonly arguments: readonly TsNode[];
}

interface TsBinaryNode extends TsNode {
  readonly operatorToken: { readonly kind: number };
}

interface TsIdentifier extends TsNode {
  readonly text: string;
}

interface TsImportSpecifier extends TsNode {
  readonly name: TsIdentifier;
}

interface TsNamedImports extends TsNode {
  readonly elements: readonly TsImportSpecifier[];
}

interface TsNamespaceImport extends TsNode {
  readonly name: TsIdentifier;
}

interface TsImportClause extends TsNode {
  readonly name?: TsIdentifier;
  readonly namedBindings?: TsNamespaceImport | TsNamedImports;
}

interface TsImportDeclaration extends TsNode {
  readonly importClause?: TsImportClause;
}

interface TsSourceFile extends TsNode {
  readonly statements: readonly TsNode[];
  getLineAndCharacterOfPosition(position: number): { readonly line: number; readonly character: number };
}

interface TsDiagnostic {
  readonly code: number;
  readonly start?: number;
  readonly length?: number;
}

interface TsCompilerHost {
  getSourceFile(fileName: string): TsSourceFile | undefined;
  writeFile(): void;
  getCurrentDirectory(): string;
  getDirectories(): string[];
  fileExists(fileName: string): boolean;
  readFile(fileName: string): string | undefined;
  getCanonicalFileName(fileName: string): string;
  useCaseSensitiveFileNames(): boolean;
  getNewLine(): string;
  getDefaultLibFileName(): string;
}

interface TsCompilerOptions {
  readonly noUnusedLocals: boolean;
  readonly noLib: boolean;
  readonly noResolve: boolean;
  readonly skipLibCheck: boolean;
  readonly jsx: number;
  readonly target: number;
  readonly module: number;
}

interface TsProgram {
  getSemanticDiagnostics(sourceFile?: TsSourceFile): readonly TsDiagnostic[];
}

interface TsApi {
  readonly ScriptTarget: { readonly ES2022: number };
  readonly ModuleKind: { readonly ESNext: number };
  readonly JsxEmit: { readonly ReactJSX: number };
  readonly ScriptKind: { readonly TS: number; readonly TSX: number };
  readonly SyntaxKind: {
    readonly AmpersandAmpersandToken: number;
    readonly BarBarToken: number;
    readonly QuestionQuestionToken: number;
  };
  createSourceFile(
    fileName: string,
    sourceText: string,
    languageVersion: number,
    setParentNodes?: boolean,
    scriptKind?: number,
  ): TsSourceFile;
  createProgram(rootNames: readonly string[], options: TsCompilerOptions, host: TsCompilerHost): TsProgram;
  forEachChild(node: TsNode, cbNode: (node: TsNode) => void): void;
  isImportDeclaration(node: TsNode): node is TsImportDeclaration;
  isNamespaceImport(node: TsNode): node is TsNamespaceImport;
  isNamedImports(node: TsNode): node is TsNamedImports;
  isFunctionDeclaration(node: TsNode): node is TsFunctionLikeNode;
  isFunctionExpression(node: TsNode): node is TsFunctionLikeNode;
  isArrowFunction(node: TsNode): node is TsFunctionLikeNode;
  isMethodDeclaration(node: TsNode): node is TsFunctionLikeNode;
  isConstructorDeclaration(node: TsNode): node is TsConstructorNode;
  isGetAccessorDeclaration(node: TsNode): node is TsFunctionLikeNode;
  isSetAccessorDeclaration(node: TsNode): node is TsFunctionLikeNode;
  isVariableDeclaration(node: TsNode): node is TsNamedBindingNode;
  isPropertyAssignment(node: TsNode): node is TsNamedBindingNode;
  isCallExpression(node: TsNode): node is TsCallNode;
  isIfStatement(node: TsNode): boolean;
  isConditionalExpression(node: TsNode): boolean;
  isForStatement(node: TsNode): boolean;
  isForInStatement(node: TsNode): boolean;
  isForOfStatement(node: TsNode): boolean;
  isWhileStatement(node: TsNode): boolean;
  isDoStatement(node: TsNode): boolean;
  isSwitchStatement(node: TsNode): boolean;
  isTryStatement(node: TsNode): boolean;
  isCaseClause(node: TsNode): boolean;
  isCatchClause(node: TsNode): boolean;
  isBinaryExpression(node: TsNode): node is TsBinaryNode;
}

const runtimeRequire = createRequire(join(runtimeApp, "package.json"));
const ts = runtimeRequire("typescript") as TsApi;

const UNUSED_DIAGNOSTIC_CODES = new Set([6133, 6192, 6196]);

interface ImportBinding {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

function collectImportBindings(sourceFile: TsSourceFile): ImportBinding[] {
  const bindings: ImportBinding[] = [];
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    const clause = stmt.importClause;
    if (clause.name) {
      bindings.push({ name: clause.name.text, start: clause.name.getStart(sourceFile), end: clause.name.getEnd() });
    }
    const named = clause.namedBindings;
    if (!named) continue;
    if (ts.isNamespaceImport(named)) {
      bindings.push({ name: named.name.text, start: named.name.getStart(sourceFile), end: named.name.getEnd() });
    } else if (ts.isNamedImports(named)) {
      for (const spec of named.elements) {
        bindings.push({ name: spec.name.text, start: spec.name.getStart(sourceFile), end: spec.name.getEnd() });
      }
    }
  }
  return bindings;
}

function findUnusedImports(source: string, fileLabel: string): string[] {
  const normalizedLabel = fileLabel.replace(/\\/g, "/");
  const virtualFile = normalizedLabel.startsWith("/") ? normalizedLabel : `/${normalizedLabel}`;
  const scriptKind = virtualFile.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(virtualFile, source, ts.ScriptTarget.ES2022, true, scriptKind);
  const bindings = collectImportBindings(sourceFile);
  if (bindings.length === 0) return [];

  const host: TsCompilerHost = {
    getSourceFile: (fileName) => (fileName === virtualFile ? sourceFile : undefined),
    writeFile: () => undefined,
    getCurrentDirectory: () => "/",
    getDirectories: () => [],
    fileExists: (fileName) => fileName === virtualFile,
    readFile: (fileName) => (fileName === virtualFile ? source : undefined),
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    getDefaultLibFileName: () => "/lib.d.ts",
  };
  const program = ts.createProgram(
    [virtualFile],
    {
      noUnusedLocals: true,
      noLib: true,
      noResolve: true,
      skipLibCheck: true,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    host,
  );
  const unusedSpans = program
    .getSemanticDiagnostics(sourceFile)
    .filter(
      (diag): diag is TsDiagnostic & { readonly start: number; readonly length: number } =>
        UNUSED_DIAGNOSTIC_CODES.has(diag.code) && diag.start !== undefined && diag.length !== undefined,
    )
    .map((diag) => ({ start: diag.start, end: diag.start + diag.length }));

  return bindings
    .filter((binding) => unusedSpans.some((span) => span.start <= binding.start && binding.end <= span.end))
    .map((binding) => `${fileLabel}: unused import '${binding.name}'`);
}

function buildValidTraceFixture(): string {
  return [
    'import { DeferredGraduateScheduler } from "../server/deferred-graduate-scheduler.ts";',
    'import { LifecycleService } from "../shared/try-core/index.ts";',
    "const SOURCE_PATH = '/a';",
    "void DeferredGraduateScheduler; void LifecycleService;",
    "function buildSnapshot(h: any) {",
    "  return Object.freeze({",
    "    parentState: 'idle', childState: 'none', childDetached: false, childWorktreeOpen: false,",
    "    pendingNotif: false,",
    "    admSlot1: h.slot1Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot1Token),",
    "    admSlot2: h.slot2Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot2Token),",
    "    claimDirty: h.scheduler.isActiveClaimDirty(SOURCE_PATH),",
    "    schedState: h.scheduler.getObservedStatus(SOURCE_PATH),",
    "    stowFenceHeld: h.stowFenceOwner, fsMoveFenceHeld: h.graduateHoldsFsMoveFence,",
    "    symlinkFailed: false, symlinkPreserved: h.fs.lstatEntrySync(SOURCE_PATH)?.isSymlink === true,",
    "    aliasPublished: h.scheduler.hasPersistedAliasEntry(SOURCE_PATH),",
    "    committedWhileBusy: false, committedOnError: false, activityBudget: 2,",
    "  });",
    "}",
  ].join("\n");
}

async function makeTempSpecGuardRepo(options: {
  readonly omitStateKey?: "stowFenceHeld" | "fsMoveFenceHeld";
  readonly mutateManifest?: (manifest: Record<string, unknown>) => void;
}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-try-sg-repo-"));
  await mkdir(join(dir, "specs"), { recursive: true });
  await mkdir(join(dir, "tests"), { recursive: true });
  for (const specFile of [
    "DeferredGraduate.tla",
    "DeferredGraduate.cfg",
    "DeferredGraduateBrokenSkipFence.cfg",
    "RemoteTryProtocol.tla",
    "RemoteTryProtocolTrace.cfg",
  ]) {
    await writeFile(join(dir, "specs", specFile), readFileSync(join(REPO_ROOT, "specs", specFile), "utf8"), "utf8");
  }
  await writeFile(join(dir, "tests", "remote-spec-trace.test.ts"), "// placeholder\n", "utf8");
  const fullManifest = JSON.parse(readFileSync(join(REPO_ROOT, "specs", "spec-guard.json"), "utf8")) as {
    specs: Array<Record<string, unknown>>;
    brokenMutations: Array<Record<string, unknown>>;
    traces: Array<Record<string, unknown>>;
  };
  const compactManifest: Record<string, unknown> = {
    specs: [
      {
        label: "deferred-graduate-fast",
        spec: "specs/DeferredGraduate.tla",
        config: "specs/DeferredGraduate.cfg",
        mode: "safety",
        minDistinctStates: 1,
      },
    ],
    brokenMutations: fullManifest.brokenMutations.filter((m) => m.label === "skip-two-phase-fence"),
    traces: fullManifest.traces.filter((t) => t.spec === "specs/DeferredGraduate.tla"),
  };
  options.mutateManifest?.(compactManifest);
  await writeFile(join(dir, "specs", "spec-guard.json"), JSON.stringify(compactManifest, null, 2), "utf8");

  const omitLine = options.omitStateKey ? `delete row.${options.omitStateKey};` : "";
  const producerCode = [
    'import { writeFileSync } from "node:fs";',
    "const row: Record<string, unknown> = {",
    '  parentState: "running", childState: "none", childDetached: false, childWorktreeOpen: false,',
    '  pendingNotif: false, admSlot1: false, admSlot2: false, claimDirty: false, schedState: "none",',
    '  stowFenceHeld: "none", fsMoveFenceHeld: false, symlinkFailed: false, symlinkPreserved: false,',
    "  aliasPublished: false, committedWhileBusy: false, committedOnError: false, activityBudget: 2,",
    "};",
    omitLine,
    "const line0 = JSON.stringify({ state: row });",
    'const line1 = JSON.stringify({ action: "ScheduleIntent", state: { ...row, schedState: "armed" } });',
    'writeFileSync(process.env.SPEC_GUARD_TRACE_PATH!, `${line0}\\n${line1}\\n`, "utf8");',
  ].join("\n");
  await writeFile(join(dir, "tests", "deferred-graduate-trace.ts"), producerCode, "utf8");
  return dir;
}

describe("repository hygiene & CI workflow supply-chain invariants", () => {
  it("contains all required governance and packaging files (non-empty)", () => {
    for (const rel of REQUIRED_GOVERNANCE_FILES) {
      const full = join(REPO_ROOT, rel);
      assert.equal(existsSync(full), true, `missing governance file: ${rel}`);
      assert.ok(readFileSync(full, "utf8").trim().length > 0, `empty governance file: ${rel}`);
    }
  });

  it("audits live workflow files and sync_branch_rules required checks", () => {
    const wfDir = join(REPO_ROOT, ".github", "workflows");
    const files = readdirSync(wfDir, { withFileTypes: true })
      .filter((e) => e.isFile() && (e.name.endsWith(".yml") || e.name.endsWith(".yaml")))
      .map((e) => join(wfDir, e.name))
      .sort();
    assert.ok(files.length > 0, "expected at least one workflow file");

    const violations = files.flatMap((file) => {
      const rel = relative(REPO_ROOT, file);
      return auditWorkflowSource(readFileSync(file, "utf8"), rel, rel.endsWith("ci.yml"));
    });
    assert.deepEqual(violations, []);

    const inspect = runPythonJson(["scripts/sync_branch_rules.py", "inspect", "--repo", REPO_ROOT, "--json"]);
    assert.equal(inspect.status, 0);
    const report = JSON.parse(inspect.stdout) as {
      ok: boolean;
      findings: unknown[];
      candidateRequiredChecks: Array<{ name: string }>;
    };
    assert.equal(report.ok, true);
    assert.deepEqual(report.findings, []);
    assert.deepEqual(
      report.candidateRequiredChecks.map((c) => c.name),
      [...EXPECTED_REQUIRED_CHECKS],
    );
  });

  it("rejects workflow path filters, env-level persist-credentials, write permissions, and step-only timeouts", () => {
    const validSha = "11bd71901bbe5b1630ceea73d27597364c9af683";
    const mk = (extraPr: string[], perms: string[], jobExtra: string[], stepExtra: string[]) =>
      [
        "name: CI", "on:", "  push:", "    branches: [main]", "  pull_request:", "    branches: [main]",
        ...extraPr, "permissions:", ...perms, "jobs:", "  j:", "    runs-on: ubuntu-latest",
        ...jobExtra, "    steps:", `      - uses: actions/checkout@${validSha}`, ...stepExtra,
      ].join("\n");

    const badPath = mk(['    paths: ["docs/**"]'], ["  contents: read"], ["    timeout-minutes: 10"], ["        with:", "          persist-credentials: false"]);
    assert.ok(auditWorkflowSource(badPath, "ci.yml", true).some((m) => m.includes("paths")));

    const badEnv = mk([], ["  contents: read"], ["    timeout-minutes: 10"], ["        env:", "          persist-credentials: false"]);
    assert.ok(auditWorkflowSource(badEnv, "ci.yml", true).some((m) => m.includes("with.persist-credentials")));

    const badWrite = mk([], ["  contents: read", "  issues: write"], ["    timeout-minutes: 10"], ["        with:", "          persist-credentials: false"]);
    assert.ok(auditWorkflowSource(badWrite, "ci.yml", true).some((m) => m.includes("issues: write")));

    const badTimeout = mk([], ["  contents: read"], [], ["        timeout-minutes: 10", "        with:", "          persist-credentials: false"]);
    assert.ok(auditWorkflowSource(badTimeout, "ci.yml", true).some((m) => m.includes("job-level 'timeout-minutes'")));
  });
});

describe("architectural layer rules, unused imports & AST complexity budgets", () => {
  it("enforces architectural layer rules and forbidden patterns against relative root-entrypoint and parent-traversal probes", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "paseo-try-layer-probe-"));
    try {
      await writeFile(join(tempRoot, "code-health.json"), readFileSync(join(REPO_ROOT, "code-health.json"), "utf8"));
      await mkdir(join(tempRoot, "client"), { recursive: true });
      await mkdir(join(tempRoot, "shared", "try-core"), { recursive: true });
      await writeFile(join(tempRoot, "client", "probe.ts"), 'import { x } from "../index.server.ts";\nexport const a = x;\n');
      await writeFile(join(tempRoot, "shared", "probe.ts"), 'import { y } from "../index.client.tsx";\nexport const b = y;\n');
      await writeFile(
        join(tempRoot, "shared", "try-core", "probe.ts"),
        'import { z } from "./../contracts.ts";\nexport const c = z;\n',
      );

      const res = runPythonJson(["scripts/check_code_health.py", "verify", "--repo", tempRoot, "--json"]);
      assert.notEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout) as {
        violations: Array<{ rule: string; ruleName?: string; patternId?: string; path: string }>;
      };
      const layerHits = parsed.violations
        .filter((v) => v.rule === "layer_violation")
        .map((v) => `${v.path}:${v.ruleName ?? ""}`)
        .sort();
      assert.deepEqual(layerHits, [
        "client/probe.ts:client-no-server",
        "shared/probe.ts:shared-no-adapters",
        "shared/try-core/probe.ts:try-core-zero-dep-purity",
      ]);

      const patternHits = parsed.violations
        .filter((v) => v.rule === "forbidden_pattern")
        .map((v) => `${v.path}:${v.patternId ?? ""}`)
        .sort();
      assert.deepEqual(patternHits, [
        "client/probe.ts:no-root-entrypoint-import",
        "shared/probe.ts:no-root-entrypoint-import",
        "shared/try-core/probe.ts:try-core-no-parent-traversal-import",
      ]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("has zero unused imported identifiers across all production TypeScript files (TypeScript compiler AST/diagnostics)", () => {
    const files = listProductionTsFiles();
    assert.ok(files.length >= 20, `expected production TS files, found ${files.length}`);

    const violations = files.flatMap((file) =>
      findUnusedImports(readFileSync(file, "utf8"), relative(REPO_ROOT, file)),
    );
    assert.deepEqual(violations, []);

    assert.deepEqual(
      findUnusedImports('import { usedFn, unusedFn } from "./mod.ts";\nexport const x = usedFn();\n', "fixture.ts"),
      ["fixture.ts: unused import 'unusedFn'"],
    );
    assert.deepEqual(
      findUnusedImports('import { unusedFn } from "./mod.ts";\nexport const s = "unusedFn";\n', "fixture.ts"),
      ["fixture.ts: unused import 'unusedFn'"],
    );
    assert.deepEqual(findUnusedImports('import { $used } from "./mod.ts";\nexport const v = $used + 1;\n', "fixture.ts"), []);
    assert.deepEqual(findUnusedImports('import { sample } from "./mod.ts";\nexport const s = `${/* } */ sample}`;\n', "fixture.ts"), []);
    assert.deepEqual(
      findUnusedImports('import { sample } from "./mod.ts";\nexport const s = `${1 /* sample */}`;\n', "fixture.ts"),
      ["fixture.ts: unused import 'sample'"],
    );
    assert.deepEqual(findUnusedImports('export const s = `\nimport { fake } from "./mod.ts";\n`;\n', "fixture.ts"), []);
    assert.deepEqual(
      findUnusedImports('import { View, type Foo } from "./mod.ts";\nexport function C(x: Foo) { return <View />; }\n', "fixture.tsx"),
      [],
    );
  });

  it("enforces dynamic whole-repo TypeScript AST complexity budgets, zero __pycache__, and trace-producer AST purity", () => {
    assert.deepEqual(findPycacheOrPycFiles(REPO_ROOT), []);
    const audited = discoverAuditedTypeScriptFiles(REPO_ROOT);
    assert.ok(audited.includes("shared/try-core/deferred-tree.ts"));
    assert.ok(audited.includes("server/deferred-graduate-recovery.ts"));
    assert.ok(audited.includes("tests/deferred-graduate-trace.ts"));
    assert.ok(audited.includes("tests/core-purity.test.ts"));
    assert.ok(audited.includes("tests/repo-hygiene-audit.ts"));
    for (const rel of audited) {
      if (rel.startsWith("tests/")) continue;
      const lineCount = readFileSync(join(REPO_ROOT, rel), "utf8").split("\n").length;
      assert.ok(lineCount <= 885, `${rel} exceeded 885 lines (${lineCount})`);
    }
    const violations = audited.flatMap((rel) =>
      auditSourceAstComplexity(readFileSync(join(REPO_ROOT, rel), "utf8"), rel),
    );
    assert.deepEqual(violations, []);
    const traceSrc = readFileSync(join(REPO_ROOT, "tests", "deferred-graduate-trace.ts"), "utf8");
    assert.deepEqual(auditTraceProducerAst(traceSrc, "tests/deferred-graduate-trace.ts"), []);
  });
});

function computeStepChainSha256(nonce: string, scenario: string, rawLines: readonly string[]): string {
  let acc = "init";
  for (let i = 0; i < rawLines.length; i += 1) {
    acc = createHash("sha256").update(`${acc}:${nonce}:${scenario}:${i}:${rawLines[i]!}`, "utf8").digest("hex");
  }
  return acc;
}

describe("AST complexity, spec-guard & trace-producer negative controls", () => {
  it("negative controls (1-4 & B-06): FunctionDeclaration-only legacy exemption scoping, container scopes, duplicate rejection, and nested ternaries", () => {
    const autoStowPath = "shared/try-core/auto-stow.ts";
    const branches23 = Array.from({ length: 23 }, (_, i) => `if (k === ${i}) return ${i};`).join("\n");

    const topValid = `export function evaluateProjectStow(k: number) {\n${branches23}\nreturn 0;\n}`;
    assert.deepEqual(auditSourceAstComplexity(topValid, autoStowPath), []);

    const tryScreenNoLongerExempt = `export function TryScreen(k: number) {\n${branches23}\nreturn 0;\n}`;
    assert.ok(auditSourceAstComplexity(tryScreenNoLongerExempt, "client/try-screen.tsx").some((m) => m.includes("branches=23/22")));

    const fnExpr = `const unrelated = function evaluateProjectStow(k: number) {\n${branches23}\nreturn 0;\n}; void unrelated;`;
    assert.ok(auditSourceAstComplexity(fnExpr, autoStowPath).some((m) => m.includes("evaluateProjectStow") && m.includes("branches=23/22")));

    const arrowBind = `export const evaluateProjectStow = (k: number) => {\n${branches23}\nreturn 0;\n};`;
    assert.ok(auditSourceAstComplexity(arrowBind, autoStowPath).some((m) => m.includes("evaluateProjectStow") && m.includes("branches=23/22")));

    const nestedFn = `function Wrapper() { function evaluateProjectStow(k: number) {\n${branches23}\nreturn 0;\n} return evaluateProjectStow; }`;
    assert.ok(auditSourceAstComplexity(nestedFn, autoStowPath).some((m) => m.includes("Wrapper > evaluateProjectStow") && m.includes("branches=23/22")));

    const classMethod = `class Wrapper { evaluateProjectStow(k: number) {\n${branches23}\nreturn 0;\n} }`;
    assert.ok(auditSourceAstComplexity(classMethod, autoStowPath).some((m) => m.includes("class:Wrapper > evaluateProjectStow") && m.includes("branches=23/22")));

    const objMethod = `const box = { evaluateProjectStow(k: number) {\n${branches23}\nreturn 0;\n} }; void box;`;
    assert.ok(auditSourceAstComplexity(objMethod, autoStowPath).some((m) => m.includes("object:box > evaluateProjectStow") && m.includes("branches=23/22")));

    const blockFn = `if (true) { function evaluateProjectStow(k: number) {\n${branches23}\nreturn 0;\n} }`;
    assert.ok(auditSourceAstComplexity(blockFn, autoStowPath).some((m) => m.includes("<if> > <block> > evaluateProjectStow") && m.includes("branches=23/22")));

    const forInitFn = `for (let evaluateProjectStow = (k: number) => {\n${branches23}\nreturn 0;\n}; false; ) { void evaluateProjectStow; }`;
    assert.ok(auditSourceAstComplexity(forInitFn, autoStowPath).some((m) => m.includes("<for> > evaluateProjectStow") && m.includes("branches=23/22")));

    const switchDiscFn = `switch ((function evaluateProjectStow(k: number) {\n${branches23}\nreturn 0;\n})(1)) { default: break; }`;
    assert.ok(auditSourceAstComplexity(switchDiscFn, autoStowPath).some((m) => m.includes("<switch> > evaluateProjectStow") && m.includes("branches=23/22")));

    const nsFn = `namespace Wrapper { export function evaluateProjectStow(k: number) {\n${branches23}\nreturn 0;\n} }`;
    assert.ok(auditSourceAstComplexity(nsFn, autoStowPath).some((m) => m.includes("namespace:Wrapper > evaluateProjectStow") && m.includes("branches=23/22")));

    const dupTop = [
      `export function evaluateProjectStow(k: number) {\n${branches23}\nreturn 0;\n}`,
      "function evaluateProjectStow() { return 0; }",
    ].join("\n");
    const vDup = auditSourceAstComplexity(dupTop, autoStowPath);
    assert.equal(vDup.length, 1);
    assert.ok(vDup[0]!.includes("duplicate legacy complexity exemption"));

    const extracted5 = "export function helper(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }";
    assert.ok(auditSourceAstComplexity(extracted5, "shared/try-core/deferred-tree.ts").some((m) => m.includes("params=5/4")));
    assert.ok(auditSourceAstComplexity(extracted5, "server/deferred-graduate-recovery.ts").some((m) => m.includes("params=5/4")));

    const bodyTernary = "export function f(x: number) { return x > 0 ? (x > 1 ? (x > 2 ? (x > 3 ? (x > 4 ? 5 : 4) : 3) : 2) : 1) : 0; }";
    assert.ok(auditSourceAstComplexity(bodyTernary, "shared/try-core/deferred-tree.ts").some((m) => m.includes("depth=5/4")));

    const paramInitTernary = "export function f(x: number, y = x > 0 ? (x > 1 ? (x > 2 ? (x > 3 ? (x > 4 ? 5 : 4) : 3) : 2) : 1) : 0) { return y; }";
    assert.ok(auditSourceAstComplexity(paramInitTernary, "shared/try-core/deferred-tree.ts").some((m) => m.includes("depth=5/4")));

    const objDestructTernary = "export function f({ a: { b = 1 ? (2 ? (3 ? (4 ? (5 ? 6 : 5) : 4) : 3) : 2) : 1 } }: any) { return b; }";
    assert.ok(auditSourceAstComplexity(objDestructTernary, "shared/try-core/deferred-tree.ts").some((m) => m.includes("depth=5/4")));

    const arrDestructTernary = "export function f([[b = 1 ? (2 ? (3 ? (4 ? (5 ? 6 : 5) : 4) : 3) : 2) : 1]]: any) { return b; }";
    assert.ok(auditSourceAstComplexity(arrDestructTernary, "shared/try-core/deferred-tree.ts").some((m) => m.includes("depth=5/4")));
  });
});

describe("spec-guard manifest & attestation negative controls", () => {
  it("negative controls (5-7c): spec_guard.py rejects missing state keys, missing traces, static traces, valid-digest bad attestation sub-cases, and row-0 action", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "paseo-try-sg-row-"));
    try {
      const badTrace = join(tmp, "missing-fence.jsonl");
      const baseState = {
        parentState: "running", childState: "none", childDetached: false, childWorktreeOpen: false,
        pendingNotif: false, admSlot1: false, admSlot2: false, claimDirty: false, schedState: "none",
        symlinkFailed: false, symlinkPreserved: false, aliasPublished: false, committedWhileBusy: false,
        committedOnError: false, activityBudget: 2,
      };
      await writeFile(badTrace, `${JSON.stringify({ state: baseState })}\n${JSON.stringify({ action: "ScheduleIntent", state: baseState })}\n`);
      const r5 = runPythonJson([
        "-c",
        `import sys; from pathlib import Path; sys.path.insert(0, "scripts"); import spec_guard as sg; sg.parse_trace_file(Path(${JSON.stringify(badTrace)}), set(sg.parse_spec_variables(Path("specs/DeferredGraduate.tla"))))`,
      ]);
      assert.notEqual(r5.status, 0);

      const fullState = { ...baseState, stowFenceHeld: "none", fsMoveFenceHeld: false };
      const row0ActionNull = join(tmp, "row0-null.jsonl");
      await writeFile(row0ActionNull, `${JSON.stringify({ action: null, state: fullState })}\n${JSON.stringify({ action: "ScheduleIntent", state: fullState })}\n`);
      const r7c = runPythonJson([
        "-c",
        `import sys; from pathlib import Path; sys.path.insert(0, "scripts"); import spec_guard as sg; sg.parse_trace_file(Path(${JSON.stringify(row0ActionNull)}), set(sg.parse_spec_variables(Path("specs/DeferredGraduate.tla"))))`,
      ]);
      assert.notEqual(r7c.status, 0);

      // (7)(b) Valid-digest attestation negative controls across all 4 sub-cases with specific error assertions
      const goodTrace = join(tmp, "good.jsonl");
      const line0 = JSON.stringify({ state: fullState });
      const line1 = JSON.stringify({ action: "ScheduleIntent", state: { ...fullState, schedState: "armed" } });
      const traceText = `${line0}\n${line1}\n`;
      await writeFile(goodTrace, traceText, "utf8");
      const traceSha = createHash("sha256").update(traceText, "utf8").digest("hex");
      const validChain = computeStepChainSha256("n1", "cancel-intent", [line0, line1]);
      const baseWitness = {
        lifecycleEmissionCount: 1, onAgentCreateBeforeCalls: 0, onAgentCreateCompleteCalls: 0,
        onActivityHintCalls: 0, tickCalls: 0, scheduleCalls: 1, cancelCalls: 0,
      };
      const attestCases: readonly { readonly name: string; readonly body: Record<string, unknown>; readonly errSub: string }[] = [
        { name: "float-tc", body: { nonce: "n1", scenario: "cancel-intent", traceSha256: traceSha, stepChainSha256: validChain, transitionCount: 2.9, witnessCounts: baseWitness }, errSub: "attestation transitionCount invalid" },
        { name: "bool-tc", body: { nonce: "n1", scenario: "cancel-intent", traceSha256: traceSha, stepChainSha256: validChain, transitionCount: true, witnessCounts: baseWitness }, errSub: "attestation transitionCount invalid" },
        { name: "wrong-int-tc", body: { nonce: "n1", scenario: "cancel-intent", traceSha256: traceSha, stepChainSha256: validChain, transitionCount: 99, witnessCounts: baseWitness }, errSub: "attestation transitionCount invalid" },
        { name: "wrong-nonce", body: { nonce: "n-wrong", scenario: "cancel-intent", traceSha256: traceSha, stepChainSha256: validChain, transitionCount: 1, witnessCounts: baseWitness }, errSub: "attestation nonce mismatch" },
      ];
      for (const tc of attestCases) {
        const p = join(tmp, `${tc.name}.json`);
        await writeFile(p, JSON.stringify(tc.body), "utf8");
        const res = runPythonJson([
          "-c",
          `import sys; from pathlib import Path; sys.path.insert(0, "scripts"); import spec_guard as sg; sg.verify_attestation(Path(${JSON.stringify(p)}), Path(${JSON.stringify(goodTrace)}), [${JSON.stringify(line0)}, ${JSON.stringify(line1)}], nonce="n1", scenario="cancel-intent")`,
        ]);
        assert.notEqual(res.status, 0, `${tc.name}: expected nonzero exit`);
        assert.ok(res.stderr.includes(tc.errSub), `${tc.name}: expected '${tc.errSub}' in stderr, got: ${res.stderr}`);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("negative controls (B-07 & B-R6): end-to-end spec_guard.py verify --repo <tempRepo> CLI rejects missing fence keys, static trace, and cross-swapped producers", async () => {
    const rStow = await makeTempSpecGuardRepo({ omitStateKey: "stowFenceHeld" });
    const rMove = await makeTempSpecGuardRepo({ omitStateKey: "fsMoveFenceHeld" });
    const rStatic = await makeTempSpecGuardRepo({
      mutateManifest: (m) => {
        (m.traces as Array<Record<string, unknown>>)[0]!.trace = "specs/fake.jsonl";
      },
    });
    const rBothKeys = await makeTempSpecGuardRepo({
      mutateManifest: (m) => {
        (m.traces as Array<Record<string, unknown>>)[0]!.producerCmd =
          "node --experimental-strip-types --test tests/remote-spec-trace.test.ts";
      },
    });
    const rSwapped = await makeTempSpecGuardRepo({
      mutateManifest: (m) => {
        const tr0 = (m.traces as Array<Record<string, unknown>>)[0]!;
        delete tr0.producer;
        tr0.producerCmd = "node --experimental-strip-types --test tests/remote-spec-trace.test.ts";
      },
    });
    try {
      const outStow = runPythonJson(["scripts/spec_guard.py", "verify", "--repo", rStow]);
      assert.notEqual(outStow.status, 0);
      assert.match(outStow.stderr, /state schema mismatch/);
      assert.match(outStow.stderr, /stowFenceHeld/);

      const outMove = runPythonJson(["scripts/spec_guard.py", "verify", "--repo", rMove]);
      assert.notEqual(outMove.status, 0);
      assert.match(outMove.stderr, /state schema mismatch/);
      assert.match(outMove.stderr, /fsMoveFenceHeld/);

      const outStatic = runPythonJson(["scripts/spec_guard.py", "verify", "--repo", rStatic]);
      assert.notEqual(outStatic.status, 0);
      assert.match(outStatic.stderr, /static 'trace' key is forbidden/);

      const outBoth = runPythonJson(["scripts/spec_guard.py", "verify", "--repo", rBothKeys]);
      assert.notEqual(outBoth.status, 0);
      assert.match(outBoth.stderr, /both 'producer' and 'producerCmd'/);

      const outSwapped = runPythonJson(["scripts/spec_guard.py", "verify", "--repo", rSwapped]);
      assert.notEqual(outSwapped.status, 0);
      assert.match(outSwapped.stderr, /must use 'producer', not 'producerCmd'/);
    } finally {
      await Promise.all([rStow, rMove, rStatic, rBothKeys, rSwapped].map((d) => rm(d, { recursive: true, force: true })));
    }
  });
});

describe("trace-producer AST negative controls", () => {
  it("negative controls (7d-7g): trace-producer AST audit rejects inline trace rows, spread/mutation/compound/destructuring of TLA keys, accessors, toJSON, fromEntries, and 2-arg stringify", () => {
    const valid = buildValidTraceFixture();
    assert.deepEqual(auditTraceProducerAst(valid, "fixture.ts"), []);

    const cases: readonly string[] = [
      `${valid}\nconst blob = '{"state":{"schedState":"armed"}}';`,
      `${valid}\nfunction fake(s: any) { return { ...s, claimDirty: true }; }`,
      `${valid}\nfunction mut1(r: any) { r.claimDirty = true; }`,
      `${valid}\nfunction mut2(r: any) { r.activityBudget--; }`,
      `${valid}\nfunction mut2b(r: any) { r.activityBudget **= 2; }`,
      `${valid}\nfunction mut2c(r: any) { r.activityBudget <<= 1; }`,
      `${valid}\nfunction mut2d(r: any) { r.committedOnError |= 1; }`,
      `${valid}\nfunction mut2e(r: any) { ({ activityBudget: r.x } = { activityBudget: 1 }); }`,
      `${valid}\nfunction mut2f(r: any) { [r.activityBudget] = [1]; }`,
      `${valid}\nfunction mut2g(r: any) { [r.claimDirty!] = [true]; }`,
      `${valid}\nfunction mut2h(r: any) { [r[('claimDirty')]] = [true]; }`,
      `${valid}\nfunction mut2i(r: any) { (r as any).claimDirty! = true; }`,
      `${valid}\nfunction mut2j(r: any, dynamicKey: string) { [r[dynamicKey]] = [true]; }`,
      `${valid}\nfunction mut3(r: any) { delete r.claimDirty; }`,
      `${valid}\nfunction mut4(r: any) { Object.assign(r, { x: 1 }); }`,
      `${valid}\nfunction mut4b(row: any, update: any) { Object[("assign" as const)](row, update); }`,
      `${valid}\nfunction mut4c(row: any, update: any) { (Object as any).assign(row, update); }`,
      `${valid}\nfunction mut4d(row: any, update: any, m: string) { (Object as any)[m](row, update); }`,
      `${valid}\nfunction mut4e(row: any, update: any) { const fn = Object[("assign" as const)]; fn(row, update); }`,
      `${valid}\nfunction mut4f(row: any, key: unknown) { for (row[(key as string)]! of [true]) {} }`,
      `${valid}\nfunction mut4g(row: any, key: unknown) { for (row[(key as string)]! in { a: 1 }) {} }`,
      `${valid}\nfunction mut4h(x: any) { for ({ schedState: x } of [{ schedState: 'armed' }] as any) {} }`,
      `${valid}\nfunction mut4i(row: any) { Reflect[("set" as const)](row, "x", 1); }`,
      `${valid}\nconst obj = { get claimDirty() { return false; } };`,
      `${valid}\nconst p = new Proxy({}, {});`,
      `${valid}\nObject.defineProperty({}, "x", { value: 1 });`,
      `${valid}\nconst o = { toJSON() { return {}; } };`,
      `${valid}\nconst o = Object.fromEntries([]);`,
      `${valid}\nJSON.stringify({}, null);`,
      `${valid}\nJSON[("stringify" as const)]({}, null);`,
      `${valid}\n(JSON as any).stringify({}, null);`,
      `${valid}\nglobalThis.Object[("defineProperty" as const)]({}, "x", { value: 1 });`,
      `${valid}\nconst O = globalThis.Object; void O;`,
      `${valid}\nconst O2 = Object; void O2;`,
      `${valid}\nconst { assign } = Object; void assign;`,
      `${valid}\nconst fnStr = JSON.stringify; void fnStr;`,
      `${valid}\nfunction spreadStr(args: [unknown]) { return JSON.stringify(...args); }`,
      `${valid}\nconst compObj = { ["committedOnError"]: false }; void compObj;`,
      `${valid}\nfunction compDyn(k: string) { return { [k]: 1 }; }`,
      `${valid}\nclass CompCls { ["x"]() { return 1; } } void CompCls;`,
      `${valid}\nfunction compDestruct(o: any, k: string) { const { [k]: v } = o; return v; }`,
      `import * as fsNs from "node:fs";\n${valid}\nvoid fsNs;`,
      `import fsDef from "node:fs";\n${valid}\nvoid fsDef;`,
      `import { default as fsAlias } from "node:fs";\n${valid}\nvoid fsAlias;`,
      `import { promises as fsProm } from "node:fs";\n${valid}\nvoid fsProm;`,
      `import { createRequire } from "node:module";\n${valid}\nvoid createRequire;`,
      `${valid}\nconst fsMod = (process as any).getBuiltinModule("fs"); void fsMod;`,
      `${valid}\nconst fsMod2 = process.getBuiltinModule("fs"); void fsMod2;`,
      `${valid}\nconst w = process.stdout.write; void w;`,
      `${valid}\nconst ex = process.exit; void ex;`,
      `${valid}\nconst { env } = process; void env;`,
    ];
    for (const src of cases) {
      assert.ok(auditTraceProducerAst(src, "neg.ts").length > 0, `expected AST rejection for: ${src.slice(0, 120)}`);
    }
  });

  it("negative controls (B-05 / B-R3): rejects comment-spoofed live getters, wrong slot/path args, duplicate keys, and dead buildSnapshot returns", () => {
    const valid = buildValidTraceFixture();
    const mutations: readonly string[] = [
      valid.replace(
        "h.slot2Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot2Token)",
        "(/* .hasPendingAgentAdmission( */ h.slot2Token !== null)",
      ),
      valid.replace(
        "h.slot2Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot2Token)",
        "h.slot1Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot1Token)",
      ),
      valid.replace(
        "h.slot1Token !== null && h.scheduler.hasPendingAgentAdmission(h.slot1Token)",
        "false && h.scheduler.hasPendingAgentAdmission(h.slot1Token)",
      ),
      valid.replace("h.scheduler.getObservedStatus(SOURCE_PATH)", "h.scheduler.getObservedStatus('/other')"),
      valid.replace("h.scheduler.getObservedStatus(SOURCE_PATH)", "(h.scheduler.getObservedStatus(SOURCE_PATH), 'none')"),
      valid.replace("h.scheduler.isActiveClaimDirty(SOURCE_PATH)", "fake.isActiveClaimDirty(SOURCE_PATH)"),
      valid.replace("return Object.freeze({", "if (false) return Object.freeze({"),
      valid.replace("activityBudget: 2,", "activityBudget: 2, activityBudget: 3,"),
    ];
    for (const mutated of mutations) {
      assert.ok(auditTraceProducerAst(mutated, "neg-snap.ts").length > 0, "expected buildSnapshot AST rejection");
    }
  });
});

describe("trace-producer process.env / process.argv AST negative controls", () => {
  it("negative controls (LB-04 & R2-11): rejects all L-value writes and mutating calls on process.env / process.argv", () => {
    const valid = buildValidTraceFixture();
    const lvalueCases: readonly string[] = [
      `${valid}\n[process.env] = [{} as any];`,
      `${valid}\n(process.argv) = ["x"];`,
      `${valid}\nfor (process.argv of [[]]) {}`,
      `${valid}\nfor ([process.env] of [[{} as any]]) {}`,
      `${valid}\n({ x: process.env } = { x: {} as any });`,
      `${valid}\nprocess.env.SPEC_GUARD_TRACE_PATH = "/tmp/fake";`,
      `${valid}\ndelete process.env.SPEC_GUARD_TRACE_PATH;`,
      `${valid}\ndelete (process.env).PATH;`,
      `${valid}\ndelete (process.env)["PATH"];`,
      `${valid}\nprocess.argv.push("--scenario");`,
      `${valid}\n(process.argv).splice(2, 1);`,
      `${valid}\nprocess.argv["splice"](2, 1);`,
      `${valid}\nconst fn = "splice" as const; (process.argv)[fn](2, 1);`,
      `${valid}\nconst extracted = (process.argv).slice; void extracted;`,
      `${valid}\nconst key = "splice" as const; const extracted = (process.argv)[key]; void extracted;`,
      `${valid}\nconst a = process.argv; a.splice(2, 1);`,
      `${valid}\nfunction sneak(x: unknown) { void x; } sneak(process.argv);`,
      `${valid}\nconst e = process.env; void e;`,
      `${valid}\nconst dynEnv = (process.env)["PATH"]; void dynEnv;`,
      `${valid}\nprocess.argv[0] = "spoof";`,
      `${valid}\n(process.argv)[2] = "x";`,
    ];
    for (const src of lvalueCases) {
      assert.ok(auditTraceProducerAst(src, "neg-lb04.ts").length > 0, `expected LB-04 AST rejection for: ${src.slice(-80)}`);
    }
  });
});
