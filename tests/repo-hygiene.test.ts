import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runtimeApp } from "./setup.ts";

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

function runPythonJson(args: readonly string[]): { status: number; stdout: string } {
  for (const bin of ["python3", "python"]) {
    try {
      const stdout = execFileSync(bin, ["-B", ...args], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { status: 0, stdout };
    } catch (error: unknown) {
      const err = error as { code?: string; status?: number; stdout?: string };
      if (err.code === "ENOENT") continue;
      return { status: err.status ?? 1, stdout: err.stdout ?? "" };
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
      if (inline.startsWith("{")) {
        for (const pair of inline.slice(1, -1).split(",")) {
          const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(pair);
          if (!kv) continue;
          subkeys.add(kv[1]!);
          if (kv[1] === "branches" && /\bmain\b/.test(kv[2]!)) branchesMain = true;
        }
      }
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
  getStart(sourceFile?: TsSourceFile): number;
  getEnd(): number;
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
  createSourceFile(
    fileName: string,
    sourceText: string,
    languageVersion: number,
    setParentNodes?: boolean,
    scriptKind?: number,
  ): TsSourceFile;
  createProgram(rootNames: readonly string[], options: TsCompilerOptions, host: TsCompilerHost): TsProgram;
  isImportDeclaration(node: TsNode): node is TsImportDeclaration;
  isNamespaceImport(node: TsNode): node is TsNamespaceImport;
  isNamedImports(node: TsNode): node is TsNamedImports;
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

describe("repository hygiene & supply-chain invariants", () => {
  it("contains all required governance and packaging files (non-empty)", () => {
    for (const rel of REQUIRED_GOVERNANCE_FILES) {
      const full = join(REPO_ROOT, rel);
      assert.equal(existsSync(full), true, `missing governance file: ${rel}`);
      assert.ok(readFileSync(full, "utf8").trim().length > 0, `empty governance file: ${rel}`);
    }
  });

  it("enforces SHA-pinned actions, step-scoped with.persist-credentials: false, least-privilege permissions, job-level timeouts, and deadlock-free PR triggers", () => {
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

    const validSha = "11bd71901bbe5b1630ceea73d27597364c9af683";
    const badPathFilter = [
      "name: CI",
      "on:",
      "  push:",
      "    branches: [main]",
      "  pull_request:",
      "    branches: [main]",
      "    paths: [\"docs/**\"]",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  j:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      `      - uses: actions/checkout@${validSha}`,
      "        with:",
      "          persist-credentials: false",
    ].join("\n");
    assert.ok(auditWorkflowSource(badPathFilter, "ci.yml", true).some((m) => m.includes("paths")));

    const badEnvPersist = [
      "name: CI",
      "on:",
      "  push:",
      "    branches: [main]",
      "  pull_request:",
      "    branches: [main]",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  j:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      `      - uses: actions/checkout@${validSha}`,
      "        env:",
      "          persist-credentials: false",
    ].join("\n");
    assert.ok(auditWorkflowSource(badEnvPersist, "ci.yml", true).some((m) => m.includes("with.persist-credentials")));

    const badWritePerm = [
      "name: CI",
      "on:",
      "  push:",
      "    branches: [main]",
      "  pull_request:",
      "    branches: [main]",
      "permissions:",
      "  contents: read",
      "  issues: write",
      "jobs:",
      "  j:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      `      - uses: actions/checkout@${validSha}`,
      "        with:",
      "          persist-credentials: false",
    ].join("\n");
    assert.ok(auditWorkflowSource(badWritePerm, "ci.yml", true).some((m) => m.includes("issues: write")));

    const badStepTimeout = [
      "name: CI",
      "on:",
      "  push:",
      "    branches: [main]",
      "  pull_request:",
      "    branches: [main]",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  j:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      `      - uses: actions/checkout@${validSha}`,
      "        timeout-minutes: 10",
      "        with:",
      "          persist-credentials: false",
    ].join("\n");
    assert.ok(auditWorkflowSource(badStepTimeout, "ci.yml", true).some((m) => m.includes("job-level 'timeout-minutes'")));
  });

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
    assert.deepEqual(
      findUnusedImports('import { $used } from "./mod.ts";\nexport const v = $used + 1;\n', "fixture.ts"),
      [],
    );
    assert.deepEqual(
      findUnusedImports('import { sample } from "./mod.ts";\nexport const s = `${/* } */ sample}`;\n', "fixture.ts"),
      [],
    );
    assert.deepEqual(
      findUnusedImports('import { sample } from "./mod.ts";\nexport const s = `${1 /* sample */}`;\n', "fixture.ts"),
      ["fixture.ts: unused import 'sample'"],
    );
    assert.deepEqual(
      findUnusedImports('export const s = `\nimport { fake } from "./mod.ts";\n`;\n', "fixture.ts"),
      [],
    );
    assert.deepEqual(
      findUnusedImports(
        'import { View, type Foo } from "./mod.ts";\nexport function C(x: Foo) { return <View />; }\n',
        "fixture.tsx",
      ),
      [],
    );
  });
});
