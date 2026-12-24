import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AsyncLockRegistry,
  AutoStowService,
  EventLineageTracker,
  FS_MOVE_FENCE_KEY,
  HostAdmissionLedger,
  LifecycleService,
  STOW_FENCE_KEY,
  collectExtendedSessionClosure,
  effectiveCreatedAtMs,
  matchesStrictIdentity,
  normalizeNodeIdentity,
  pathsOverlap,
  reconcilePersistedIntent,
  resolveSnapshotPaths,
  verifyGraduatedAliasOnDisk,
} from "../shared/try-core/index.ts";
import type { PersistedDeferredIntent, PersistedGraduatedAlias } from "../shared/try-core/index.ts";
import { DeferredGraduateScheduler } from "../server/deferred-graduate-scheduler.ts";
import { readStateFile, type PersistedStateFile } from "../server/deferred-graduate-store.ts";
import { PaseoDaemonHostAdapter, type PaseoRuntimeApi } from "../server/paseo-host-adapter.ts";
import { FakeGit, FakeHost, MemoryFs, makeAgent, makeProject, makeWorkspace } from "./fakes.ts";
import { TRACE_SCENARIO_NAMES, runTraceScenario } from "./deferred-graduate-trace.ts";

const REPO_ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const TRIES = "/r/tries";
const CODE = "/r/code";
const TRASH = "/r/trash";
const SRC = "/r/tries/2026-12-14-exp";
const DST = "/r/code/exp";

function makeSchedulerFixture(options: {
  tempDir: string;
  leaveSymlinkOnGraduate?: boolean;
  settleMs?: number;
  admissionStallMs?: number;
  pollIntervalMs?: number;
  startMs?: number;
  statePath?: string;
  writeState?: (filePath: string, data: PersistedStateFile) => Promise<void>;
}) {
  let clockMs = options.startMs ?? 10_000;
  const memFs = new MemoryFs();
  memFs.addDir(TRIES);
  memFs.addDir(CODE);
  memFs.addDir(SRC);
  const git = new FakeGit(memFs);
  const host = new FakeHost();
  const locks = new AsyncLockRegistry();
  const stowFenceLocks = new AsyncLockRegistry();
  const fsMoveFenceLocks = new AsyncLockRegistry();
  const aliases: Array<{ sourcePath: string; targetPath: string }> = [];
  const events: string[] = [];
  let scheduler!: DeferredGraduateScheduler;

  const lifecycle = new LifecycleService(
    {
      fs: memFs,
      git,
      host,
      locks,
      stowFenceLocks,
      fsMoveFenceLocks,
      now: () => clockMs,
      onGraduatedAlias: (alias) => {
        assert.equal(fsMoveFenceLocks.isLocked(FS_MOVE_FENCE_KEY), true, "onGraduatedAlias must fire synchronously inside FS_MOVE_FENCE_KEY");
        aliases.push(alias);
        scheduler.recordGraduatedAlias(alias);
      },
      onProjectStowedUnderFence: (projectId) => {
        assert.equal(stowFenceLocks.isLocked(STOW_FENCE_KEY), true, "onProjectStowedUnderFence must fire under STOW_FENCE_KEY");
        scheduler.onProjectStowedUnderFence(projectId);
      },
      onManualMutationCommitted: (ev) => scheduler.onManualMutationCommitted(ev),
    },
    {
      triesRoot: TRIES,
      codeRoot: CODE,
      extraCodeRoots: [],
      trashRoot: TRASH,
      autoGitInit: false,
      leaveSymlinkOnGraduate: options.leaveSymlinkOnGraduate ?? false,
    },
  );

  const statePath = options.statePath ?? join(options.tempDir, "deferred-graduates.json");
  scheduler = new DeferredGraduateScheduler({
    fs: memFs,
    locks,
    stowFenceLocks,
    fsMoveFenceLocks,
    statePath,
    pollIntervalMs: options.pollIntervalMs ?? 60_000,
    settleMs: options.settleMs ?? 1_000,
    admissionStallMs: options.admissionStallMs ?? 5_000,
    now: () => clockMs,
    getRuntime: async () => ({ fs: memFs, git, host, lifecycle, triesRoot: TRIES, codeRoot: CODE }),
    onEvent: (event) => { events.push(event); },
    ...(options.writeState !== undefined ? { writeState: options.writeState } : {}),
  });

  return {
    fs: memFs,
    git,
    host,
    locks,
    stowFenceLocks,
    fsMoveFenceLocks,
    lifecycle,
    scheduler,
    statePath,
    aliases,
    events,
    get nowMs() { return clockMs; },
    set nowMs(v: number) { clockMs = v; },
    async close() {
      scheduler.close();
      await scheduler.flushPersistence();
    },
  };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(join(tmpdir(), "paseo-try-dg-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function scanTla(raw: string): string {
  let clean = "";
  let blocks = 0;
  let quoted = false;
  let line = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const pair = raw.slice(i, i + 2);
    if (line) {
      if (/[\r\n]/.test(ch)) {
        line = false;
        clean += ch;
      }
      continue;
    }
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (pair === "(*") {
      blocks++;
      clean += " ";
      i++;
      continue;
    }
    if (blocks) {
      if (pair === "*)") {
        blocks--;
        i++;
      } else if (/[\r\n]/.test(ch)) clean += ch;
      continue;
    }
    if (pair === "\\*") {
      line = true;
      i++;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      clean += '""';
    } else clean += ch;
  }
  assert.ok(!quoted && !blocks, "unterminated TLA+ comment or string");
  return clean;
}

type TlaOp = { args: string[]; body: string };
type TlaScope = { ops: Map<string, TlaOp>; names: Set<string> };

function tlaScope(clean: string): TlaScope {
  const headers = [...clean.matchAll(/^[ \t]*(?:(?:LOCAL[ \t]+)?(\w+)[ \t]*(?:\(([^)\n]*)\))?[ \t]*==(?!=)|((?:VARIABLES?|CONSTANTS?|ASSUME|THEOREM|AXIOM|LEMMA|COROLLARY|PROPOSITION|INSTANCE|EXTENDS)\b|----+.*|====+.*))/gm)];
  const ops = new Map<string, TlaOp>();
  const names = new Set("TRUE FALSE BOOLEAN Nat Int STRING SUBSET UNION DOMAIN EXCEPT Len Seq Head Tail Append SubSeq SelectSeq Cardinality IsFiniteSet IF THEN ELSE CASE OTHER CHOOSE".split(" "));
  for (const [i, m] of headers.entries()) {
    const body = clean.slice(m.index + m[0].length, headers[i + 1]?.index).trim();
    if (m[1]) ops.set(m[1], { args: m[2]?.split(",").map(x => x.trim()) ?? [], body });
    if (/^(VARIABLES?|CONSTANTS?)$/.test(m[3] ?? "")) {
      for (const name of body.split(",")) names.add(name.trim());
    }
  }
  return { ops, names };
}

function closingParen(s: string, start: number): number {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === "(") depth++;
    if (s[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

function unwrap(s: string): string {
  s = s.trim();
  while (s.startsWith("(") && closingParen(s, 0) === s.length - 1) s = s.slice(1, -1).trim();
  return s;
}

function boundNames(s: string): string[] {
  return [...s.matchAll(/\\[AE]\b([^:]+):/g)].flatMap(m =>
    m[1]!.split(/\\in\b/)[0]!.replace(/[<>]/g, "").split(",").map(name => name.trim()));
}

function withNames(scope: TlaScope, names: string[]): TlaScope {
  return { ops: scope.ops, names: new Set([...scope.names, ...names]) };
}

function namedTlaCall(s: string, scope: TlaScope) {
  const match = /^(\w+)(?:\s*\(([\s\S]*)\))?$/.exec(s);
  if (!match || match[1] === "vars") return null;
  if (match[2] !== undefined && closingParen(s, s.indexOf("(")) !== s.length - 1) return null;
  const op = scope.ops.get(match[1]!);
  const args = match[2]?.trim() ? splitTopLevelTlaOps(match[2], ",") : [];
  if (!op || op.args.length !== args.length) return null;
  return { name: match[1]!, op, args };
}

function tlaGuard(s: string, scope: TlaScope, allowIdle = false, stack: string[] = []): boolean {
  if (s.includes("'")) return false;
  if (allowIdle) {
    if (/\b(IF|THEN|ELSE|CASE|OTHER|CHOOSE)\b/.test(s)) return false;
    s = s.replace(/\bUNCHANGED\s+vars\b/g, " ");
  }
  if (/\b(UNCHANGED|vars)\b/.test(s)) return false;
  const local = withNames(scope, boundNames(s));
  s = s.replace(/\\[A-Za-z]+|\.\w+|\[\w+\s*\|->/g, " ");
  const tokens = /\b[A-Za-z_]\w*\b(?:[ \t]*\()?/g;
  for (let m = tokens.exec(s); m; m = tokens.exec(s)) {
    if (scope.names.has(m[0]) || local.names.has(m[0])) continue;
    if (m[0].endsWith("(")) {
      tokens.lastIndex = closingParen(s, tokens.lastIndex - 1) + 1;
      if (!tokens.lastIndex) return false;
    }
    const call = namedTlaCall(s.slice(m.index, tokens.lastIndex), scope);
    if (!call || stack.includes(call.name)) return false;
    if (!call.args.every(a => tlaGuard(a, local, allowIdle, stack))) return false;
    if (!tlaGuard(call.op.body, withNames(scope, call.op.args), allowIdle, [...stack, call.name])) return false;
  }
  return true;
}

function quantifierRequiresBody(expr: string, header: string): boolean {
  // A universal can hold vacuously. Only simple enumerations prove a witness.
  return expr.startsWith("\\E") || /^\s*\w+\s*\\in\s*\{\s*(?:\w+|"")(?:\s*,\s*(?:\w+|""))*\s*\}\s*$/.test(header);
}

function stutters(expr: string, scope: TlaScope): boolean {
  const s = unwrap(expr);
  if (!tlaGuard(s, scope, true)) return false;
  if (/^UNCHANGED\s+vars$/.test(s)) return true;
  const q = /^\\[EA]\b([^:]+):([\s\S]+)$/.exec(s);
  if (q) return quantifierRequiresBody(s, q[1]!) && stutters(q[2]!, withNames(scope, boundNames(s)));
  const or = splitTopLevelTlaOps(s, "\\/");
  if (or.length > 1) return or.every(part => stutters(part, scope));
  const and = splitTopLevelTlaOps(s, "/\\");
  if (and.length > 1) return and.some(part => stutters(part, scope));
  const call = namedTlaCall(s, scope);
  return !!call && stutters(call.op.body, withNames(scope, call.op.args));
}

function conditional(s: string): string[] | null {
  if (!/^IF\b/.test(s)) return null;
  let depth = 0;
  let level = 0;
  let then = 0;
  for (const m of s.matchAll(/<<|>>|[()[\]{}]|\b(?:IF|THEN|ELSE)\b/g)) {
    if (["<<", "(", "[", "{"].includes(m[0])) depth++;
    else if ([">>", ")", "]", "}"].includes(m[0])) depth--;
    if (depth) continue;
    if (m[0] === "IF") level++;
    if (m[0] === "THEN" && level === 1) then = m.index;
    if (m[0] === "ELSE" && --level === 0 && then) {
      return [s.slice(2, then), s.slice(then + 4, m.index), s.slice(m.index + 4)];
    }
  }
  return null;
}
function splitTopLevelTlaOps(expr: string, token: "\\/" | "/\\" | ","): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quantActive = false;
  let cur = "";
  for (let i = 0; i < expr.length; i += 1) {
    const two = expr.slice(i, i + 2);
    if ((two === "\\A" || two === "\\E") && depth === 0 && !/[A-Za-z0-9_]/.test(expr[i + 2] ?? "")) {
      quantActive = true;
    }
    if (two === "<<" || two === ">>") {
      depth = two === "<<" ? depth + 1 : Math.max(0, depth - 1);
      cur += two;
      i += 1;
      continue;
    }
    const ch = expr[i]!;
    if ("([{".includes(ch)) {
      depth += 1;
      cur += ch;
      continue;
    }
    if (")]}".includes(ch)) {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (depth === 0 && expr.startsWith(token, i) && !(token === "\\/" && quantActive)) {
      if (token === "/\\") quantActive = false;
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      i += token.length - 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function collectTlaNextBranchActions(expr: string, scope: TlaScope, canSkipStutter = true): string[] {
  const s = unwrap(unwrap(expr).replace(/^(?:\\\/|\/\\)/, ""));
  const diagnostic = "Unnamed state-changing Next branch " + s;
  const q = /^\\[EA]\b([^:]+):([\s\S]+)$/.exec(s);
  if (q) {
    const domain = /\\in\b([\s\S]*)/.exec(q[1]!)?.[1];
    assert.ok(!domain || tlaGuard(domain, scope), diagnostic);
    return collectTlaNextBranchActions(
      q[2]!, withNames(scope, boundNames(s)), canSkipStutter && quantifierRequiresBody(s, q[1]!),
    );
  }
  const or = splitTopLevelTlaOps(s, "\\/");
  if (or.length > 1) return or.flatMap(part => collectTlaNextBranchActions(part, scope, canSkipStutter));
  if (stutters(s, scope)) {
    assert.ok(canSkipStutter, diagnostic);
    return [];
  }
  const collect = (part: string) => collectTlaNextBranchActions(part, scope);
  const ite = conditional(s);
  if (ite) {
    assert.ok(tlaGuard(ite[0]!, scope), diagnostic);
    const actions = ite.slice(1).flatMap(collect);
    assert.ok(actions.length > 0, diagnostic);
    return actions;
  }
  const and = splitTopLevelTlaOps(s, "/\\");
  if (and.length > 1) {
    const actions = and.filter(p => !tlaGuard(unwrap(p), scope) && !stutters(p, scope)).flatMap(collect);
    assert.ok(actions.length > 0, diagnostic);
    return actions;
  }
  const call = namedTlaCall(s, scope);
  assert.ok(call && !s.includes("'"), diagnostic);
  return [call.name];
}

function extractTlaNextActions(rawTla: string, stutteringNames: readonly string[]): string[] {
  const scope = tlaScope(scanTla(rawTla));
  for (const name of stutteringNames) assert.ok(stutters(name, scope), name);
  const body = scope.ops.get("Next")?.body;
  assert.ok(body, "Next == block not found");
  const actions = [...new Set(collectTlaNextBranchActions(body, scope))].sort();
  assert.ok(actions.length, "no non-stuttering actions");
  return actions;
}

describe("formal spec guard & dual-model 29 + 10 action Next coverage", () => {
  it("verifies DeferredGraduate.tla + RemoteTryProtocol.tla (4 specs, 8 broken mutations, 11 traces, 29/29 + 10/10 actions) via spec_guard.py from inside npm test", () => {
    const deferredTla = readFileSync(join(REPO_ROOT, "specs", "DeferredGraduate.tla"), "utf8");
    const expectedDeferredActions = extractTlaNextActions(deferredTla, ["Terminated"]);
    assert.equal(expectedDeferredActions.length, 29);

    const remoteTla = readFileSync(join(REPO_ROOT, "specs", "RemoteTryProtocol.tla"), "utf8");
    const expectedRemoteActions = extractTlaNextActions(remoteTla, ["TerminalIdle"]);
    assert.equal(expectedRemoteActions.length, 10);

    let stdout = "";
    for (const py of ["python3", "python"]) {
      try {
        stdout = execFileSync(py, ["-B", "scripts/spec_guard.py", "verify", "--repo", REPO_ROOT, "--json"], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${join(process.env.HOME ?? "", ".local", "bin")}:${process.env.PATH ?? ""}`,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        break;
      } catch (error: unknown) {
        const err = error as { code?: string };
        if (err.code === "ENOENT") continue;
        throw error;
      }
    }
    const report = JSON.parse(stdout) as {
      ok: boolean;
      specs: Array<{ label: string; distinct: number; status: string }>;
      brokenMutations: Array<{ label: string; status: string; violatedProperty: string }>;
      traces: Array<{ name: string; label: string; status: string; ignored: number; observedActions: string[] }>;
    };
    assert.equal(report.ok, true);
    assert.equal(report.specs.length, 4);
    assert.equal(report.brokenMutations.length, 8);
    assert.equal(report.traces.length, 11);

    const coveredDeferred = new Set<string>();
    const coveredRemote = new Set<string>();
    for (const tr of report.traces) {
      assert.equal(tr.status, "conforms", `trace ${tr.label} did not conform`);
      assert.equal(tr.ignored, 0, `trace ${tr.label} had ignored steps`);
      const targetSet = tr.name === "remote-try-protocol-production" ? coveredRemote : coveredDeferred;
      for (const act of tr.observedActions) targetSet.add(act);
    }
    assert.deepEqual([...coveredDeferred].sort(), expectedDeferredActions);
    assert.deepEqual([...coveredRemote].sort(), expectedRemoteActions);
  });
});

describe("in-process trace producer cross-check across all 10 scenarios", () => {
  it("cross-checks live scheduler outcomes, MemoryFs state, row-0 purity, and witnessCounts for all 10 scenarios", async () => {
    assert.equal(TRACE_SCENARIO_NAMES.length, 10);
    for (const name of TRACE_SCENARIO_NAMES) {
      const res = await runTraceScenario(name, `npm-test-${name}`);
      assert.ok(res.rows.length >= 2, `${name}: expected >= 2 rows`);
      assert.equal("action" in res.rows[0]!, false, `${name}: row 0 must omit action`);
      for (let i = 1; i < res.rows.length; i += 1) {
        assert.equal(typeof res.rows[i]!.action, "string");
        assert.ok(res.rows[i]!.action!.length > 0);
      }
      const last = res.rows[res.rows.length - 1]!.state;
      assert.equal(last.schedState, res.finalObservedStatus, `${name}: final schedState mismatch`);
      if (last.schedState === "graduated" || last.schedState === "canceled") {
        assert.equal(res.finalSummary, null, `${name}: terminal summary must be null`);
      }
      assert.equal(res.targetExists, last.schedState === "graduated", `${name}: target existence mismatch`);
      assert.equal(res.sourceIsSymlink, last.symlinkPreserved, `${name}: symlink state mismatch`);
      assert.ok(res.witnessCounts.lifecycleEmissionCount >= 1);
      if (name === "out-of-order-admissions-abort-claim") {
        assert.equal(res.witnessCounts.onAgentCreateBeforeCalls, 2);
        assert.equal(res.witnessCounts.onAgentCreateCompleteCalls, 2);
      }
    }
  });
});

function baseReconcileIntent(overrides: Partial<PersistedDeferredIntent>): PersistedDeferredIntent {
  return {
    id: "id-1",
    sourcePath: SRC,
    targetName: "exp",
    targetPath: DST,
    expectedIno: 100,
    expectedDeviceId: 1,
    status: "armed",
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    quietSinceMs: null,
    pauseReason: null,
    pauseCode: null,
    blockingReasons: [],
    ...overrides,
  };
}

describe("node identity & R1-R2 startup crash reconciliation", () => {
  it("enforces strict non-wildcard matchesStrictIdentity", () => {
    assert.equal(matchesStrictIdentity({ deviceId: 1, ino: 42 }, { deviceId: 1, ino: 42 }), true);
    assert.equal(matchesStrictIdentity({ deviceId: 1, ino: 42 }, { deviceId: 1, ino: 43 }), false);
    assert.equal(matchesStrictIdentity({ deviceId: null, ino: 42 }, { deviceId: 1, ino: 42 }), false);
    assert.equal(matchesStrictIdentity({ deviceId: 1, ino: 42 }, { deviceId: 1, ino: null }), false);
  });

  it("handles R1 (symlink->target) and R2 (target matches expected identity + symlink heal failure)", async () => {
    const memFs = new MemoryFs();
    memFs.addDir(TRIES);
    memFs.addDir(CODE);
    memFs.addDir(DST, { dev: 1, ino: 100 });
    memFs.addSymlink(SRC, DST);
    const out1 = await reconcilePersistedIntent(memFs, baseReconcileIntent({ status: "moving" }), 2_000);
    assert.equal(out1.kind, "recovered");
    assert.deepEqual(out1.alias, { sourcePath: SRC, targetPath: DST, graduatedAtMs: 2_000 });
    assert.equal(out1.recoveryOpen.targetPath, DST);
    assert.equal(out1.recoveryOpen.expectedIno, 100);

    const memFs2 = new MemoryFs();
    memFs2.addDir(TRIES);
    memFs2.addDir(CODE);
    memFs2.addDir(DST, { dev: 1, ino: 100 });
    const out2 = await reconcilePersistedIntent(memFs2, baseReconcileIntent({ status: "moving" }), 2_000);
    assert.equal(out2.kind, "recovered");
    assert.deepEqual(out2.alias, { sourcePath: SRC, targetPath: DST, graduatedAtMs: 2_000 });
    assert.equal((await memFs2.lstatEntry(SRC))?.isSymlink, true);

    const memFsFail = new MemoryFs();
    memFsFail.addDir(TRIES);
    memFsFail.addDir(CODE);
    memFsFail.addDir(DST, { dev: 1, ino: 100 });
    memFsFail.failSymlink = true;
    const outFail = await reconcilePersistedIntent(memFsFail, baseReconcileIntent({ status: "moving" }), 2_000);
    assert.equal(outFail.kind, "recovered");
    assert.equal(outFail.alias, null);
  });
});

describe("R3-R4 startup crash reconciliation & path-locked recovery drain", () => {
  it("handles R3 (interrupted claiming/archiving/moving) and R4 (replaced/conflict/missing)", async () => {
    const memFs = new MemoryFs();
    memFs.addDir(TRIES);
    memFs.addDir(CODE);
    memFs.addDir(SRC, { dev: 1, ino: 100 });
    const armed = await reconcilePersistedIntent(memFs, baseReconcileIntent({ status: "settling", quietSinceMs: 1_500 }), 2_000);
    assert.equal(armed.kind, "keep");
    assert.equal(armed.intent.status, "armed");
    assert.equal(armed.intent.quietSinceMs, null);

    for (const st of ["claiming", "archiving", "moving"] as const) {
      const paused = await reconcilePersistedIntent(memFs, baseReconcileIntent({ status: st }), 2_000);
      assert.equal(paused.kind, "keep");
      assert.equal(paused.intent.status, "paused");
      assert.equal(paused.intent.pauseCode, "ERR_RESTART_INTERRUPTED");
    }

    const r4aFs = new MemoryFs();
    r4aFs.addDir(TRIES);
    r4aFs.addDir(CODE);
    r4aFs.addDir(SRC, { dev: 1, ino: 999 });
    const r4a = await reconcilePersistedIntent(r4aFs, baseReconcileIntent({ status: "armed" }), 2_000);
    assert.equal(r4a.kind, "keep");
    assert.equal(r4a.intent.pauseCode, "ERR_SOURCE_REPLACED");

    const r4bFs = new MemoryFs();
    r4bFs.addDir(TRIES);
    r4bFs.addDir(CODE);
    r4bFs.addDir(DST, { dev: 1, ino: 888 });
    const r4b = await reconcilePersistedIntent(r4bFs, baseReconcileIntent({ status: "moving" }), 2_000);
    assert.equal(r4b.kind, "keep");
    assert.equal(r4b.intent.pauseCode, "ERR_TARGET_EXISTS");

    const r4cFs = new MemoryFs();
    r4cFs.addDir(TRIES);
    r4cFs.addDir(CODE);
    const r4c = await reconcilePersistedIntent(r4cFs, baseReconcileIntent({ status: "armed" }), 2_000);
    assert.equal(r4c.kind, "keep");
    assert.equal(r4c.intent.pauseCode, "ERR_NOT_FOUND");
  });

  it("drains persisted pendingRecoveryOpens inside path:<targetPath> lock with strict identity verification", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        await f.fs.rename(SRC, DST);
        await f.fs.symlink(DST, SRC);
        const id = normalizeNodeIdentity(await f.fs.lstatEntry(DST));
        await fs.writeFile(
          f.statePath,
          JSON.stringify({
            version: 1,
            intents: [],
            pendingRecoveryOpens: [{ targetPath: DST, graduatedFromPath: SRC, expectedIno: id.ino, expectedDeviceId: id.deviceId, recordedAtMs: 5_000 }],
            graduatedAliases: [{ sourcePath: SRC, targetPath: DST }],
          }),
        );
        let sawPathLockedDuringOpen = false;
        f.host.onOpenHook = () => { sawPathLockedDuringOpen = f.locks.isLocked(`path:${DST}`); };
        await f.scheduler.reconcileOnStartup();
        assert.equal(sawPathLockedDuringOpen, true, "drainPendingRecoveryOpens must hold path:<targetPath> lock");
        assert.ok(f.host.calls.includes(`open ${DST}`));
        assert.equal(f.host.graduatedFromMetadata.get("ws-new-1"), SRC);
        const persisted = JSON.parse(await fs.readFile(f.statePath, "utf8")) as { pendingRecoveryOpens: unknown[] };
        assert.equal(persisted.pendingRecoveryOpens.length, 0);
      } finally {
        await f.close();
      }
    }));
});

describe("extended session closure & detached subagent detection", () => {
  it("reconciles effectiveCreatedAtMs = min(live, stored), treats null <= pluginBootAtMs, and detects detached/unresolved subagents", async () => {
    assert.equal(effectiveCreatedAtMs(500, 300), 300);
    assert.equal(effectiveCreatedAtMs(200, null), 200);
    assert.equal(effectiveCreatedAtMs(null, null), null);

    const memFs = new MemoryFs();
    memFs.addDir(SRC);
    memFs.addDir("/r/wt/sub");
    const snapshot = {
      observationComplete: true,
      observedAtMs: 2_000,
      projects: [makeProject("p1", SRC)],
      workspaces: [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })],
      agents: [
        makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "closed", createdAtMs: 500 }),
        makeAgent({ agentId: "ag-detached", workspaceId: null, cwd: "/r/wt/sub", status: "running", createdAtMs: null }),
        makeAgent({ agentId: "ag-unresolved", workspaceId: null, cwd: "/r/wt/sub", status: "idle", hasUnresolvedLocalParent: true, createdAtMs: 1_500 }),
        makeAgent({ agentId: "ag-reconciled", workspaceId: null, cwd: "/r/wt/sub", status: "running", createdAtMs: 1_900 }),
      ],
      errors: [],
    };
    const resolved = await resolveSnapshotPaths(memFs, snapshot, [SRC]);
    const ext = collectExtendedSessionClosure({
      snapshot,
      anchors: [SRC],
      resolved,
      archivedLineage: [
        { agentId: "ag-parent", parentAgentId: null, workspaceId: "ws1", cwd: SRC, createdAtMs: 500, hasUnresolvedLocalParent: false },
        { agentId: "ag-reconciled", parentAgentId: null, workspaceId: null, cwd: "/r/wt/sub", createdAtMs: 400, hasUnresolvedLocalParent: false },
      ],
      pluginBootAtMs: 1_000,
    });
    assert.deepEqual(ext.unresolvedDetachedAgents.map((a) => a.agentId).sort(), ["ag-detached", "ag-reconciled", "ag-unresolved"]);
  });

  it("blocks settling when backgroundWorkCount > 0 or queued messages exist", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", backgroundWorkCount: 1 })];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");

        f.host.agents[0] = makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", backgroundWorkCount: 0 });
        f.host.agentQueueCounts.set("ag1", 1);
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");

        f.host.agentQueueCounts.set("ag1", 0);
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");
      } finally {
        await f.close();
      }
    }));
});

describe("archived lineage disk scan & queue observation", () => {
  it("scans BOTH legacy root <paseoHome>/agents/*.json and nested <paseoHome>/agents/<projectDir>/*.json after server-id verification", () =>
    withTempDir(async (paseoHome) => {
      await fs.writeFile(join(paseoHome, "server-id"), "srv-1\n");
      await fs.mkdir(join(paseoHome, "agents", "proj-a"), { recursive: true });
      await fs.writeFile(
        join(paseoHome, "agents", "ag-legacy.json"),
        JSON.stringify({
          id: "ag-legacy", workspaceId: "ws-1", cwd: SRC, createdAt: "2026-12-01T00:00:00.000Z",
          labels: { "paseo.parent-agent-id": "ag-root", "paseo.parent-server-id": "srv-1" },
        }),
      );
      await fs.writeFile(
        join(paseoHome, "agents", "proj-a", "ag-nested.json"),
        JSON.stringify({
          id: "ag-nested", workspaceId: "ws-2", cwd: "/r/wt/nested", createdAt: "2026-12-02T00:00:00.000Z",
          labels: { "paseo.parent-agent-id": "ag-legacy", "paseo.parent-server-id": "srv-1" },
        }),
      );
      await fs.writeFile(
        join(paseoHome, "agents", "proj-a", "ag-remote.json"),
        JSON.stringify({
          id: "ag-remote", workspaceId: "ws-3", cwd: "/r/wt/remote", createdAt: "2026-12-03T00:00:00.000Z",
          labels: { "paseo.parent-agent-id": "ag-other", "paseo.parent-server-id": "srv-other" },
        }),
      );

      let selfServerId = "srv-1";
      const api: PaseoRuntimeApi = {
        projects: { list: async () => ({ projects: [] }) },
        workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }), archive: async () => ({ archivedAt: null, error: null }), open: async () => ({ id: "w", projectId: "p", refresh: async () => null, setTitle: async () => {}, agents: { create: async () => ({ id: "a" }) } }) },
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "ag-legacy", workspaceId: "ws-1", cwd: SRC, status: "closed", createdAt: "2026-12-10T00:00:00.000Z", updatedAt: "2026-12-10T00:00:00.000Z", requiresAttention: false, pendingPermissions: [] } }],
            pageInfo: { hasMore: false, nextCursor: null },
          }),
          ref: (id: string) => ({ queue: { list: async () => ({ items: id === "ag-queued" ? [{ id: "m1" }, { id: "m2" }] : [] }) } }),
        },
        terminals: { list: async () => ({ entries: [] }) },
        hosts: { list: async () => ({ self: { serverId: selfServerId } }) },
        config: { get: async () => ({ config: {} }) },
        providers: { snapshot: async () => ({ entries: [] }) },
      };

      const adapter = new PaseoDaemonHostAdapter(api, { paseoHome });
      const snap = await adapter.observeArchivedLineage();
      assert.equal(snap.complete, true);
      const byId = new Map(snap.records.map((r) => [r.agentId, r]));
      assert.equal(byId.get("ag-legacy")?.parentAgentId, "ag-root");
      assert.equal(byId.get("ag-legacy")?.createdAtMs, Date.parse("2026-12-01T00:00:00.000Z"));
      assert.equal(byId.get("ag-nested")?.parentAgentId, "ag-legacy");
      assert.equal(byId.get("ag-remote")?.parentAgentId, null);
      assert.equal(byId.get("ag-remote")?.hasForeignParent, true);

      const queues = await adapter.observeAgentQueues(["ag-queued", "ag-empty"]);
      assert.equal(queues.complete, true);
      assert.equal(queues.counts.get("ag-queued"), 2);
      assert.equal(queues.counts.get("ag-empty") ?? 0, 0);

      selfServerId = "srv-wrong";
      const mismatch = await adapter.observeArchivedLineage();
      assert.equal(mismatch.complete, false);
      assert.ok(mismatch.errors.length > 0);
    }));
});

describe("exhaustive non-evicting Worktree Reservation Rules W1-W5", () => {
  it("W1/W2/W4: stalled_checkout A + reservation B at /wt/b + delayed custom manager returning /wt/b never clears B and pauses intent", () => {
    let clockMs = 1_000;
    const ledger = new HostAdmissionLedger({
      bootUuid: "boot-1",
      admissionStallMs: 5_000,
      now: () => clockMs,
    });

    // A starts checkout at /wt/a from SRC.
    const aBefore = ledger.onWorktreeCreateBefore({ path: "/wt/a", sourceCheckout: SRC, repoRoot: SRC });
    assert.equal(aBefore.pauseReason, null);
    assert.equal(ledger.stateFor(SRC, () => undefined).blocking, true);

    // A times out -> transitions to "stalled_checkout" (preserving Stage-1 identity!).
    clockMs += 5_500;
    const stalled = ledger.sweepStalls();
    assert.equal(stalled.length, 1);
    assert.ok(stalled[0]!.pausePaths.includes(SRC));

    // B attempts checkout at /wt/b from same SRC while A is "stalled_checkout" -> Rule W1 detects unresolved Stage-1 for SRC!
    const bBefore = ledger.onWorktreeCreateBefore({ path: "/wt/b", sourceCheckout: SRC, repoRoot: SRC });
    assert.ok(bBefore.pauseReason !== null);

    // Delayed custom manager for A returns /wt/b (B's reserved path!) -> Rule W2 sees >1 unresolved Stage-1 -> exhaustive else pauses and NEVER completes B!
    const aLateAfter = ledger.onWorktreeCreateAfter({ path: "/wt/b", sourceCheckout: SRC, repoRoot: SRC });
    assert.ok(aLateAfter.pauseReason !== null);
    assert.equal(ledger.stateFor(SRC, () => undefined).ambiguous, true);
  });

  it("W3: nested registration P/subdir under P never completes P and pauses active intent", () => {
    const ledger = new HostAdmissionLedger({ bootUuid: "boot-2", admissionStallMs: 150_000, now: () => 1_000 });
    assert.equal(pathsOverlap("/wt/p", "/wt/p/subdir"), true);
    assert.equal(pathsOverlap("/wt/p/subdir", "/wt/p"), true);

    ledger.onWorktreeCreateBefore({ path: "/wt/p", sourceCheckout: SRC, repoRoot: SRC });
    const after = ledger.onWorktreeCreateAfter({ path: "/wt/p", sourceCheckout: SRC, repoRoot: SRC });
    assert.equal(after.pauseReason, null);
    // Post-worktree.create.after / pre-registration gap blocks readiness (Rule W5).
    assert.equal(ledger.stateFor(SRC, () => undefined).blocking, true);

    // Nested workspace registration at /wt/p/subdir MUST NOT complete /wt/p (strict exact equality W === actualWorktreePath)!
    const nested = ledger.reconcileWorktreeStage2("/wt/p/subdir");
    assert.equal(nested.matched, true);
    assert.ok(nested.outcome.pauseReason !== null);
    assert.equal(ledger.stateFor(SRC, () => undefined).blocking, true);
    assert.equal(ledger.stateFor(SRC, () => undefined).ambiguous, true);
  });

  it("W3: exact registration at P while a stalled child record exists at P/subdir pauses a newly rescheduled intent", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir, admissionStallMs: 1_000 });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];

        // 1. Child worktree reservation at /wt/p/subdir stalls to "stalled_checkout".
        f.scheduler.onWorktreeCreateBefore({ path: "/wt/p/subdir", sourceCheckout: SRC, repoRoot: SRC });
        f.nowMs += 2_000;
        await f.scheduler.tick();

        // 2. User schedules a NEW deferred intent for SRC.
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");

        // 3. Exact workspace registration arrives at /wt/p (parent of stalled child /wt/p/subdir) -> pathsOverlap catches it and pauses the NEW intent!
        f.scheduler.onWorkspaceCreateAfter({
          workspace: { id: "ws-wt", cwd: "/wt/p", projectId: "p1", projectRootPath: SRC },
        });
        const summary = f.scheduler.getSummary(SRC);
        assert.equal(summary?.status, "paused");
        assert.equal(summary?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");
      } finally {
        await f.close();
      }
    }));

  it("W2/W3/W5: clean 1-to-1 worktree creation blocks across post-.after gap and unblocks ONLY upon exact Stage-2 registration", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir, admissionStallMs: 150_000 });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });

        // Stage 1: worktree.create.before -> blocks readiness.
        f.scheduler.onWorktreeCreateBefore({ path: "/wt/clean", sourceCheckout: SRC, repoRoot: SRC });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");

        // Stage 1 -> Stage 2: worktree.create.after -> STILL blocks during gap before workspace registration!
        f.scheduler.onWorktreeCreateAfter({ worktree: { path: "/wt/clean", sourceCheckout: SRC, repoRoot: SRC } });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");

        // Exact Stage-2 completion at /wt/clean -> unblocks!
        f.scheduler.onWorkspaceCreateAfter({ workspace: { id: "ws-wt", cwd: "/wt/clean", projectId: "p-wt" } });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");
      } finally {
        await f.close();
      }
    }));
});

describe("scheduled graduate invariants, symlink/alias atomicity, AutoStow exclusion & manual mutation sync", () => {
  it("calls pruneWorktrees, enforces closed-agent Phase B check, unconditionally creates symlink (non-fatal on failure), and publishes alias inside FS_MOVE_FENCE_KEY iff symlink succeeded", () =>
    withTempDir(async (dir) => {
      // Case 1: leaveSymlinkOnGraduate = false, scheduledExecution = true -> STILL creates symlink & publishes alias inside FS_MOVE_FENCE_KEY!
      const f1 = makeSchedulerFixture({ tempDir: dir, leaveSymlinkOnGraduate: false });
      try {
        f1.host.projects = [makeProject("p1", SRC)];
        f1.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f1.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
        f1.host.onArchiveHook = () => {
          f1.host.agents[0] = makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "closed" });
        };

        await f1.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f1.scheduler.tick();
        assert.equal(f1.scheduler.getSummary(SRC)?.status, "settling");
        f1.nowMs += 1_500;
        await f1.scheduler.tick();

        assert.equal(f1.scheduler.getSummary(SRC), null);
        assert.ok(f1.git.calls.includes(`worktree-prune ${SRC}`));
        assert.equal((await f1.fs.lstatEntry(SRC))?.isSymlink, true);
        assert.deepEqual(f1.aliases, [{ sourcePath: SRC, targetPath: DST }]);
      } finally {
        await f1.close();
      }

      // Case 2: symlink creation fails -> non-fatal symlinkWarning, graduate succeeds, alias is NOT published!
      await withTempDir(async (dir2) => {
        const f2 = makeSchedulerFixture({ tempDir: dir2, leaveSymlinkOnGraduate: true });
        try {
          f2.fs.failSymlink = true;
          f2.host.projects = [makeProject("p1", SRC)];
          f2.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
          await f2.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
          await f2.scheduler.tick();
          f2.nowMs += 1_500;
          await f2.scheduler.tick();

          assert.equal(f2.scheduler.getSummary(SRC), null);
          assert.equal(await f2.fs.exists(DST), true);
          assert.equal(f2.aliases.length, 0, "alias must NOT be published when symlink failed");
        } finally {
          await f2.close();
        }
      });

      // Case 3: Phase B sees an unclosed agent -> aborts back to "armed" without moving!
      await withTempDir(async (dir3) => {
        const f3 = makeSchedulerFixture({ tempDir: dir3 });
        try {
          f3.host.projects = [makeProject("p1", SRC)];
          f3.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
          f3.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
          await f3.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
          await f3.scheduler.tick();
          f3.nowMs += 1_500;
          await f3.scheduler.tick();

          assert.equal(f3.scheduler.getSummary(SRC)?.status, "armed");
          assert.equal(await f3.fs.exists(SRC), true);
          assert.equal(await f3.fs.exists(DST), false);
        } finally {
          await f3.close();
        }
      });
    }));
});

describe("AutoStow exclusion & manual mutation sync", () => {
  it("AutoStowService excludes active deferred intents via shouldSkipProject and pauses under STOW_FENCE_KEY if explicitly stowed", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC, activityAtMs: 1 })];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });

        const stow = new AutoStowService(
          {
            fs: f.fs,
            host: f.host,
            fenceLocks: f.stowFenceLocks,
            now: () => 999_999_999,
            shouldSkipProject: (projectId, rootPath) => f.scheduler.hasActiveIntentForProject(projectId, rootPath),
            onProjectStowedUnderFence: (projectId) => f.scheduler.onProjectStowedUnderFence(projectId),
          },
          { triesRoot: TRIES, idleThresholdMs: 3_600_000 },
        );

        const computed = await stow.computeCandidates();
        assert.equal(computed.candidates.length, 0, "AutoStow must skip project with active deferred graduate");

        // Manual cleanup stow pauses the active intent under continuous STOW_FENCE_KEY with ERR_STOWED!
        await f.lifecycle.cleanupEntries({ targetPaths: [SRC], mode: "stow" });
        const summary = f.scheduler.getSummary(SRC);
        assert.equal(summary?.status, "paused");
        assert.equal(summary?.pauseCode, "ERR_STOWED");
      } finally {
        await f.close();
      }
    }));

  it("manual rename cancels/pauses active intent via onManualMutationCommitted and preserves manual graduate leaveSymlinkOnGraduate=false", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir, leaveSymlinkOnGraduate: false });
      try {
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");

        // Manual rename triggers onManualMutationCommitted -> active intent removed/retired cleanly.
        const renamed = await f.lifecycle.renameEntry({ targetPath: SRC, newBasename: "2026-12-14-renamed" });
        assert.equal(f.scheduler.getSummary(SRC), null);

        // Manual graduate with leaveSymlinkOnGraduate = false preserves backward compatibility (no symlink).
        const res = await f.lifecycle.graduate({ sourcePath: renamed.newPath, targetName: "manual-dst" });
        assert.equal(res.symlinkPath, null);
        assert.equal(await f.fs.lexists(renamed.newPath), false);
      } finally {
        await f.close();
      }
    }));
});

describe("Round-2 post-review regression suite (B-A1)", () => {
  it("B-A1(a): fail-closed hook pausing during suspended tick lexists is never overwritten", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });

        const origLexists = f.fs.lexists.bind(f.fs);
        let injected = false;
        f.fs.lexists = async (targetPath: string) => {
          if (!injected && targetPath === DST) {
            injected = true;
            f.scheduler.onTerminalCreateBefore({ cwd: SRC, workspaceId: "ws1" });
          }
          return origLexists(targetPath);
        };

        await f.scheduler.tick();
        const summary = f.scheduler.getSummary(SRC);
        assert.equal(injected, true);
        assert.equal(summary?.status, "paused");
        assert.equal(summary?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");
        assert.ok(summary?.pauseReason?.includes("terminal.create.before"));
        assert.equal((await f.fs.lstatEntry(SRC))?.isDirectory, true);
        assert.equal(await f.fs.lexists(DST), false);
      } finally {
        await f.close();
      }
    }));

  it("B-A1(b): setup/terminal hook pausing during claiming stays paused (never reset to armed) and never moves directory", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");

        const origInspect = f.git.inspectLayout.bind(f.git);
        let pausedDuringClaim = false;
        f.git.inspectLayout = async (dirPath: string) => {
          if (!pausedDuringClaim && f.scheduler.getSummary(SRC)?.status === "claiming") {
            pausedDuringClaim = true;
            f.scheduler.onCommandRunBefore({ cwd: SRC, workspaceId: "ws1", purpose: "setup" });
          }
          return origInspect(dirPath);
        };

        f.nowMs += 1_500;
        await f.scheduler.tick();
        const summary = f.scheduler.getSummary(SRC);
        assert.equal(pausedDuringClaim, true);
        assert.equal(summary?.status, "paused");
        assert.equal(summary?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");
        assert.ok(summary?.pauseReason?.includes("command.run.before (setup)"));
        assert.equal((await f.fs.lstatEntry(SRC))?.isDirectory, true);
        assert.equal(await f.fs.lexists(DST), false);
      } finally {
        await f.close();
      }
    }));
});

describe("Round-2 post-review regression suite (B-A2, B-A3)", () => {
  it("B-A2: turn/activity event injected during leaf-fence lstatEntry aborts before moveDirectoryPort runs", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
        f.host.onArchiveHook = () => {
          f.host.agents[0] = makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "closed" });
        };
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");

        const origLstat = f.fs.lstatEntry.bind(f.fs);
        let injectedUnderFence = false;
        f.fs.lstatEntry = async (targetPath: string) => {
          if (!injectedUnderFence && targetPath === SRC && f.fsMoveFenceLocks.isLocked(FS_MOVE_FENCE_KEY)) {
            injectedUnderFence = true;
            f.scheduler.onActivityHint({ agentId: "ag1", cwd: SRC, resetSettle: true });
          }
          return origLstat(targetPath);
        };

        f.nowMs += 1_500;
        await f.scheduler.tick();
        assert.equal(injectedUnderFence, true);
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
        assert.equal((await f.fs.lstatEntry(SRC))?.isDirectory, true);
        assert.equal(await f.fs.lexists(DST), false);
      } finally {
        await f.close();
      }
    }));

  it("B-A3: EACCES on fs.rename transitions moving -> paused (ERR_MOVE_FAILED), persists paused, and cancel() returns canceled: true", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
        f.host.onArchiveHook = () => {
          f.host.agents[0] = makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "closed" });
        };
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();

        f.fs.rename = async () => {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        };

        f.nowMs += 1_500;
        await f.scheduler.tick();
        const summary = f.scheduler.getSummary(SRC);
        assert.equal(summary?.status, "paused");
        assert.equal(summary?.pauseReason, "ERR_MOVE_FAILED");
        assert.equal(summary?.pauseCode, "ERR_MOVE_FAILED");

        const persisted = JSON.parse(await fs.readFile(f.statePath, "utf8")) as { intents: PersistedDeferredIntent[] };
        assert.equal(persisted.intents.length, 1);
        assert.equal(persisted.intents[0]?.status, "paused");
        assert.equal(persisted.intents[0]?.pauseReason, "ERR_MOVE_FAILED");

        const canceled = await f.scheduler.cancel({ sourcePath: SRC });
        assert.deepEqual(canceled, { canceled: true, sourcePath: SRC });
        assert.equal(f.scheduler.getSummary(SRC), null);
      } finally {
        await f.close();
      }
    }));
});

describe("Round-2 post-review regression suite (B-A4, B-A5)", () => {
  it("B-A4: concurrent cancel() while startup reconciliation is suspended on lstatEntry waits and cancels the restored intent", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        const srcId = normalizeNodeIdentity(await f.fs.lstatEntry(SRC));
        await fs.writeFile(
          f.statePath,
          JSON.stringify({
            version: 1,
            intents: [
              {
                id: "restored-1",
                sourcePath: SRC,
                targetName: "exp",
                targetPath: DST,
                expectedIno: srcId.ino,
                expectedDeviceId: srcId.deviceId,
                status: "armed",
                createdAtMs: 1_000,
                updatedAtMs: 1_000,
                quietSinceMs: null,
                pauseReason: null,
                pauseCode: null,
                blockingReasons: [],
              },
            ],
            pendingRecoveryOpens: [],
            graduatedAliases: [],
          }),
        );

        let enteredLstat!: () => void;
        let releaseLstat!: () => void;
        const lstatEntered = new Promise<void>((r) => { enteredLstat = r; });
        const lstatGate = new Promise<void>((r) => { releaseLstat = r; });
        const origLstat = f.fs.lstatEntry.bind(f.fs);
        let heldOnce = false;
        f.fs.lstatEntry = async (targetPath: string) => {
          if (!heldOnce && targetPath === SRC) {
            heldOnce = true;
            enteredLstat();
            await lstatGate;
          }
          return origLstat(targetPath);
        };

        const recPromise = f.scheduler.reconcileOnStartup();
        await lstatEntered;
        const cancelPromise = f.scheduler.cancel({ sourcePath: SRC });
        releaseLstat();

        const [cancelRes] = await Promise.all([cancelPromise, recPromise]);
        assert.deepEqual(cancelRes, { canceled: true, sourcePath: SRC });
        assert.equal(f.scheduler.getSummary(SRC), null);
        const persisted = JSON.parse(await fs.readFile(f.statePath, "utf8")) as { intents: unknown[] };
        assert.equal(persisted.intents.length, 0);
      } finally {
        await f.close();
      }
    }));
});

describe("Round-2 post-review regression suite (B-A5)", () => {
  it("B-A5(a): archived-detached intermediary with persisted event edge keeps live running grandchild in closure and blocks graduation", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.fs.addDir("/r/wt/grandchild");
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
          makeAgent({ agentId: "ag-grandchild", workspaceId: null, cwd: "/r/wt/grandchild", status: "running", parentAgentId: "ag-mid" }),
        ];
        f.host.archivedLineageRecords = [
          { agentId: "ag-mid", parentAgentId: null, workspaceId: null, cwd: "/r/wt/mid", createdAtMs: 5_000, hasUnresolvedLocalParent: false },
        ];
        const snapshot = await f.host.observe();
        const resolved = await resolveSnapshotPaths(f.fs, snapshot, [SRC]);
        const ext = collectExtendedSessionClosure({
          snapshot,
          anchors: [SRC],
          resolved,
          archivedLineage: f.host.archivedLineageRecords,
          eventParentEdges: new Map([["ag-mid", "ag-parent"]]),
        });
        assert.ok(ext.allAgents.some((a) => a.agentId === "ag-grandchild"), "grandchild must be in ext.allAgents");

        // Through scheduler: verify verified edge via agent.open.before labels blocks graduation while grandchild runs.
        await f.scheduler.onAgentOpenBefore(
          {
            agentId: "ag-mid",
            cwd: "/r/wt/mid",
            reason: "create",
            purpose: "history",
            labels: { "paseo.parent-agent-id": "ag-parent" },
          },
          { supportsV20: true },
        );
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
        assert.ok(f.scheduler.getSummary(SRC)?.blockingReasons.some((r) => r.includes("ag-grandchild")));
      } finally {
        await f.close();
      }
    }));

  it("B-A5(b): unverified PluginHookAgent event edge blocks readiness until verified against selfServerId", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
        ];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });

        // Stage unverified event edge (agent not yet in observe() / archivedLineage).
        f.scheduler.onActivityHint({ agentId: "ag-maybe-child", parentAgentId: "ag-parent" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
        assert.ok(f.scheduler.getSummary(SRC)?.blockingReasons.some((r) => r.includes("ag-maybe-child")));

        // Once observe() reports ag-maybe-child with hasForeignParent: true (verified foreign),
        // unverified edge is pruned and readiness transitions to settling!
        f.host.agents.push(
          makeAgent({
            agentId: "ag-maybe-child",
            workspaceId: null,
            cwd: "/r/other",
            status: "running",
            parentAgentId: null,
            hasForeignParent: true,
            hasUnresolvedLocalParent: false,
          }),
        );
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");
      } finally {
        await f.close();
      }
    }));
});

describe("Round-2 post-review regression suite (B-B1)", () => {
  it("B-B1: post-move lstatEntry failure and deferred-graduates.json EISDIR never fail manual graduate() or skip opening destination", () =>
    withTempDir(async (dir) => {
      // Case (a): post-move lstatEntry(DST) throws EIO -> manual graduate() still succeeds & opens DST!
      const f1 = makeSchedulerFixture({ tempDir: dir });
      try {
        const origLstat = f1.fs.lstatEntry.bind(f1.fs);
        let movedSeen = false;
        const origRename = f1.fs.rename.bind(f1.fs);
        f1.fs.rename = async (oldPath: string, newPath: string) => {
          await origRename(oldPath, newPath);
          movedSeen = true;
        };
        f1.fs.lstatEntry = async (targetPath: string) => {
          if (movedSeen && targetPath === DST) {
            throw Object.assign(new Error("EIO: post-move lstat error"), { code: "EIO" });
          }
          return origLstat(targetPath);
        };

        const res = await f1.lifecycle.graduate({ sourcePath: SRC, targetName: "exp" });
        assert.equal(res.newPath, DST);
        assert.equal(res.openWarning, null);
        assert.ok(res.workspaceId !== null);
        assert.ok(f1.host.calls.includes(`open ${DST}`));
      } finally {
        await f1.close();
      }

      // Case (b): deferred-graduates.json replaced by a directory (EISDIR) -> manual graduate() still succeeds & opens DST!
      await withTempDir(async (dir2) => {
        const f2 = makeSchedulerFixture({ tempDir: dir2 });
        try {
          await f2.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
          await fs.rm(f2.statePath, { force: true });
          await fs.mkdir(f2.statePath);

          const res = await f2.lifecycle.graduate({ sourcePath: SRC, targetName: "exp" });
          assert.equal(res.newPath, DST);
          assert.equal(res.openWarning, null);
          assert.ok(res.workspaceId !== null);
          assert.ok(f2.host.calls.includes(`open ${DST}`));
        } finally {
          await f2.close();
        }
      });
    }));
});

describe("D1 regressions: zero-microtask claim guard, EISDIR claim write & short turn during claim", () => {
  it("D1(a): synchronous pause delivered during claiming emission is never overwritten by claim or failure handler", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();

        const origState = f.statePath;
        const f2 = makeSchedulerFixture({
          tempDir: dir,
          statePath: origState,
          writeState: async (_p, data) => {
            if (data.intents.some((i) => i.status === "claiming")) {
              f2.scheduler.onTerminalCreateBefore({ cwd: SRC, workspaceId: "ws1" });
            }
          },
        });
        try {
          f2.host.projects = [makeProject("p1", SRC)];
          f2.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
          f2.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
          await f2.scheduler.reconcileOnStartup();
          await f2.scheduler.tick();
          f2.nowMs += 1_500;
          await f2.scheduler.tick();
          assert.equal(f2.scheduler.getSummary(SRC)?.status, "paused");
          assert.equal(await f2.fs.lexists(DST), false);
        } finally {
          await f2.close();
        }
      } finally {
        await f.close();
      }
    }));

  it("D1(b): EISDIR during claiming persistence pauses cleanly without unhandled rejection or stuck claiming", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");

        await fs.rm(f.statePath, { force: true });
        await fs.mkdir(f.statePath);
        f.nowMs += 1_500;
        await f.scheduler.tick();
        const summary = f.scheduler.getSummary(SRC);
        assert.equal(summary?.status, "paused");
        assert.equal(summary?.pauseCode, "ERR_MOVE_FAILED");
        assert.equal(await f.fs.lexists(DST), false);
      } finally {
        await f.close();
      }
    }));

  it("D1(c): short turn starting and finishing during suspended claiming write aborts claim via lastActivitySeqBefore", () =>
    withTempDir(async (dir) => {
      let ranShortTurn = false;
      const f = makeSchedulerFixture({
        tempDir: dir,
        writeState: async (_p, data) => {
          if (!ranShortTurn && data.intents.some((i) => i.status === "claiming")) {
            ranShortTurn = true;
            const tok = f.scheduler.onAgentCreateBefore({ cwd: SRC, workspaceId: "ws1" }).token;
            await f.scheduler.onAgentOpenBefore(
              { agentId: "ag-short", cwd: SRC, workspaceId: "ws1", reason: "create", purpose: "interactive", env: { PASEO_TRY_CREATE_SEQ: tok } },
              { supportsV20: true },
            );
            f.scheduler.onAgentCreateAfter({ agent: { id: "ag-short", cwd: SRC, workspaceId: "ws1" } });
          }
        },
      });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [makeAgent({ agentId: "ag1", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" })];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");

        f.nowMs += 1_500;
        await f.scheduler.tick();
        assert.equal(ranShortTurn, true);
        assert.equal(f.scheduler.pendingAgentCreateCount, 0);
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
        assert.equal(await f.fs.lexists(DST), false);
      } finally {
        await f.close();
      }
    }));
});

describe("D2 regressions: tree membership & external descendant tracking", () => {
  it("D2(a): ID-only external descendant turn during leaf-fence lexists aborts graduation before fs.rename", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.fs.addDir("/r/wt/child");
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
          makeAgent({ agentId: "ag-child", workspaceId: null, cwd: "/r/wt/child", status: "closed", parentAgentId: "ag-parent" }),
        ];
        f.host.onArchiveHook = () => {
          f.host.agents[0] = makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "closed" });
        };
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");

        const origLexists = f.fs.lexists.bind(f.fs);
        let injected = false;
        f.fs.lexists = async (targetPath: string) => {
          if (!injected && targetPath === DST && f.fsMoveFenceLocks.isLocked(FS_MOVE_FENCE_KEY)) {
            injected = true;
            f.scheduler.onActivityHint({ agentId: "ag-child", resetSettle: true });
          }
          return origLexists(targetPath);
        };

        f.nowMs += 1_500;
        await f.scheduler.tick();
        assert.equal(injected, true);
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
        assert.equal(await f.fs.lexists(DST), false);
      } finally {
        await f.close();
      }
    }));

  it("D2(b): worktree.create.* -> workspace.create.after without parentWorkspaceId tracks new workspace & blocks agent create", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.fs.addDir("/r/wt/sub");
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });

        f.scheduler.onWorktreeCreateBefore({ path: "/r/wt/sub", sourceCheckout: SRC, repoRoot: SRC });
        f.scheduler.onWorktreeCreateAfter({ worktree: { path: "/r/wt/sub", sourceCheckout: SRC } });
        f.host.workspaces.push(makeWorkspace({ workspaceId: "ws-wt", projectId: "p-wt", cwd: "/r/wt/sub" }));
        f.scheduler.onWorkspaceCreateAfter({ workspace: { id: "ws-wt", cwd: "/r/wt/sub", projectId: "p-wt" } });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
        assert.equal(f.scheduler.getIntentTreeSnapshot(SRC)?.knownTreeWorkspaceIds.includes("ws-wt"), true);

        // ID-only agent admission targeting ws-wt (with empty cwd) matches via knownTreeWorkspaceIds and blocks even after ws-wt closes!
        const created = f.scheduler.onAgentCreateBefore({ workspaceId: "ws-wt" });
        f.host.workspaces = f.host.workspaces.filter((w) => w.workspaceId !== "ws-wt");
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");

        await f.scheduler.onAgentOpenBefore(
          { agentId: "ag-wt", workspaceId: "ws-wt", reason: "create", purpose: "interactive", env: { PASEO_TRY_CREATE_SEQ: created.token } },
          { supportsV20: true },
        );
        f.scheduler.onAgentCreateAfter({ agent: { id: "ag-wt", workspaceId: "ws-wt" } });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");
      } finally {
        await f.close();
      }
    }));
});

describe("D3 regressions: ENOENT-only readStateFile & EISDIR timer resilience", () => {
  it("readStateFile returns empty only on ENOENT and rejects EISDIR, malformed JSON, and invalid envelopes", () =>
    withTempDir(async (dir) => {
      const missing = await readStateFile(join(dir, "missing.json"));
      assert.deepEqual(missing.intents, []);
      const dirPath = join(dir, "as-dir");
      await fs.mkdir(dirPath);
      await assert.rejects(readStateFile(dirPath));

      const badPayloads = ["{bad-json", "null", "[]", '{"intents":"no","pendingRecoveryOpens":[],"graduatedAliases":[]}', '{"intents":[],"pendingRecoveryOpens":[],"graduatedAliases":[],"verifiedLineageEdges":[]}'];
      for (let i = 0; i < badPayloads.length; i += 1) {
        const p = join(dir, `bad-${i}.json`);
        await fs.writeFile(p, badPayloads[i]!);
        await assert.rejects(readStateFile(p), /Invalid deferred-graduates state envelope/);
      }
    }));

  it("one-time EISDIR read failure preserves existing state file and never crashes background timer or wake", () =>
    withTempDir(async (dir) => {
      const statePath = join(dir, "state.json");
      const backupPath = join(dir, "state.json.bak");
      const f = makeSchedulerFixture({ tempDir: dir, statePath, pollIntervalMs: 15 });
      try {
        const srcId = normalizeNodeIdentity(await f.fs.lstatEntry(SRC));
        await fs.writeFile(
          backupPath,
          JSON.stringify({
            version: 1,
            intents: [baseReconcileIntent({ expectedIno: srcId.ino, expectedDeviceId: srcId.deviceId })],
            pendingRecoveryOpens: [],
            graduatedAliases: [],
            verifiedLineageEdges: {},
          }),
        );
        await fs.mkdir(statePath);
        f.scheduler.onActivityHint({ cwd: SRC, wake: true });
        await new Promise((r) => setTimeout(r, 40));

        await fs.rm(statePath, { recursive: true, force: true });
        await fs.rename(backupPath, statePath);
        await f.scheduler.reconcileOnStartup();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
      } finally {
        await f.close();
      }
    }));
});

describe("D3 regressions: R-S1, R-S2 & R-S3 pre-reconcile FIFO replay", () => {
  it("R-S1: unlink_alias -> recreate -> manual graduate while statePath fails retains new alias on first persisted write", () =>
    withTempDir(async (dir) => {
      const statePath = join(dir, "state.json");
      const savedPath = join(dir, "state.saved.json");
      const f = makeSchedulerFixture({ tempDir: dir, statePath, leaveSymlinkOnGraduate: true });
      try {
        await f.fs.removeRecursive(SRC);
        f.fs.addDir("/r/code/old");
        f.fs.addSymlink(SRC, "/r/code/old");
        await fs.writeFile(
          savedPath,
          JSON.stringify({ version: 1, intents: [], pendingRecoveryOpens: [], graduatedAliases: [{ sourcePath: SRC, targetPath: "/r/code/old", graduatedAtMs: 1 }] }),
        );
        await fs.mkdir(statePath);

        const unlinked = await f.lifecycle.cleanupEntries({ targetPaths: [SRC], mode: "unlink_alias" });
        assert.equal(unlinked.processed[0]?.outcome, "unlinked");
        f.fs.addDir(SRC);
        const grad = await f.lifecycle.graduate({ sourcePath: SRC, targetName: "exp" });
        assert.equal(grad.newPath, DST);

        await fs.rm(statePath, { recursive: true, force: true });
        await fs.rename(savedPath, statePath);
        await f.scheduler.reconcileOnStartup();

        assert.equal(await f.scheduler.resolveGraduatedTarget(SRC), DST);
        const persisted = JSON.parse(await fs.readFile(statePath, "utf8")) as { graduatedAliases: PersistedGraduatedAlias[] };
        assert.equal(persisted.graduatedAliases.length, 1);
        assert.equal(persisted.graduatedAliases[0]?.targetPath, DST);
      } finally {
        await f.close();
      }
    }));

  it("R-S2 & R-S3: FIFO replay preserves pause order across mixed worktree admission pause + command.run.before", () =>
    withTempDir(async (dir) => {
      const runCase = async (name: string, inject: (f: ReturnType<typeof makeSchedulerFixture>) => void, expectedReasonSub: string) => {
        const sub = join(dir, name);
        await fs.mkdir(sub, { recursive: true });
        const statePath = join(sub, "state.json");
        const savedPath = join(sub, "state.saved.json");
        const f = makeSchedulerFixture({ tempDir: sub, statePath });
        try {
          const srcId = normalizeNodeIdentity(await f.fs.lstatEntry(SRC));
          await fs.writeFile(
            savedPath,
            JSON.stringify({ version: 1, intents: [baseReconcileIntent({ expectedIno: srcId.ino, expectedDeviceId: srcId.deviceId })], pendingRecoveryOpens: [], graduatedAliases: [] }),
          );
          await fs.mkdir(statePath);
          inject(f);
          await fs.rm(statePath, { recursive: true, force: true });
          await fs.rename(savedPath, statePath);
          await f.scheduler.tick();
          const summary = f.scheduler.getSummary(SRC);
          assert.equal(summary?.status, "paused");
          assert.equal(summary?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");
          assert.ok(summary?.pauseReason?.includes(expectedReasonSub), `expected ${expectedReasonSub}, got ${summary?.pauseReason}`);
          const persisted = JSON.parse(await fs.readFile(statePath, "utf8")) as { intents: PersistedDeferredIntent[] };
          assert.equal(persisted.intents[0]?.status, "paused");
          assert.ok(persisted.intents[0]?.pauseReason?.includes(expectedReasonSub));
        } finally {
          await f.close();
        }
      };

      await runCase("rs2", (f) => {
        f.scheduler.onCommandRunBefore({ cwd: SRC, purpose: "script" });
      }, "command.run.before (script)");

      await runCase("rs3", (f) => {
        f.scheduler.onWorktreeCreateAfter({ worktree: { path: "/r/wt/ambig", sourceCheckout: SRC } });
        f.scheduler.onCommandRunBefore({ cwd: SRC, purpose: "script" });
      }, "ambiguous worktree.create.after correlation");
    }));
});

describe("D4 regressions: R-L1, R-L2, R-L3 & verifiedLineageEdges restart durability", () => {
  it("R-L1 & R-L2: empty-label hook preservation promotes under complete same-host observation & archived parent enters closure", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
          makeAgent({ agentId: "ag-child", workspaceId: null, cwd: "/r/wt/ext", status: "running", parentAgentId: null, hasForeignParent: false, hasUnresolvedLocalParent: false }),
        ];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });

        // R-L1: real onAgentCreateAfter + onAgentOpenBefore with labels: {} preserves & promotes staged edge!
        f.scheduler.onAgentCreateAfter({ agent: { id: "ag-child", cwd: "/r/wt/ext", parentAgentId: "ag-parent", labels: {} } });
        await f.scheduler.onAgentOpenBefore({ agentId: "ag-child", cwd: "/r/wt/ext", reason: "create", purpose: "history", labels: {} }, { supportsV20: true });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
        const persisted = JSON.parse(await fs.readFile(f.statePath, "utf8")) as { verifiedLineageEdges: Record<string, string> };
        assert.equal(persisted.verifiedLineageEdges["ag-child"], "ag-parent");

        // R-L2: post-boot parentless local observation followed by archived local-parent evidence enters closure and blocks!
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
          makeAgent({ agentId: "ag-child2", workspaceId: null, cwd: "/r/wt/ext2", status: "running", parentAgentId: null, hasForeignParent: false, hasUnresolvedLocalParent: false, createdAtMs: 20_000 }),
        ];
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");
        f.host.archivedLineageRecords = [
          { agentId: "ag-child2", parentAgentId: "ag-parent", hasForeignParent: false, hasUnresolvedLocalParent: false, cwd: "/r/wt/ext2", workspaceId: null, createdAtMs: 20_000 },
        ];
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
      } finally {
        await f.close();
      }
    }));

  it("R-L3 & restart durability: Phase B foreign proof prunes verified edge and verifiedLineageEdges survive restart", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
          makeAgent({ agentId: "ag-flip", workspaceId: null, cwd: "/r/wt/flip", status: "closed", parentAgentId: "ag-parent" }),
        ];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");

        // Restart durability check with fresh scheduler reading same statePath:
        const fRestart = makeSchedulerFixture({ tempDir: dir, statePath: f.statePath });
        try {
          fRestart.fs.addDir("/r/wt/flip");
          fRestart.host.projects = [makeProject("p1", SRC)];
          fRestart.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
          fRestart.host.agents = [
            makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
            makeAgent({ agentId: "ag-flip", workspaceId: null, cwd: "/r/wt/flip", status: "running", parentAgentId: null }),
          ];
          await fRestart.scheduler.reconcileOnStartup();
          await fRestart.scheduler.tick();
          assert.equal(fRestart.scheduler.getSummary(SRC)?.status, "armed", "persisted verifiedLineageEdges must block across restart");
        } finally {
          await fRestart.close();
        }

        // Phase B reports hasForeignParent: true for ag-flip -> removes from knownTreeAgentIds & persisted verifiedLineageEdges!
        f.host.onArchiveHook = () => {
          f.host.agents[0] = makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "closed" });
          f.host.agents[1] = makeAgent({ agentId: "ag-flip", workspaceId: null, cwd: "/r/wt/flip", status: "running", parentAgentId: null, hasForeignParent: true });
        };
        f.nowMs += 1_500;
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC), null);
        const persisted = JSON.parse(await fs.readFile(f.statePath, "utf8")) as { verifiedLineageEdges: Record<string, string> };
        assert.equal(persisted.verifiedLineageEdges["ag-flip"], undefined);
      } finally {
        await f.close();
      }
    }));
});

describe("D4 regressions: R-L4(a)/(b) null-guarded staged server IDs & incomplete observation", () => {
  it("R-L4(a): foreign staged server ID survives intervening null-ID observation and resolves foreign once selfServerId arrives", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.selfServerId = null;
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
          makeAgent({ agentId: "ag-foreign", workspaceId: null, cwd: "/r/wt/f", status: "running", parentAgentId: null }),
        ];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.onAgentOpenBefore(
          { agentId: "ag-foreign", cwd: "/r/wt/f", reason: "create", purpose: "history", labels: { "paseo.parent-agent-id": "ag-parent", "paseo.parent-server-id": "srv-foreign" } },
          { supportsV20: true },
        );
        // Intervening null-ID observation keeps staged edge fail-closed in unverifiedEdges!
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
        const mid = JSON.parse(await fs.readFile(f.statePath, "utf8")) as { verifiedLineageEdges: Record<string, string> };
        assert.equal(mid.verifiedLineageEdges["ag-foreign"], undefined);

        // Now selfServerId arrives -> resolves as foreignChildIds, never persists, allows settling!
        f.host.selfServerId = "srv-local";
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");
        const fin = JSON.parse(await fs.readFile(f.statePath, "utf8")) as { verifiedLineageEdges: Record<string, string> };
        assert.equal(fin.verifiedLineageEdges["ag-foreign"], undefined);
      } finally {
        await f.close();
      }
    }));

  it("R-L4(b): local staged server ID survives null-ID observation, promotes & persists on selfServerId, and incomplete obs never promotes", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.selfServerId = null;
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
          makeAgent({ agentId: "ag-local", workspaceId: null, cwd: "/r/wt/loc", status: "running", parentAgentId: null }),
        ];
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.onAgentOpenBefore(
          { agentId: "ag-local", cwd: "/r/wt/loc", reason: "create", purpose: "history", labels: { "paseo.parent-agent-id": "ag-parent", "paseo.parent-server-id": "srv-local" } },
          { supportsV20: true },
        );
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");

        // Now selfServerId arrives with empty labels on running child -> promotes, persists, and keeps blocking!
        f.host.selfServerId = "srv-local";
        await f.scheduler.onAgentOpenBefore({ agentId: "ag-local", cwd: "/r/wt/loc", reason: "create", purpose: "history", labels: {} }, { supportsV20: true });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");
        await f.scheduler.flushPersistence();
        const persisted = JSON.parse(await fs.readFile(f.statePath, "utf8")) as { verifiedLineageEdges: Record<string, string> };
        assert.equal(persisted.verifiedLineageEdges["ag-local"], "ag-parent");

        // Incomplete observation must NOT prematurely promote an unscoped empty-label staged edge:
        const tracker = new EventLineageTracker();
        tracker.stageHookParentEdge("ag-inc", "ag-parent");
        tracker.applyVerifiedLabels("ag-inc", {});
        tracker.reconcileObservation(
          { observationComplete: false, observedAtMs: 0, projects: [], workspaces: [], agents: [makeAgent({ agentId: "ag-inc", cwd: "/r/wt/inc" })], errors: ["partial"] },
          undefined,
        );
        assert.equal(tracker.verifiedEdges.has("ag-inc"), false);
        assert.equal(tracker.unverifiedEdges.get("ag-inc"), "ag-parent");
      } finally {
        await f.close();
      }
    }));
});

describe("D5 regressions: EISDIR token strip, fenced unlink_alias & strict target realpath", () => {
  it("D5(a): onAgentOpenBefore strips PASEO_TRY_CREATE_SEQ under EISDIR without calling #ensureReconciled", () =>
    withTempDir(async (dir) => {
      const statePath = join(dir, "state.json");
      await fs.mkdir(statePath);
      const f = makeSchedulerFixture({ tempDir: dir, statePath });
      try {
        const created = f.scheduler.onAgentCreateBefore({ cwd: SRC, workspaceId: "ws1" });
        const patch = await f.scheduler.onAgentOpenBefore(
          { agentId: "ag1", cwd: SRC, workspaceId: "ws1", reason: "create", purpose: "interactive", env: { KEEP: "1", PASEO_TRY_CREATE_SEQ: created.token } },
          { supportsV20: true, alreadyFenced: true },
        );
        assert.ok(patch?.env);
        assert.equal("PASEO_TRY_CREATE_SEQ" in patch.env, false);
        assert.equal(patch.env.KEEP, "1");
      } finally {
        await f.close();
      }
    }));

  it("D5(b): post-unlink unregisterProjectKeepFiles EIO still returns unlinked with alias purged & concurrent open sees null", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir, leaveSymlinkOnGraduate: true });
      try {
        await f.scheduler.ensureReady();
        const grad = await f.lifecycle.graduate({ sourcePath: SRC, targetName: "exp" });
        assert.equal(grad.symlinkPath, SRC);
        assert.equal(f.scheduler.hasPersistedAliasEntry(SRC), true);
        f.host.projects = [makeProject("p-shell", SRC)];
        f.host.unregisterProjectKeepFiles = async () => {
          throw Object.assign(new Error("EIO: unregister failed"), { code: "EIO" });
        };

        const origUnlink = f.fs.unlink.bind(f.fs);
        let aliasPresentAtFenceHandoff: boolean | null = null;
        let handoffDone: Promise<void> | null = null;
        f.fs.unlink = async (targetPath: string) => {
          await origUnlink(targetPath);
          f.fs.addDir(SRC);
          handoffDone = f.fsMoveFenceLocks.runExclusive([FS_MOVE_FENCE_KEY], async () => {
            aliasPresentAtFenceHandoff = f.scheduler.hasPersistedAliasEntry(SRC);
          });
        };

        const res = await f.lifecycle.cleanupEntries({ targetPaths: [SRC], mode: "unlink_alias" });
        assert.equal(res.processed[0]?.outcome, "unlinked");
        assert.equal(res.blocked.length, 0);
        await handoffDone;
        assert.equal(aliasPresentAtFenceHandoff, false);
        assert.equal(f.scheduler.hasPersistedAliasEntry(SRC), false);
        assert.equal(await f.scheduler.resolveGraduatedTarget(SRC), null);
        const openPatch = await f.scheduler.onAgentOpenBefore(
          { agentId: "ag-after", cwd: SRC, reason: "resume", purpose: "interactive", env: { BASE: "1" } },
          { supportsV20: true },
        );
        assert.equal(openPatch, undefined);
      } finally {
        await f.close();
      }
    }));

  it("D5(c): verifyGraduatedAliasOnDisk returns null and prunes when target disappears between realpath(source) and realpath(target)", async () => {
    const memFs = new MemoryFs();
    memFs.addDir(TRIES);
    memFs.addDir(CODE);
    memFs.addDir(DST);
    memFs.addSymlink(SRC, DST);
    const aliases = new Map<string, PersistedGraduatedAlias>([[SRC, { sourcePath: SRC, targetPath: DST, graduatedAtMs: 1 }]]);
    const origRealpath = memFs.realpath.bind(memFs);
    memFs.realpath = async (targetPath: string) => {
      const res = await origRealpath(targetPath);
      if (targetPath === SRC) await memFs.removeRecursive(DST);
      return res;
    };
    let pruned = false;
    const verified = await verifyGraduatedAliasOnDisk({ aliases, fs: memFs, cwd: SRC, onPruned: () => { pruned = true; } });
    assert.equal(verified, null);
    assert.equal(pruned, true);
    assert.equal(aliases.has(SRC), false);
  });
});

describe("D5(d) regression: synchronous manual mutation notification under FS_MOVE_FENCE_KEY", () => {
  it("async onManualMutationCommitted returning a never-resolving or rejecting Promise never blocks FS_MOVE_FENCE_KEY", async () => {
    const memFs = new MemoryFs();
    memFs.addDir(TRIES);
    memFs.addDir(CODE);
    memFs.addDir(SRC);
    const git = new FakeGit(memFs);
    const host = new FakeHost();
    const fsMoveFenceLocks = new AsyncLockRegistry();
    const seenKinds: string[] = [];
    const lifecycle = new LifecycleService(
      {
        fs: memFs,
        git,
        host,
        fsMoveFenceLocks,
        onManualMutationCommitted: ((ev: { readonly kind: string }) => {
          seenKinds.push(ev.kind);
          if (ev.kind === "graduate") return Promise.reject(new Error("async callback rejected"));
          return new Promise<void>(() => {});
        }) as unknown as (event: {
          readonly kind: "graduate" | "rename" | "stow" | "unlinked" | "unlink_alias" | "trash" | "hard_delete";
          readonly sourcePath: string;
        }) => void,
      },
      { triesRoot: TRIES, codeRoot: CODE, extraCodeRoots: [], trashRoot: TRASH, autoGitInit: false, leaveSymlinkOnGraduate: true },
    );
    const grad = await lifecycle.graduate({ sourcePath: SRC, targetName: "exp" });
    assert.equal(grad.symlinkPath, SRC);

    const origUnlink = memFs.unlink.bind(memFs);
    let nextFenceHolder: Promise<string> | null = null;
    memFs.unlink = async (targetPath: string) => {
      await origUnlink(targetPath);
      nextFenceHolder = fsMoveFenceLocks.runExclusive([FS_MOVE_FENCE_KEY], async () => "acquired");
    };

    const res = await lifecycle.cleanupEntries({ targetPaths: [SRC], mode: "unlink_alias" });
    assert.equal(res.processed[0]?.outcome, "unlinked");
    assert.equal(await nextFenceHolder, "acquired");
    assert.equal(fsMoveFenceLocks.isLocked(FS_MOVE_FENCE_KEY), false);
    assert.deepEqual(seenKinds, ["graduate", "unlinked"]);
  });
});

describe("D6 regressions: non-fatal post-move fs.touch EIO on manual and scheduled graduate", () => {
  it("D6: fs.touch EIO after move never fails destination open on manual or scheduled graduation", () =>
    withTempDir(async (dir) => {
      // Manual graduate
      const f1 = makeSchedulerFixture({ tempDir: join(dir, "manual") });
      try {
        f1.fs.touch = async () => { throw Object.assign(new Error("EIO: touch failed"), { code: "EIO" }); };
        const res = await f1.lifecycle.graduate({ sourcePath: SRC, targetName: "exp" });
        assert.equal(res.newPath, DST);
        assert.equal(res.openWarning, null);
        assert.ok(res.workspaceId !== null);
        assert.ok(f1.host.calls.includes(`open ${DST}`));
      } finally {
        await f1.close();
      }

      // Scheduled graduate
      const f2 = makeSchedulerFixture({ tempDir: join(dir, "scheduled") });
      try {
        f2.host.projects = [makeProject("p1", SRC)];
        f2.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f2.fs.touch = async () => { throw Object.assign(new Error("EIO: touch failed"), { code: "EIO" }); };
        await f2.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f2.scheduler.tick();
        f2.nowMs += 1_500;
        await f2.scheduler.tick();
        assert.equal(f2.scheduler.getSummary(SRC), null);
        assert.equal(f2.scheduler.pendingRecoveryOpenCount, 0);
        assert.ok(f2.host.calls.includes(`open ${DST}`));
      } finally {
        await f2.close();
      }
    }));
});

describe("D7(a-b) post-review regressions: history-open lineage tree & foreign path pruning", () => {
  it("D7(a): history agent.open.before expands knownTree via local parentAgentId during Phase B so terminal.create.before pauses before move", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC })];
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
        ];
        f.host.onArchiveHook = (wsId) => {
          for (const a of f.host.agents.filter((ag) => ag.workspaceId === wsId)) {
            f.host.archivedLineageRecords.push({
              agentId: a.agentId,
              workspaceId: a.workspaceId,
              cwd: a.cwd,
              parentAgentId: a.parentAgentId ?? null,
              hasUnresolvedLocalParent: false,
              createdAtMs: a.createdAtMs ?? null,
              isArchivedOnDisk: true,
            });
          }
          f.host.agents = f.host.agents.filter((a) => a.workspaceId !== wsId);
        };
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");

        let entered!: () => void;
        let release!: () => void;
        const enteredUnregister = new Promise<void>((r) => { entered = r; });
        const holdUnregister = new Promise<void>((r) => { release = r; });
        const origUnregister = f.host.unregisterProjectKeepFiles.bind(f.host);
        f.host.unregisterProjectKeepFiles = async (projectId: string) => {
          entered();
          await holdUnregister;
          await origUnregister(projectId);
        };

        f.nowMs += 1_500;
        const gradTick = f.scheduler.tick();
        await enteredUnregister;

        await f.scheduler.onAgentOpenBefore(
          { agentId: "ag-ext", workspaceId: "ws-ext", cwd: "/r/wt/ext", purpose: "history", labels: { "paseo.parent-agent-id": "ag-parent" } },
          { supportsV20: true },
        );
        f.scheduler.onTerminalCreateBefore({ workspaceId: "ws-ext", cwd: "/r/wt/ext" });
        release();
        await gradTick;

        assert.equal(f.scheduler.getSummary(SRC)?.status, "paused");
        assert.equal(f.scheduler.getSummary(SRC)?.pauseCode, "ERR_CONCURRENT_HOST_CHANGE");
        assert.equal(await f.fs.lexists(SRC), true);
        assert.equal(await f.fs.lexists(DST), false);
      } finally {
        await f.close();
      }
    }));
});

describe("D7(b) post-review regression: foreign path pruning", () => {
  it("D7(b): proving a staged external child foreign prunes speculative knownTreePaths & knownTreeWorkspaceIds so external command.run.before does not pause", () =>
    withTempDir(async (dir) => {
      const f = makeSchedulerFixture({ tempDir: dir });
      try {
        f.host.selfServerId = null;
        f.host.projects = [makeProject("p1", SRC)];
        f.host.workspaces = [
          makeWorkspace({ workspaceId: "ws1", projectId: "p1", cwd: SRC }),
          makeWorkspace({ workspaceId: "ws-foreign", projectId: "p-foreign", cwd: "/r/wt/foreign" }),
        ];
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
          makeAgent({ agentId: "ag-foreign", workspaceId: "ws-foreign", cwd: "/r/wt/foreign", status: "idle", parentAgentId: null }),
        ];
        f.host.onArchiveHook = (wsId) => {
          for (const a of f.host.agents.filter((ag) => ag.workspaceId === wsId)) {
            f.host.archivedLineageRecords.push({
              agentId: a.agentId,
              workspaceId: a.workspaceId,
              cwd: a.cwd,
              parentAgentId: a.parentAgentId ?? null,
              hasUnresolvedLocalParent: false,
              createdAtMs: a.createdAtMs ?? null,
              isArchivedOnDisk: true,
            });
          }
          f.host.agents = f.host.agents.filter((a) => a.workspaceId !== wsId);
        };
        await f.scheduler.schedule({ sourcePath: SRC, targetName: "exp" });

        f.scheduler.onAgentCreateAfter({
          agent: { id: "ag-foreign", cwd: "/r/wt/foreign", workspaceId: "ws-foreign", parentAgentId: "ag-parent" },
        });
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "armed");

        // Prove ag-foreign foreign via hasForeignParent.
        f.host.selfServerId = "srv-local";
        f.host.agents = [
          makeAgent({ agentId: "ag-parent", workspaceId: "ws1", cwd: SRC, status: "idle", requiresAttention: true, attentionReason: "finished" }),
          makeAgent({ agentId: "ag-foreign", workspaceId: "ws-foreign", cwd: "/r/wt/foreign", status: "idle", hasForeignParent: true }),
        ];
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");

        // External command at the pruned foreign path/workspace must NOT pause graduation.
        f.scheduler.onCommandRunBefore({ cwd: "/r/wt/foreign", workspaceId: "ws-foreign", purpose: "setup" });
        assert.equal(f.scheduler.getSummary(SRC)?.status, "settling");

        f.nowMs += 1_500;
        await f.scheduler.tick();
        assert.equal(f.scheduler.getSummary(SRC), null);
        assert.equal(await f.fs.lexists(DST), true);
      } finally {
        await f.close();
      }
    }));
});

describe("D7(c) post-review regression: pre-reconcile unlink_alias suppresses R1/R2 symlink recreation & pendingRecoveryOpens", () => {
  it("D7(c): pre-reconcile unlink_alias under EISDIR prevents R2 symlink recreation and clears pendingRecoveryOpens on startup reconcile", () =>
    withTempDir(async (dir) => {
      const statePath = join(dir, "state.json");
      const savedPath = join(dir, "state.saved.json");
      const f = makeSchedulerFixture({ tempDir: dir, statePath, leaveSymlinkOnGraduate: true });
      try {
        await f.fs.rename(SRC, DST);
        const dstId = normalizeNodeIdentity(await f.fs.lstatEntry(DST));
        f.fs.addSymlink(SRC, DST);
        await fs.writeFile(
          savedPath,
          JSON.stringify({
            version: 1,
            intents: [baseReconcileIntent({ status: "moving", expectedIno: dstId.ino, expectedDeviceId: dstId.deviceId })],
            pendingRecoveryOpens: [],
            graduatedAliases: [],
          }),
        );
        await fs.mkdir(statePath);

        const unlinked = await f.lifecycle.cleanupEntries({ targetPaths: [SRC], mode: "unlink_alias" });
        assert.equal(unlinked.processed[0]?.outcome, "unlinked");
        assert.equal(await f.fs.lexists(SRC), false);

        await fs.rm(statePath, { recursive: true, force: true });
        await fs.rename(savedPath, statePath);
        await f.scheduler.reconcileOnStartup();

        assert.equal(await f.fs.lexists(SRC), false);
        assert.equal(f.scheduler.hasPersistedAliasEntry(SRC), false);
        assert.equal(f.scheduler.getSummary(SRC), null);
        assert.equal(f.scheduler.pendingRecoveryOpenCount, 0);
        assert.equal(await f.fs.lexists(DST), true);
      } finally {
        await f.close();
      }
    }));

  it("D7(c2): pre-reconcile unlink_alias also purges persisted pendingRecoveryOpens overlapping sourcePath", () =>
    withTempDir(async (dir) => {
      const statePath = join(dir, "state.json");
      const savedPath = join(dir, "state.saved.json");
      const f = makeSchedulerFixture({ tempDir: dir, statePath, leaveSymlinkOnGraduate: true });
      try {
        await f.fs.rename(SRC, DST);
        const dstId = normalizeNodeIdentity(await f.fs.lstatEntry(DST));
        f.fs.addSymlink(SRC, DST);
        await fs.writeFile(
          savedPath,
          JSON.stringify({
            version: 1,
            intents: [],
            pendingRecoveryOpens: [
              { targetPath: DST, graduatedFromPath: SRC, expectedIno: dstId.ino, expectedDeviceId: dstId.deviceId, recordedAtMs: 1 },
            ],
            graduatedAliases: [{ sourcePath: SRC, targetPath: DST, graduatedAtMs: 1 }],
          }),
        );
        await fs.mkdir(statePath);
        const unlinked = await f.lifecycle.cleanupEntries({ targetPaths: [SRC], mode: "unlink_alias" });
        assert.equal(unlinked.processed[0]?.outcome, "unlinked");

        await fs.rm(statePath, { recursive: true, force: true });
        await fs.rename(savedPath, statePath);
        f.host.failOpen = true;
        await f.scheduler.reconcileOnStartup();

        assert.equal(f.scheduler.pendingRecoveryOpenCount, 0);
        assert.equal(f.scheduler.hasPersistedAliasEntry(SRC), false);
        assert.equal(f.host.calls.some((c) => c.startsWith("open ")), false);
      } finally {
        await f.close();
      }
    }));
});

describe("LB-03 spec_guard.py recursive stuttering & manifest schema validation", () => {
  it("LB-03: recursively detects state-changing helper calls in Next actions and rejects producer+producerCmd=null or empty requiredActions", () => {
    const pyScript = [
      "import importlib.util, json, pathlib, sys, tempfile",
      "sys.dont_write_bytecode = True",
      "spec = importlib.util.spec_from_file_location('sg', 'scripts/spec_guard.py')",
      "sg = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(sg)",
      "sample_tla = '''---- MODULE Sample ----",
      "VARIABLES gen, done",
      "vars == <<gen, done>>",
      "MaxGen == 2",
      "InvalidateContext == /\\\\ gen' = gen + 1 /\\\\ UNCHANGED <<done>>",
      "  HiddenAction == /\\\\ gen' = gen + 1 /\\\\ UNCHANGED <<done>>",
      "Apply(step) == step",
      "ApplyWithUnchanged(step) == /\\\\ step /\\\\ UNCHANGED vars",
      "SneakyIf == IF gen < MaxGen THEN InvalidateContext ELSE UNCHANGED vars",
      "SneakyOr == \\\\/ InvalidateContext \\\\/ UNCHANGED vars",
      "SneakyIndented == /\\\\ HiddenAction /\\\\ UNCHANGED vars",
      "SneakyApply == ApplyWithUnchanged(InvalidateContext)",
      "ExtraTransition == /\\\\ done' = TRUE /\\\\ UNCHANGED <<gen>>",
      "RealTerm == /\\\\ done = TRUE /\\\\ UNCHANGED vars",
      "Next ==",
      "  \\\\/ InvalidateContext",
      "  \\\\/ SneakyIf",
      "  \\\\/ SneakyOr",
      "  \\\\/ SneakyIndented",
      "  \\\\/ SneakyApply",
      "  \\\\/ Apply(InvalidateContext)",
      "",
      "  \\\\/ ExtraTransition",
      "  \\\\/ RealTerm",
      "===='''",
      "stut = sg.find_stuttering_operators(sg.strip_tla_comments(sample_tla))",
      "assert stut == {'RealTerm'}, f'unexpected stuttering set: {stut}'",
      "with tempfile.TemporaryDirectory(prefix='paseo-lb03-') as td:",
      "    root = pathlib.Path(td)",
      "    tla_file = root / 'Sample.tla'",
      "    tla_file.write_text(sample_tla, encoding='utf-8')",
      "    acts = sg.parse_spec_next_actions(tla_file)",
      "    expected_acts = {'InvalidateContext', 'SneakyIf', 'SneakyOr', 'SneakyIndented', 'SneakyApply', 'Apply', 'ExtraTransition'}",
      "    assert acts == expected_acts, f'unexpected actions: {acts}'",
      "    base = json.loads(pathlib.Path('specs/spec-guard.json').read_text(encoding='utf-8'))",
      "    for idx, extra_key in ((0, 'producer'), (1, 'producerCmd')):",
      "        both_null = json.loads(json.dumps(base))",
      "        both_null['traces'][idx][extra_key] = None",
      "        m1 = root / 'm1.json'",
      "        m1.write_text(json.dumps(both_null), encoding='utf-8')",
      "        try:",
      "            sg.load_manifest(m1, pathlib.Path('.').resolve())",
      "            raise AssertionError(f'expected SpecGuardError for {extra_key}=None')",
      "        except sg.SpecGuardError as e:",
      "            assert 'both' in str(e)",
      "    for bad_req in ([], ['ScheduleIntent', '   '], None):",
      "        bad_m = json.loads(json.dumps(base))",
      "        if bad_req is None: del bad_m['traces'][0]['requiredActions']",
      "        else: bad_m['traces'][0]['requiredActions'] = bad_req",
      "        m2 = root / 'm2.json'",
      "        m2.write_text(json.dumps(bad_m), encoding='utf-8')",
      "        try:",
      "            sg.load_manifest(m2, pathlib.Path('.').resolve())",
      "            raise AssertionError(f'expected SpecGuardError for requiredActions={bad_req!r}')",
      "        except sg.SpecGuardError as e:",
      "            assert 'requiredActions' in str(e)",
      "print('LB03_OK')",
    ].join("\n");
    const out = execFileSync("python3", ["-B", "-c", pyScript], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(out.trim(), "LB03_OK");
  });

  it("F-08: spec_guard.py recursively extracts guarded /\\ and IF/THEN/ELSE Next actions and fails closed on unnamed inline Next mutations", () => {
    const pyScript = [
      "import importlib.util, pathlib, sys, tempfile",
      "sys.dont_write_bytecode = True",
      "spec = importlib.util.spec_from_file_location('sg', 'scripts/spec_guard.py')",
      "sg = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(sg)",
      "base_tla = pathlib.Path('specs/RemoteTryProtocol.tla').read_text(encoding='utf-8')",
      "extra_op = '\\nExtraTransition == /\\\\ gen\\' = gen /\\\\ targetReady\\' = FALSE /\\\\ UNCHANGED <<activeHost, connEpoch, nonceStatus, nonceContextHost, nonceHost, nonceGen, nonceExecConn, nonceAckValid, dirCount, clientSettled, navCount, agentCount, ackViolation, genViolation, readyViolation>>\\n'",
      "with tempfile.TemporaryDirectory(prefix='paseo-f08-') as td:",
      "    root = pathlib.Path(td)",
      "    c1 = base_tla.replace('Next ==', extra_op + 'Next ==').replace('  \\\\/ TerminalIdle', '  \\\\/ TerminalIdle\\n  \\\\/ /\\\\ gen < MaxGen /\\\\ ExtraTransition')",
      "    f1 = root / 'GuardedAnd.tla'; f1.write_text(c1, encoding='utf-8')",
      "    acts1 = sg.parse_spec_next_actions(f1)",
      "    assert 'ExtraTransition' in acts1, f'F-08 guarded /\\\\ missed ExtraTransition: {acts1}'",
      "    c2 = base_tla.replace('Next ==', extra_op + 'Next ==').replace('  \\\\/ TerminalIdle', '  \\\\/ TerminalIdle\\n  \\\\/ IF gen < MaxGen THEN ExtraTransition ELSE UNCHANGED vars')",
      "    f2 = root / 'GuardedIf.tla'; f2.write_text(c2, encoding='utf-8')",
      "    acts2 = sg.parse_spec_next_actions(f2)",
      "    assert 'ExtraTransition' in acts2, f'F-08 IF/THEN/ELSE missed ExtraTransition: {acts2}'",
      "    c3 = base_tla.replace('  \\\\/ TerminalIdle', '  \\\\/ TerminalIdle\\n  \\\\/ gen\\' = gen + 1')",
      "    f3 = root / 'InlineUnnamed.tla'; f3.write_text(c3, encoding='utf-8')",
      "    try:",
      "        sg.parse_spec_next_actions(f3)",
      "        raise AssertionError('expected SpecGuardError on inline unnamed Next mutation')",
      "    except sg.SpecGuardError as e:",
      "        assert 'unrecognized or unnamed' in str(e)",
      "print('F08_OK')",
    ].join("\n");
    const out = execFileSync("python3", ["-B", "-c", pyScript], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(out.trim(), "F08_OK");
  });
});

const sampleNext = String.raw`---- MODULE Sample ----
CONSTANT Keys
VARIABLES gen, done
vars == <<gen, done>>
Guard(k) == k = gen
Ready == Guard(gen)
Step(k) == gen' = k
ExtraTransition == done' = TRUE
Hold(k) == Guard(k) /\ UNCHANGED vars
Idle == Hold(gen)
Vacuous == \A k \in {} : UNCHANGED vars
MaybeIdle == \A k \in Keys : Hold(k)
AlwaysIdle == \A k \in {gen} : Hold(k)
ExistsIdle == \E k \in Keys : UNCHANGED vars
Next ==
  \/ Step(gen)
`;

const guardedCases = [
  String.raw`  \/ ExtraTransition
  \/ UNCHANGED
       vars`,
  String.raw`  \/ \E k \in {gen \in {done}} : ExtraTransition`,
  String.raw`  \* (*
  \/ ExtraTransition
  \* *)`,
  String.raw`  (* outer (* inner *) \/ gen' = gen *)
  \/ "a\"(*" = "b" /\ ExtraTransition
  \* *)`,
  String.raw`  \/ Ready /\ (Guard(gen) /\ (IF Ready THEN ExtraTransition ELSE Idle))`,
  String.raw`  \/ (Ready) /\ (IF Ready THEN IF Guard(gen) THEN ExtraTransition ELSE Hold(gen) ELSE Step(gen))`,
  String.raw`  \/ \E k \in {gen} : Guard(k) /\ (ExtraTransition \/ Hold(k))`,
  String.raw`  \/ \A k \in {gen} : Guard(k) /\ ExtraTransition`,
  String.raw`  \/ \A k \in Keys : ExtraTransition`,
];
const anonymousCases = [
  String.raw`  \/ \A k \in {} : UNCHANGED vars`,
  String.raw`  \/ \A k \in Keys : Hold(k)`,
  String.raw`  \/ \A k \in {} : UNCHANGED vars
  \/ ExtraTransition`,
  String.raw`  \/ \E k \in {gen \in {done'}} : Step(k)`,
  String.raw`  \/ UNCHANGED
       <<gen>> /\ done' = TRUE`,
  String.raw`  \/ Step(gen) /\ gen' = 2`,
  String.raw`  \/ (Ready /\ (Step(gen) /\ (done' = TRUE)))`,
  String.raw`  \/ IF gen' = 1 THEN ExtraTransition ELSE Step(gen)`,
  String.raw`  \/ Step(gen, done)`,
  String.raw`  \/ Step(gen' = 2)`,
  String.raw`  \/ \E k \in {gen'} : Step(k)`,
];

for (const lang of ["Python", "TypeScript"]) {
  it("F08 " + lang + " parses comments, guarded actions and anonymous mutations", () => withTempDir(async dir => {
    const filename = join(dir, "Sample.tla");
    const parse = async (branch: string) => {
      const source = sampleNext + branch + "\n====";
      if (lang === "TypeScript") return extractTlaNextActions(source, []);
      await fs.writeFile(filename, source);
      const script = [
        "import sys,json,pathlib",
        "sys.path.insert(0,'scripts')",
        "import spec_guard as sg",
        "try: print(json.dumps(sorted(sg.parse_spec_next_actions(pathlib.Path(sys.argv[1])))))",
        "except sg.SpecGuardError as err: print(json.dumps(str(err)))",
      ].join("\n");
      const result = JSON.parse(execFileSync("python3", ["-B", "-c", script, filename], { cwd: REPO_ROOT, encoding: "utf8" }));
      if (typeof result === "string") throw new Error(result);
      return result;
    };
    for (const branch of guardedCases) assert.deepEqual(await parse(branch), ["ExtraTransition", "Step"], branch);
    for (const name of ["Vacuous", "MaybeIdle"]) {
      assert.deepEqual(await parse(String.raw`  \/ ${name}`), [name, "Step"].sort());
    }
    assert.deepEqual(await parse(String.raw`  \/ AlwaysIdle
  \/ ExistsIdle
  \/ \A k \in {gen, done} : UNCHANGED vars
  \/ \E k \in {} : Hold(k)`), ["Step"]);
    for (const branch of anonymousCases) await assert.rejects(parse(branch), /unrecognized|unnamed/i, branch);
  }));
}

for (const direction of ["uncovered", "extra"]) {
  it("F08 CLI rejects " + direction + " actions", () => withTempDir(async dir => {
    for (const path of ["package.json", "scripts", "client", "server", "shared", "tests", "specs"]) {
      await fs.cp(join(REPO_ROOT, path), join(dir, path), { recursive: true });
    }
    const specPath = join(dir, "specs", "RemoteTryProtocol.tla");
    const raw = readFileSync(specPath, "utf8");
    const mutant = direction === "uncovered"
      ? raw.replace("Next ==", "ExtraTransition == SwitchHost\nNext ==\n  \\/ /\\ gen < MaxGen /\\ ExtraTransition")
      : raw.replace("Next ==", "ExtraIdle == UNCHANGED vars\nNext ==\n  \\/ ExtraIdle");
    if (direction === "extra") {
      const producer = join(dir, "tests", "remote-spec-trace.test.ts");
      await fs.writeFile(producer, readFileSync(producer, "utf8").replace("    record();", '    record();\n    record("ExtraIdle");'));
    }
    await fs.writeFile(specPath, mutant);
    assert.throws(() => execFileSync("python3", ["-B", "scripts/spec_guard.py", "verify", "--repo", dir], {
      cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }), (error: { status: number; stderr: string }) => {
      assert.ok(error.status > 0);
      assert.match(error.stderr, direction === "uncovered"
        ? /RemoteTryProtocol\.tla action coverage mismatch: uncovered=\['ExtraTransition'\], extra=\[\]/
        : /RemoteTryProtocol\.tla action coverage mismatch: uncovered=\[\], extra=\['ExtraIdle'\]/);
      return true;
    });
  }));
}

it("F07 verifies replacement safety, liveness, exact mutations and scheduler restart trace", () => {
  const out = execFileSync("python3", ["-B", "scripts/verify_replacement.py"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.match(out, /Replacement conforms, actions=8, transitions=\d+, ignored=0/);
});
