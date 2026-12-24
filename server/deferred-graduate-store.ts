import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  AsyncLockRegistry,
  TryCoreError,
  assertInsideRoots,
  assertLeafNotSymlink,
  assertSameDevice,
  assertValidEntryName,
  basenamePosix,
  configuredRoots,
  containsProtectedRoot,
  dirnamePosix,
  errorMessage,
  isFilesystemRoot,
  isMatchingDirectory,
  joinPosix,
  matchesStrictIdentity,
  normalizeDeferredPath,
  normalizeNodeIdentity,
  normalizePosix,
  normalizeRoot,
  owningTier,
  pathVariants,
  pathsOverlap,
  resolveRootTopology,
  serializeIntents,
} from "../shared/try-core/index.ts";
import type {
  FilesystemPort,
  GitPort,
  LifecycleService,
  ManualMutationEvent,
  MutableIntent,
  NodeIdentity,
  PendingRecoveryOpen,
  PersistedDeferredIntent,
  PersistedGraduatedAlias,
  PersistedLineageState,
  WorkspaceHostPort,
} from "../shared/try-core/index.ts";

export interface SchedulerRuntimeContext {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly host: WorkspaceHostPort;
  readonly lifecycle: LifecycleService;
  readonly triesRoot: string;
  readonly codeRoot: string;
  readonly extraCodeRoots?: readonly string[];
  readonly trashRoot?: string;
  readonly archiveRoot?: string;
}

export interface DeferredGraduateSchedulerOptions {
  readonly fs?: FilesystemPort;
  readonly host?: WorkspaceHostPort;
  readonly locks: AsyncLockRegistry;
  readonly stowFenceLocks: AsyncLockRegistry;
  readonly fsMoveFenceLocks?: AsyncLockRegistry;
  readonly getRuntime?: () => Promise<SchedulerRuntimeContext | null>;
  readonly statePath?: string;
  readonly paseoHome?: string;
  readonly pollIntervalMs?: number;
  readonly settleMs?: number;
  readonly admissionStallMs?: number;
  readonly now?: () => number;
  readonly onEvent?: (event: string, detail?: Record<string, unknown>) => void;
  readonly readState?: (filePath: string) => Promise<PersistedStateFile>;
  readonly writeState?: (filePath: string, data: PersistedStateFile) => Promise<void>;
}

export interface PersistedWorktreeSourceEntry {
  readonly path: string;
  readonly sourceCheckout: string;
}

export interface PersistedKnownWorkspaceInfo {
  readonly cwd: string;
  readonly projectId: string;
}

export interface PersistedKnownAgentLocationInfo {
  readonly cwd: string;
  readonly workspaceId: string | null;
  readonly isLive: boolean;
}

export interface PersistedStateFile extends PersistedLineageState {
  /** A prepared row can never execute. A successful promotion removes this marker. */
  readonly preparedReplacementId?: string;
  readonly version: 1;
  readonly mutationSeq?: number;
  readonly liftedSuppressionSeqById?: Readonly<Record<string, number>>;
  readonly intents: readonly PersistedDeferredIntent[];
  readonly pendingRecoveryOpens: readonly PendingRecoveryOpen[];
  readonly graduatedAliases: readonly PersistedGraduatedAlias[];
  readonly retiredLiveAgentIds?: readonly string[];
  readonly reopenedLiveAgentIds?: readonly string[];
  readonly persistedWorktreeSources?: readonly PersistedWorktreeSourceEntry[];
  readonly persistedKnownWorkspaces?: Readonly<Record<string, PersistedKnownWorkspaceInfo>>;
  readonly persistedKnownLiveAgents?: Readonly<Record<string, { readonly cwd: string; readonly workspaceId: string | null }>>;
  readonly persistedKnownAgentLocations?: Readonly<Record<string, PersistedKnownAgentLocationInfo>>;
}

export interface ManualSuppressionJournalRecord {
  readonly id: string;
  readonly event: ManualMutationEvent;
  readonly preSourceIdentity: NodeIdentity;
  readonly preSourceIsSymlink: boolean;
  mutationSeq: number;
  pendingStateSeqLift?: boolean;
  committedOnDisk: boolean;
  scopedIntentIds: readonly string[] | null;
  affectedIntentIds: readonly string[] | null;
  appliedToMaps?: boolean;
}

export function defaultStatePath(paseoHome?: string): string {
  const home = paseoHome ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  return join(home, "plugins", "paseo-try", "deferred-graduates.json");
}

export function suppressionJournalPath(statePath: string): string {
  return `${statePath}.suppressions.json`;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readErrorCode(err: unknown): unknown {
  return err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeStringMap(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw new Error("Invalid deferred-graduates state envelope");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const child = nonEmpty(k);
    const parent = nonEmpty(v);
    if (child !== null && parent !== null) out[child] = parent;
  }
  return out;
}

function decodeStringArrayMap(raw: unknown): Record<string, readonly string[]> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw new Error("Invalid deferred-graduates state envelope");
  const out: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    const child = nonEmpty(k);
    if (child === null || !Array.isArray(v)) continue;
    const vals = v.map(nonEmpty).filter((x): x is string => x !== null);
    if (vals.length > 0) out[child] = vals;
  }
  return out;
}

function decodeStringList(raw: unknown): readonly string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("Invalid deferred-graduates state envelope");
  return raw.map(nonEmpty).filter((x): x is string => x !== null);
}

function decodeWorktreeSources(raw: unknown): readonly PersistedWorktreeSourceEntry[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("Invalid deferred-graduates state envelope");
  const out: PersistedWorktreeSourceEntry[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const p = normalizeDeferredPath(typeof item.path === "string" ? item.path : null);
    const s = normalizeDeferredPath(typeof item.sourceCheckout === "string" ? item.sourceCheckout : null);
    if (p !== null && s !== null) out.push({ path: p, sourceCheckout: s });
  }
  return out;
}

function decodeKnownWorkspaces(raw: unknown): Record<string, PersistedKnownWorkspaceInfo> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw new Error("Invalid deferred-graduates state envelope");
  const out: Record<string, PersistedKnownWorkspaceInfo> = {};
  for (const [wsId, val] of Object.entries(raw)) {
    if (!isPlainObject(val)) continue;
    const cwd = normalizeDeferredPath(typeof val.cwd === "string" ? val.cwd : null);
    if (cwd === null) continue;
    const projectId = typeof val.projectId === "string" ? val.projectId : "";
    out[wsId] = { cwd, projectId };
  }
  return out;
}

function decodeKnownAgentLocations(raw: unknown, defaultLive: boolean): Record<string, PersistedKnownAgentLocationInfo> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw new Error("Invalid deferred-graduates state envelope");
  const out: Record<string, PersistedKnownAgentLocationInfo> = {};
  for (const [agId, val] of Object.entries(raw)) {
    if (!isPlainObject(val)) continue;
    const cwd = normalizeDeferredPath(typeof val.cwd === "string" ? val.cwd : null);
    if (cwd === null) continue;
    const workspaceId = typeof val.workspaceId === "string" && val.workspaceId.length > 0 ? val.workspaceId : null;
    const isLive = typeof val.isLive === "boolean" ? val.isLive : defaultLive;
    out[agId] = { cwd, workspaceId, isLive };
  }
  return out;
}

function decodeNonNegativeIntMap(raw: unknown): Record<string, number> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw new Error("Invalid deferred-graduates state envelope");
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = nonEmpty(k);
    if (key !== null && typeof v === "number" && Number.isInteger(v) && v >= 0) {
      out[key] = v;
    }
  }
  return out;
}

function emptyStateFile(): PersistedStateFile {
  return {
    version: 1,
    mutationSeq: 0,
    liftedSuppressionSeqById: {},
    intents: [],
    pendingRecoveryOpens: [],
    graduatedAliases: [],
    verifiedLineageEdges: {},
    hookVerifiedLineageEdges: {},
    verifiedForeignChildIds: [],
    unprovenLineageEdges: {},
    disputedLineageParents: {},
    disputedHintLineageParents: {},
    everUnprovenOrDisputedChildIds: [],
    retiredLiveAgentIds: [],
    reopenedLiveAgentIds: [],
    persistedWorktreeSources: [],
    persistedKnownWorkspaces: {},
    persistedKnownLiveAgents: {},
    persistedKnownAgentLocations: {},
    hasVerifiedEdgeProvenance: true,
  };
}

export function withoutPreparedReplacement(state: PersistedStateFile): PersistedStateFile {
  const { preparedReplacementId, ...committed } = state;
  if (typeof preparedReplacementId !== "string") return committed;
  return { ...committed, intents: state.intents.filter(i => i?.id !== preparedReplacementId) };
}

export async function readStateFile(filePath: string): Promise<PersistedStateFile> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") return emptyStateFile();
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    void error;
    throw new Error("Invalid deferred-graduates state envelope");
  }
  if (
    !isPlainObject(raw) ||
    !Array.isArray(raw.intents) ||
    !Array.isArray(raw.pendingRecoveryOpens) ||
    !Array.isArray(raw.graduatedAliases)
  ) {
    throw new Error("Invalid deferred-graduates state envelope");
  }
  const hasVerifiedEdgeProvenance = raw.hasVerifiedEdgeProvenance === true;
  const mutationSeq =
    typeof raw.mutationSeq === "number" && Number.isInteger(raw.mutationSeq) && raw.mutationSeq >= 0
      ? raw.mutationSeq
      : 0;
  return withoutPreparedReplacement({
    version: 1,
    mutationSeq,
    liftedSuppressionSeqById: decodeNonNegativeIntMap(raw.liftedSuppressionSeqById),
    preparedReplacementId: typeof raw.preparedReplacementId === "string" ? raw.preparedReplacementId : undefined,
    intents: raw.intents as readonly PersistedDeferredIntent[],
    pendingRecoveryOpens: raw.pendingRecoveryOpens as readonly PendingRecoveryOpen[],
    graduatedAliases: raw.graduatedAliases as readonly PersistedGraduatedAlias[],
    verifiedLineageEdges: decodeStringMap(raw.verifiedLineageEdges),
    hookVerifiedLineageEdges: decodeStringMap(raw.hookVerifiedLineageEdges),
    verifiedForeignChildIds: decodeStringList(raw.verifiedForeignChildIds),
    unprovenLineageEdges: decodeStringMap(raw.unprovenLineageEdges),
    disputedLineageParents: decodeStringArrayMap(raw.disputedLineageParents),
    disputedHintLineageParents: decodeStringArrayMap(raw.disputedHintLineageParents),
    everUnprovenOrDisputedChildIds: decodeStringList(raw.everUnprovenOrDisputedChildIds),
    retiredLiveAgentIds: decodeStringList(raw.retiredLiveAgentIds),
    reopenedLiveAgentIds: decodeStringList(raw.reopenedLiveAgentIds),
    persistedWorktreeSources: decodeWorktreeSources(raw.persistedWorktreeSources),
    persistedKnownWorkspaces: decodeKnownWorkspaces(raw.persistedKnownWorkspaces),
    persistedKnownLiveAgents: decodeKnownAgentLocations(raw.persistedKnownLiveAgents, true),
    persistedKnownAgentLocations: decodeKnownAgentLocations(raw.persistedKnownAgentLocations, false),
    hasVerifiedEdgeProvenance,
  });
}

// Only the atomic file adapter may turn a paused envelope into a publishable
// sibling. A redirected or copying store can only persist the inert envelope.
interface ReplacementWrite {
  readonly path: string;
  readonly contents: PersistedStateFile;
  written: boolean;
}
const replacementWrites = new WeakMap<PersistedStateFile, ReplacementWrite>();

export async function writeReplacementFile(
  writer: NonNullable<DeferredGraduateSchedulerOptions["writeState"]>,
  envelope: PersistedStateFile,
  request: ReplacementWrite,
): Promise<void> {
  replacementWrites.set(envelope, request);
  try {
    await writer(request.path, envelope);
    if (!request.written) throw new Error("replacement requires atomic file publication");
  } finally {
    replacementWrites.delete(envelope);
  }
}

export async function writeStateFileAtomic(filePath: string, data: PersistedStateFile): Promise<void> {
  const request = replacementWrites.get(data);
  if (request && (request.path !== filePath || request.written)) throw new Error("redirected replacement write");
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(request?.contents ?? data, null, 2), "utf8");
    await rename(tmpPath, filePath);
    if (request) request.written = true;
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch (cleanupError) {
      void cleanupError;
    }
    throw error;
  }
}

export async function readSuppressionJournal(filePath: string): Promise<ManualSuppressionJournalRecord[]> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") return [];
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    void error;
    throw new Error("Invalid deferred-graduates suppression journal");
  }
  if (!isPlainObject(raw) || !Array.isArray(raw.records)) {
    throw new Error("Invalid deferred-graduates suppression journal");
  }
  const out: ManualSuppressionJournalRecord[] = [];
  for (const rec of raw.records) {
    if (!isPlainObject(rec) || typeof rec.id !== "string" || !isPlainObject(rec.event)) {
      throw new Error("Invalid suppression journal record");
    }
    const idObj = isPlainObject(rec.preSourceIdentity) ? rec.preSourceIdentity : {};
    const mutationSeq =
      typeof rec.mutationSeq === "number" && Number.isInteger(rec.mutationSeq) && rec.mutationSeq >= 0
        ? rec.mutationSeq
        : 0;
    const scopedIntentIds = Array.isArray(rec.scopedIntentIds) ? decodeStringList(rec.scopedIntentIds) : null;
    const affectedIntentIds = Array.isArray(rec.affectedIntentIds) ? decodeStringList(rec.affectedIntentIds) : null;
    out.push({
      id: rec.id,
      event: rec.event as unknown as ManualMutationEvent,
      preSourceIdentity: normalizeNodeIdentity({
        deviceId: typeof idObj.deviceId === "number" ? idObj.deviceId : null,
        ino: typeof idObj.ino === "number" ? idObj.ino : null,
      }),
      preSourceIsSymlink: rec.preSourceIsSymlink === true,
      mutationSeq,
      pendingStateSeqLift: rec.pendingStateSeqLift === true,
      committedOnDisk: rec.committedOnDisk === true,
      scopedIntentIds,
      affectedIntentIds,
      appliedToMaps: rec.appliedToMaps === true,
    });
  }
  return out;
}

export async function writeSuppressionJournalAtomic(
  filePath: string,
  records: readonly ManualSuppressionJournalRecord[],
): Promise<void> {
  if (records.length === 0) {
    try {
      await unlink(filePath);
    } catch (error) {
      if (readErrorCode(error) !== "ENOENT") throw error;
    }
    return;
  }
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, JSON.stringify({ version: 1, records }, null, 2), "utf8");
  try {
    await rename(tmpPath, filePath);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch (cleanupError) {
      void cleanupError;
    }
    throw error;
  }
}

export async function isDurableSuppressionCommittedOnDisk(
  fs: FilesystemPort,
  rec: ManualSuppressionJournalRecord,
): Promise<boolean> {
  if (rec.committedOnDisk === true) return true;
  const curInfo = await fs.lstatEntry(rec.event.sourcePath);
  if (
    curInfo !== null &&
    curInfo.isSymlink === rec.preSourceIsSymlink &&
    matchesStrictIdentity(rec.preSourceIdentity, normalizeNodeIdentity(curInfo))
  ) {
    return false;
  }
  return true;
}

export function applicableDurableEventsForIntent(
  records: readonly ManualSuppressionJournalRecord[],
  intentId: string,
): ManualMutationEvent[] {
  const out: ManualMutationEvent[] = [];
  for (const rec of records) {
    if (rec.scopedIntentIds === null || rec.scopedIntentIds.includes(intentId)) {
      out.push(rec.event);
    }
  }
  return out;
}

export function journalRecordOverlapsPair(
  rec: ManualSuppressionJournalRecord,
  sourcePath: string,
  targetPath: string,
): boolean {
  const evPaths = [rec.event.sourcePath, rec.event.entryPath, rec.event.targetPath, ...(rec.event.aliasPaths ?? [])]
    .map((p) => normalizeDeferredPath(p))
    .filter((p): p is string => p !== null);
  return evPaths.some((p) => pathsOverlap(p, sourcePath) || pathsOverlap(p, targetPath));
}

export function matchesCleanupSuppressionForIntent(params: {
  readonly rec: ManualSuppressionJournalRecord;
  readonly storedIntent: PersistedDeferredIntent;
}): boolean {
  const { rec, storedIntent } = params;
  if (rec.event.kind !== "hard_delete" && rec.event.kind !== "trash") return false;
  if (!journalRecordOverlapsPair(rec, storedIntent.sourcePath, storedIntent.targetPath)) return false;
  if (rec.affectedIntentIds !== null && rec.affectedIntentIds.includes(storedIntent.id)) return true;
  if (rec.scopedIntentIds === null || rec.scopedIntentIds.includes(storedIntent.id)) return true;
  return matchesStrictIdentity(rec.preSourceIdentity, {
    deviceId: storedIntent.expectedDeviceId,
    ino: storedIntent.expectedIno,
  });
}

export async function drainRecoveryOpenEntries(params: {
  readonly pending: Map<string, PendingRecoveryOpen>;
  readonly locks: AsyncLockRegistry;
  readonly fs: FilesystemPort;
  readonly host: WorkspaceHostPort;
  readonly onOpened?: (entry: PendingRecoveryOpen) => void;
}): Promise<boolean> {
  let changed = false;
  for (const entry of [...params.pending.values()]) {
    await params.locks.runExclusive([`path:${entry.targetPath}`], async () => {
      const before = params.pending.get(entry.targetPath);
      if (before !== entry || before.awaitingDurableCommitWitness === true) return;
      const info = await params.fs.lstatEntry(entry.targetPath);
      const after = params.pending.get(entry.targetPath);
      if (after !== entry || after.awaitingDurableCommitWitness === true) return;
      const matches = isMatchingDirectory(info, { deviceId: entry.expectedDeviceId, ino: entry.expectedIno });
      if (!matches) {
        if (params.pending.get(entry.targetPath) === entry) {
          params.pending.delete(entry.targetPath);
          changed = true;
        }
        return;
      }
      try {
        await params.host.openDirectoryWorkspace({ cwd: entry.targetPath, graduatedFromPath: entry.graduatedFromPath });
        if (params.pending.get(entry.targetPath) === entry) {
          params.pending.delete(entry.targetPath);
          changed = true;
        }
        params.onOpened?.(entry);
      } catch (error) {
        void error;
      }
    });
  }
  return changed;
}

export interface ScheduleSandboxRoots {
  readonly fs: FilesystemPort;
  readonly triesRoot: string;
  readonly codeRoot: string;
  readonly extraCodeRoots?: readonly string[];
  readonly trashRoot?: string;
}

async function assertNotProtectedOrTrash(
  rt: ScheduleSandboxRoots,
  label: string,
  variants: readonly string[],
): Promise<void> {
  const configured = configuredRoots({
    triesRoot: rt.triesRoot,
    codeRoot: rt.codeRoot,
    ...(rt.extraCodeRoots !== undefined ? { extraCodeRoots: [...rt.extraCodeRoots] } : {}),
    ...(rt.trashRoot !== undefined ? { trashRoot: rt.trashRoot } : {}),
  });
  const topology = await resolveRootTopology(rt.fs, configured);
  for (const variant of variants) {
    if (
      containsProtectedRoot(variant, topology.ancestorProtectedPaths) ||
      owningTier(variant, topology.roots) === "trash"
    ) {
      throw new TryCoreError("ERR_PATH_OUTSIDE_SANDBOX", `${label} is protected or belongs to trash: ${variant}`);
    }
  }
}

export async function prepareScheduleTarget(params: {
  readonly rt: ScheduleSandboxRoots;
  readonly sourcePath: string;
  readonly targetName: string;
}): Promise<{ readonly canonicalSource: string; readonly targetName: string }> {
  const { rt } = params;
  const targetName = assertValidEntryName(params.targetName);
  const triesNorm = normalizeRoot(rt.triesRoot, "triesRoot");
  const triesVariants = (await pathVariants(rt.fs, triesNorm)).filter((p) => !isFilesystemRoot(p));
  const triesReal = triesVariants[triesVariants.length - 1] ?? triesNorm;
  const entryPath = assertInsideRoots(params.sourcePath, triesVariants, "scheduleGraduate.sourcePath");
  let realParent: string;
  try {
    realParent = normalizePosix(await rt.fs.realpath(dirnamePosix(entryPath)));
  } catch (error) {
    throw new TryCoreError(
      "ERR_PATH_OUTSIDE_SANDBOX",
      `scheduleGraduate.sourcePath: parent cannot be resolved: ${errorMessage(error)}`,
    );
  }
  if (realParent !== triesReal) {
    throw new TryCoreError("ERR_PATH_OUTSIDE_SANDBOX", `schedule source must be a direct child of triesRoot: ${entryPath}`);
  }
  const canonicalSource = joinPosix(realParent, basenamePosix(entryPath));
  const realSource = await rt.fs.realpath(canonicalSource).then(normalizePosix, () => null);
  await assertNotProtectedOrTrash(rt, "scheduleGraduate.sourcePath", [entryPath, canonicalSource, realSource ?? canonicalSource]);
  const srcInfo = await assertLeafNotSymlink(rt.fs, canonicalSource, "scheduleGraduate.sourcePath");
  if (!srcInfo.isDirectory) {
    throw new TryCoreError("ERR_NOT_A_DIRECTORY", `source is not a directory: ${canonicalSource}`);
  }
  if (realSource !== canonicalSource) {
    throw new TryCoreError("ERR_PATH_OUTSIDE_SANDBOX", `schedule source resolves unexpectedly: ${String(realSource)}`);
  }
  const codeNorm = normalizeRoot(rt.codeRoot, "codeRoot");
  const rawTarget = assertInsideRoots(joinPosix(codeNorm, targetName), [codeNorm], "graduate target");
  await assertNotProtectedOrTrash(rt, "graduate target", await pathVariants(rt.fs, rawTarget));
  return { canonicalSource, targetName };
}

export async function validateScheduleUnderLocks(params: {
  readonly rt: ScheduleSandboxRoots;
  readonly canonicalSource: string;
  readonly targetName: string;
}): Promise<{ readonly targetPath: string; readonly ino: number; readonly deviceId: number }> {
  const { rt } = params;
  const srcInfo = await assertLeafNotSymlink(rt.fs, params.canonicalSource, "deferred graduate");
  if (!srcInfo.isDirectory) {
    throw new TryCoreError("ERR_NOT_A_DIRECTORY", `source is not a directory: ${params.canonicalSource}`);
  }
  const srcId = normalizeNodeIdentity(srcInfo);
  if (srcId.ino === null || srcId.deviceId === null) {
    throw new TryCoreError("ERR_OBSERVATION_INCOMPLETE", "source inode/device identity unavailable");
  }
  if (!(await rt.fs.lexists(rt.codeRoot))) await rt.fs.mkdir(rt.codeRoot);
  const codeReal = normalizePosix(await rt.fs.realpath(rt.codeRoot));
  const targetPath = assertInsideRoots(joinPosix(codeReal, params.targetName), [codeReal], "graduate target");
  await assertNotProtectedOrTrash(rt, "graduate target", await pathVariants(rt.fs, targetPath));
  if (await rt.fs.lexists(targetPath)) {
    throw new TryCoreError("ERR_TARGET_EXISTS", `Graduate target already exists: ${targetPath}`);
  }
  assertSameDevice(srcInfo, await rt.fs.lstatEntry(codeReal), "graduate");
  return { targetPath, ino: srcId.ino, deviceId: srcId.deviceId };
}

export async function resolveIntentKeyForCancel(
  intents: ReadonlyMap<string, MutableIntent>,
  fs: FilesystemPort | null,
  normSrc: string,
): Promise<string> {
  if (intents.has(normSrc) || fs === null) return normSrc;
  try {
    return joinPosix(normalizePosix(await fs.realpath(dirnamePosix(normSrc))), basenamePosix(normSrc));
  } catch (error) {
    void error;
    return normSrc;
  }
}

export function createArmedIntent(params: {
  readonly sourcePath: string;
  readonly targetName: string;
  readonly targetPath: string;
  readonly ino: number;
  readonly deviceId: number;
  readonly revision: number;
  readonly nowMs: number;
  readonly uncommittedSchedule?: boolean;
  readonly existing?: MutableIntent | undefined;
}): MutableIntent {
  let prev: PersistedDeferredIntent | undefined;
  if (params.existing !== undefined) {
    prev =
      params.existing.uncommittedSchedule === true
        ? params.existing.uncommittedPreviousIntent
        : serializeIntents([params.existing])[0];
  }
  return {
    id: randomUUID(),
    sourcePath: params.sourcePath,
    targetName: params.targetName,
    targetPath: params.targetPath,
    expectedIno: params.ino,
    expectedDeviceId: params.deviceId,
    status: "armed",
    revision: params.revision,
    createdAtMs: params.nowMs,
    updatedAtMs: params.nowMs,
    quietSinceMs: null,
    pauseReason: null,
    pauseCode: null,
    blockingReasons: [],
    rollbackToArmedInProgress: false,
    recoverableMoveUncertain: false,
    ...(params.uncommittedSchedule === true ? { uncommittedSchedule: true } : {}),
    ...(prev !== undefined ? { uncommittedPreviousIntent: prev } : {}),
    knownTreeAgentIds: new Set<string>(),
    knownTreeWorkspaceIds: new Set<string>(),
    knownTreePaths: new Set<string>([params.sourcePath]),
    knownBaseAgentIds: new Set<string>(),
    knownBaseWorkspaceIds: new Set<string>(),
    knownBasePaths: new Set<string>([params.sourcePath]),
    knownProjectIds: new Set<string>(),
    anchoredBaseAgentIds: new Set<string>(),
    anchoredBaseWorkspaceIds: new Set<string>(),
    anchoredBasePaths: new Set<string>([params.sourcePath]),
    anchoredProjectIds: new Set<string>(),
    anchoredTreeAgentIds: new Set<string>(),
    anchoredTreePaths: new Set<string>([params.sourcePath]),
    anchoredTreeWorkspaceIds: new Set<string>(),
    agentHookContribs: new Map(),
    closureRecords: [],
    speculativeClosureRecords: [],
    anchoredClosureRecords: [],
    hookRecords: [],
    anchoredHookRecords: [],
    persistedSourceAliases: [params.sourcePath],
    legacyRestoredSpeculative: null,
  };
}
