// Pure local-disk readers for <paseoHome>/projects/workspaces.json and
// <paseoHome>/agents JSON files (zero daemon RPC calls, stat-bracketed
// async & synchronous variants with server-id verification).

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ArchivedAgentLineageRecord,
  PersistedArchivedAgentsObservation,
  PersistedWorkspaceRow,
  PersistedWorkspacesObservation,
} from "../shared/try-core/types.ts";

const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";
const MAX_STAT_ATTEMPTS = 3;

export function parseTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function readObjectProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  return (obj as Record<string, unknown>)[key];
}

export function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readNonEmptyPathString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export interface PersistedReadOptions {
  readonly onMidStatBracketRead?: (filePath: string) => void;
}

export function codeOfError(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
}

export function extractParentLabels(
  labels: unknown,
  selfServerId: string | null,
): {
  readonly parentAgentId: string | null;
  readonly hasForeignParent: boolean;
  readonly hasUnresolvedLocalParent: boolean;
} {
  const rawParentAgentId = readNonEmptyString(readObjectProp(labels, PARENT_AGENT_ID_LABEL));
  const rawParentServerId = readNonEmptyString(readObjectProp(labels, PARENT_SERVER_ID_LABEL));
  if (rawParentServerId === null) {
    return { parentAgentId: rawParentAgentId, hasForeignParent: false, hasUnresolvedLocalParent: false };
  }
  if (selfServerId === null) {
    return { parentAgentId: null, hasForeignParent: false, hasUnresolvedLocalParent: true };
  }
  if (rawParentServerId !== selfServerId) {
    return { parentAgentId: null, hasForeignParent: true, hasUnresolvedLocalParent: false };
  }
  return { parentAgentId: rawParentAgentId, hasForeignParent: false, hasUnresolvedLocalParent: rawParentAgentId === null };
}

function minTimestamp(a: number | null, b: number | null): number | null {
  if (a !== null && b !== null) return Math.min(a, b);
  return a ?? b;
}

function uniqueParents(values: Iterable<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const v of values) {
    const s = readNonEmptyString(v);
    if (s !== null && !out.includes(s)) out.push(s);
  }
  return out;
}

export function parseStoredAgentRecord(
  raw: unknown,
  selfServerId: string | null,
): ArchivedAgentLineageRecord | null {
  const candidate = readObjectProp(raw, "agent") ?? raw;
  const agentId =
    readNonEmptyString(readObjectProp(candidate, "id")) ?? readNonEmptyString(readObjectProp(candidate, "agentId"));
  if (agentId === null) return null;
  const cwd = readNonEmptyPathString(readObjectProp(candidate, "cwd")) ?? "";
  const workspaceId = readNonEmptyString(readObjectProp(candidate, "workspaceId"));
  const labels = readObjectProp(candidate, "labels");
  const { parentAgentId, hasForeignParent, hasUnresolvedLocalParent } = extractParentLabels(labels, selfServerId);
  const createdAtMs = parseTimestamp(readObjectProp(candidate, "createdAt"));
  const archivedAtRaw = readObjectProp(candidate, "archivedAt");
  const isArchivedOnDisk = readNonEmptyString(archivedAtRaw) !== null || parseTimestamp(archivedAtRaw) !== null;
  return {
    agentId,
    workspaceId,
    cwd,
    parentAgentId,
    diskParentAgentId: hasForeignParent ? null : parentAgentId,
    hasForeignParent,
    hasUnresolvedLocalParent,
    createdAtMs,
    isArchivedOnDisk,
  };
}

export function mergeLineageRecord(
  existing: ArchivedAgentLineageRecord | undefined,
  incoming: ArchivedAgentLineageRecord,
): ArchivedAgentLineageRecord {
  if (existing === undefined) return incoming;
  const hasForeignParent = existing.hasForeignParent === true || incoming.hasForeignParent === true;
  const allParents = hasForeignParent
    ? []
    : uniqueParents([
        existing.parentAgentId,
        incoming.parentAgentId,
        existing.diskParentAgentId,
        incoming.diskParentAgentId,
        ...(existing.conflictingParentAgentIds ?? []),
        ...(incoming.conflictingParentAgentIds ?? []),
      ]);
  const parentAgentId = hasForeignParent ? null : (allParents[0] ?? null);
  const diskCandidates = hasForeignParent ? [] : uniqueParents([existing.diskParentAgentId, incoming.diskParentAgentId]);
  const diskParentAgentId = diskCandidates.length === 1 ? diskCandidates[0]! : null;
  const conflictingParentAgentIds = allParents.length > 1 ? allParents : undefined;
  return {
    agentId: existing.agentId,
    workspaceId: existing.workspaceId ?? incoming.workspaceId,
    cwd: existing.cwd || incoming.cwd,
    parentAgentId,
    diskParentAgentId,
    ...(conflictingParentAgentIds !== undefined ? { conflictingParentAgentIds } : {}),
    hasForeignParent,
    hasUnresolvedLocalParent:
      !hasForeignParent && parentAgentId === null && (existing.hasUnresolvedLocalParent || incoming.hasUnresolvedLocalParent),
    createdAtMs: minTimestamp(existing.createdAtMs, incoming.createdAtMs),
    isArchivedOnDisk: existing.isArchivedOnDisk === true || incoming.isArchivedOnDisk === true,
  };
}

function parsePersistedWorkspacesJson(rawText: string): PersistedWorkspaceRow[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    void error;
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const rows: PersistedWorkspaceRow[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") return null;
    const workspaceId = readNonEmptyString(readObjectProp(item, "workspaceId")) ?? readNonEmptyString(readObjectProp(item, "id"));
    const cwd =
      readNonEmptyPathString(readObjectProp(item, "cwd")) ??
      readNonEmptyPathString(readObjectProp(item, "workspaceDirectory"));
    if (workspaceId === null || cwd === null) return null;
    const projectId = readNonEmptyString(readObjectProp(item, "projectId")) ?? "";
    const parentWorkspaceId = readNonEmptyString(readObjectProp(item, "parentWorkspaceId"));
    const archivedAtRaw = readObjectProp(item, "archivedAt");
    const isArchived = readNonEmptyString(archivedAtRaw) !== null || parseTimestamp(archivedAtRaw) !== null;
    rows.push({ workspaceId, projectId, cwd, parentWorkspaceId, isActive: !isArchived });
  }
  return rows;
}

interface StatSig {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly size: number;
  isFile(): boolean;
  isDirectory(): boolean;
}

function sameFileStat(a: StatSig, b: StatSig): boolean {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function sameDirStat(a: StatSig, b: StatSig): boolean {
  return a.isDirectory() && b.isDirectory() && a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs;
}

async function verifyServerIdAsync(home: string, expectedServerId: string): Promise<boolean> {
  try {
    const diskId = (await readFile(join(home, "server-id"), "utf8")).trim();
    return diskId.length > 0 && diskId === expectedServerId;
  } catch (error) {
    void error;
    return false;
  }
}

function verifyServerIdSync(home: string, expectedServerId: string): boolean {
  try {
    const diskId = readFileSync(join(home, "server-id"), "utf8").trim();
    return diskId.length > 0 && diskId === expectedServerId;
  } catch (error) {
    void error;
    return false;
  }
}

async function confirmMissingAsync(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return false;
  } catch (error) {
    return codeOfError(error) === "ENOENT";
  }
}

function confirmMissingSync(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return false;
  } catch (error) {
    return codeOfError(error) === "ENOENT";
  }
}

export async function readPersistedWorkspacesDiskAsync(
  home: string,
  expectedServerId: string,
  options?: PersistedReadOptions,
): Promise<PersistedWorkspacesObservation> {
  if (!(await verifyServerIdAsync(home, expectedServerId))) {
    return { complete: false, workspaces: [], statSignature: null };
  }
  const wsPath = join(home, "projects", "workspaces.json");
  for (let attempt = 0; attempt < MAX_STAT_ATTEMPTS; attempt += 1) {
    try {
      const before = await lstat(wsPath);
      if (!before.isFile()) return { complete: false, workspaces: [], statSignature: null };
      const raw = await readFile(wsPath, "utf8");
      options?.onMidStatBracketRead?.(wsPath);
      const after = await lstat(wsPath);
      if (!sameFileStat(before, after)) continue;
      const rows = parsePersistedWorkspacesJson(raw);
      if (rows === null) return { complete: false, workspaces: [], statSignature: null };
      return {
        complete: true,
        workspaces: rows,
        statSignature: `${after.dev}:${after.ino}:${after.mtimeMs}:${after.size}`,
      };
    } catch (error) {
      if (codeOfError(error) === "ENOENT") {
        if (await confirmMissingAsync(wsPath)) return { complete: true, workspaces: [], statSignature: "missing" };
        continue;
      }
      return { complete: false, workspaces: [], statSignature: null };
    }
  }
  return { complete: false, workspaces: [], statSignature: null };
}

export function readPersistedWorkspacesDiskSync(
  home: string,
  expectedServerId: string,
  options?: PersistedReadOptions,
): PersistedWorkspacesObservation {
  if (!verifyServerIdSync(home, expectedServerId)) {
    return { complete: false, workspaces: [], statSignature: null };
  }
  const wsPath = join(home, "projects", "workspaces.json");
  for (let attempt = 0; attempt < MAX_STAT_ATTEMPTS; attempt += 1) {
    try {
      const before = lstatSync(wsPath);
      if (!before.isFile()) return { complete: false, workspaces: [], statSignature: null };
      const raw = readFileSync(wsPath, "utf8");
      options?.onMidStatBracketRead?.(wsPath);
      const after = lstatSync(wsPath);
      if (!sameFileStat(before, after)) continue;
      const rows = parsePersistedWorkspacesJson(raw);
      if (rows === null) return { complete: false, workspaces: [], statSignature: null };
      return {
        complete: true,
        workspaces: rows,
        statSignature: `${after.dev}:${after.ino}:${after.mtimeMs}:${after.size}`,
      };
    } catch (error) {
      if (codeOfError(error) === "ENOENT") {
        if (confirmMissingSync(wsPath)) return { complete: true, workspaces: [], statSignature: "missing" };
        continue;
      }
      return { complete: false, workspaces: [], statSignature: null };
    }
  }
  return { complete: false, workspaces: [], statSignature: null };
}

async function readBracketedDirAsync(dirPath: string): Promise<{ readonly names: readonly string[]; readonly sig: string } | null> {
  for (let attempt = 0; attempt < MAX_STAT_ATTEMPTS; attempt += 1) {
    try {
      const before = await lstat(dirPath);
      if (!before.isDirectory()) return null;
      const entries = await readdir(dirPath, { withFileTypes: true });
      const after = await lstat(dirPath);
      if (!sameDirStat(before, after)) continue;
      return {
        names: entries.map((e) => e.name).sort(),
        sig: `${after.dev}:${after.ino}:${after.mtimeMs}`,
      };
    } catch (error) {
      if (codeOfError(error) === "ENOENT") return null;
      return null;
    }
  }
  return null;
}

function readBracketedDirSync(dirPath: string): { readonly names: readonly string[]; readonly sig: string } | null {
  for (let attempt = 0; attempt < MAX_STAT_ATTEMPTS; attempt += 1) {
    try {
      const before = lstatSync(dirPath);
      if (!before.isDirectory()) return null;
      const entries = readdirSync(dirPath, { withFileTypes: true });
      const after = lstatSync(dirPath);
      if (!sameDirStat(before, after)) continue;
      return {
        names: entries.map((e) => e.name).sort(),
        sig: `${after.dev}:${after.ino}:${after.mtimeMs}`,
      };
    } catch (error) {
      if (codeOfError(error) === "ENOENT") return null;
      return null;
    }
  }
  return null;
}

async function readBracketedAgentFileAsync(
  filePath: string,
  selfServerId: string,
): Promise<{ readonly record: ArchivedAgentLineageRecord | null; readonly sig: string } | null> {
  for (let attempt = 0; attempt < MAX_STAT_ATTEMPTS; attempt += 1) {
    try {
      const before = await lstat(filePath);
      if (!before.isFile()) return null;
      const raw = await readFile(filePath, "utf8");
      const after = await lstat(filePath);
      if (!sameFileStat(before, after)) continue;
      const parsed: unknown = JSON.parse(raw);
      return {
        record: parseStoredAgentRecord(parsed, selfServerId),
        sig: `${after.dev}:${after.ino}:${after.mtimeMs}:${after.size}`,
      };
    } catch (error) {
      void error;
      return null;
    }
  }
  return null;
}

function readBracketedAgentFileSync(
  filePath: string,
  selfServerId: string,
): { readonly record: ArchivedAgentLineageRecord | null; readonly sig: string } | null {
  for (let attempt = 0; attempt < MAX_STAT_ATTEMPTS; attempt += 1) {
    try {
      const before = lstatSync(filePath);
      if (!before.isFile()) return null;
      const raw = readFileSync(filePath, "utf8");
      const after = lstatSync(filePath);
      if (!sameFileStat(before, after)) continue;
      const parsed: unknown = JSON.parse(raw);
      return {
        record: parseStoredAgentRecord(parsed, selfServerId),
        sig: `${after.dev}:${after.ino}:${after.mtimeMs}:${after.size}`,
      };
    } catch (error) {
      void error;
      return null;
    }
  }
  return null;
}

async function scanAgentDirRecursiveAsync(params: {
  readonly dirPath: string;
  readonly relDir: string;
  readonly depth: number;
  readonly selfServerId: string;
  readonly sigParts: string[];
  readonly byId: Map<string, ArchivedAgentLineageRecord>;
}): Promise<boolean> {
  const dirInfo = await readBracketedDirAsync(params.dirPath);
  if (dirInfo === null) return false;
  params.sigParts.push(`dir:${params.relDir}:${dirInfo.sig}`);
  for (const name of dirInfo.names) {
    const full = join(params.dirPath, name);
    const rel = params.relDir === "." ? name : `${params.relDir}/${name}`;
    let st;
    try {
      st = await lstat(full);
    } catch (error) {
      void error;
      return false;
    }
    if (st.isFile() && name.endsWith(".json")) {
      const fileInfo = await readBracketedAgentFileAsync(full, params.selfServerId);
      if (fileInfo === null) return false;
      params.sigParts.push(`file:${rel}:${fileInfo.sig}`);
      if (fileInfo.record !== null) {
        params.byId.set(fileInfo.record.agentId, mergeLineageRecord(params.byId.get(fileInfo.record.agentId), fileInfo.record));
      }
    } else if (st.isDirectory() && params.depth < 2) {
      const ok = await scanAgentDirRecursiveAsync({ ...params, dirPath: full, relDir: rel, depth: params.depth + 1 });
      if (!ok) return false;
    }
  }
  return true;
}

function scanAgentDirRecursiveSync(params: {
  readonly dirPath: string;
  readonly relDir: string;
  readonly depth: number;
  readonly selfServerId: string;
  readonly sigParts: string[];
  readonly byId: Map<string, ArchivedAgentLineageRecord>;
}): boolean {
  const dirInfo = readBracketedDirSync(params.dirPath);
  if (dirInfo === null) return false;
  params.sigParts.push(`dir:${params.relDir}:${dirInfo.sig}`);
  for (const name of dirInfo.names) {
    const full = join(params.dirPath, name);
    const rel = params.relDir === "." ? name : `${params.relDir}/${name}`;
    let st;
    try {
      st = lstatSync(full);
    } catch (error) {
      void error;
      return false;
    }
    if (st.isFile() && name.endsWith(".json")) {
      const fileInfo = readBracketedAgentFileSync(full, params.selfServerId);
      if (fileInfo === null) return false;
      params.sigParts.push(`file:${rel}:${fileInfo.sig}`);
      if (fileInfo.record !== null) {
        params.byId.set(fileInfo.record.agentId, mergeLineageRecord(params.byId.get(fileInfo.record.agentId), fileInfo.record));
      }
    } else if (st.isDirectory() && params.depth < 2) {
      if (!scanAgentDirRecursiveSync({ ...params, dirPath: full, relDir: rel, depth: params.depth + 1 })) return false;
    }
  }
  return true;
}

export async function readPersistedArchivedAgentsDiskAsync(
  home: string,
  expectedServerId: string,
): Promise<PersistedArchivedAgentsObservation> {
  if (!(await verifyServerIdAsync(home, expectedServerId))) {
    return { complete: false, records: [], statSignature: null };
  }
  const agentsRoot = join(home, "agents");
  try {
    await lstat(agentsRoot);
  } catch (error) {
    if (codeOfError(error) === "ENOENT" && (await confirmMissingAsync(agentsRoot))) {
      return { complete: true, records: [], statSignature: "missing", selfServerId: expectedServerId };
    }
    return { complete: false, records: [], statSignature: null };
  }
  const sigParts: string[] = [];
  const byId = new Map<string, ArchivedAgentLineageRecord>();
  const ok = await scanAgentDirRecursiveAsync({
    dirPath: agentsRoot,
    relDir: ".",
    depth: 0,
    selfServerId: expectedServerId,
    sigParts,
    byId,
  });
  if (!ok) return { complete: false, records: [], statSignature: null };
  return {
    complete: true,
    records: [...byId.values()],
    statSignature: sigParts.sort().join("|"),
    selfServerId: expectedServerId,
  };
}

export function readPersistedArchivedAgentsDiskSync(
  home: string,
  expectedServerId: string,
): PersistedArchivedAgentsObservation {
  if (!verifyServerIdSync(home, expectedServerId)) {
    return { complete: false, records: [], statSignature: null };
  }
  const agentsRoot = join(home, "agents");
  try {
    lstatSync(agentsRoot);
  } catch (error) {
    if (codeOfError(error) === "ENOENT" && confirmMissingSync(agentsRoot)) {
      return { complete: true, records: [], statSignature: "missing", selfServerId: expectedServerId };
    }
    return { complete: false, records: [], statSignature: null };
  }
  const sigParts: string[] = [];
  const byId = new Map<string, ArchivedAgentLineageRecord>();
  const ok = scanAgentDirRecursiveSync({
    dirPath: agentsRoot,
    relDir: ".",
    depth: 0,
    selfServerId: expectedServerId,
    sigParts,
    byId,
  });
  if (!ok) return { complete: false, records: [], statSignature: null };
  return {
    complete: true,
    records: [...byId.values()],
    statSignature: sigParts.sort().join("|"),
    selfServerId: expectedServerId,
  };
}
