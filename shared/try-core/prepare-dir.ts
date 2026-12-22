/**
 * Pure directory-preparation routines shared by local lifecycle operations
 * and the remote `workspace.create.before` hook.
 *
 * All paths acquire `create:<triesRoot>` and reserve candidate paths under
 * `path:<canonicalTarget>` exclusively around availability + `mkdirExclusive`,
 * releasing `path:<canonicalTarget>` BEFORE slow `git clone` I/O and never
 * invoking `host.openDirectoryWorkspace`.
 */

import {
  AsyncLockRegistry,
  TryCoreError,
  assertInsideRoots,
  assertValidEntryName,
  errorMessage,
} from "./guards.ts";
import { parseRemote } from "./intent-parser.ts";
import { matchesStrictIdentity, normalizeNodeIdentity, type NodeIdentity } from "./deferred-graduate.ts";
import { formatDatePrefix, resolveUniqueNameAsync, slugify, stripDatePrefix } from "./naming.ts";
import { basenamePosix, joinPosix, normalizePosix } from "./posix-path.ts";
import type { FilesystemPort, GitPort } from "./types.ts";

export interface PreparedDirectoryResult {
  readonly cwd: string;
  readonly basename: string;
  readonly warning: string | null;
}

export interface PrepareContext {
  readonly fs: FilesystemPort;
  readonly git: GitPort;
  readonly locks: AsyncLockRegistry;
  readonly triesRoot: string;
  readonly autoGitInit: boolean;
  readonly now: () => number;
  readonly assertUnprotected: (label: string, target: string) => Promise<void>;
}

const MAX_EXCLUSIVE_ATTEMPTS = 64;

/**
 * Reserves and creates a unique directory under `triesRoot` while holding
 * `path:<canonicalTarget>` on `ctx.locks` across check + `mkdirExclusive`,
 * blocking concurrent deferred-graduate forward/reverse moves on that path.
 */
export async function createUniqueDirectoryExclusive(
  ctx: PrepareContext,
  desired: string,
  label: string,
  signal?: AbortSignal,
): Promise<{
  readonly name: string;
  readonly target: string;
  readonly canonicalTarget: string;
  readonly pathLocks: readonly string[];
  readonly reservedIdentity: NodeIdentity;
}> {
  await ctx.fs.mkdir(ctx.triesRoot);
  const realTriesRoot = normalizePosix(await ctx.fs.realpath(ctx.triesRoot));
  const tried = new Set<string>();
  for (let attempt = 0; attempt < MAX_EXCLUSIVE_ATTEMPTS; attempt += 1) {
    const name = await resolveUniqueNameAsync(desired, async (candidate) => {
      if (tried.has(candidate)) return true;
      const rawCand = joinPosix(ctx.triesRoot, candidate);
      const canonCand = joinPosix(realTriesRoot, candidate);
      if (ctx.locks.reservations.isReservedByOther(rawCand) || ctx.locks.reservations.isReservedByOther(canonCand)) {
        return true;
      }
      return ctx.fs.lexists(rawCand);
    });
    assertValidEntryName(name);
    const target = assertInsideRoots(joinPosix(ctx.triesRoot, name), [ctx.triesRoot], label);
    await ctx.assertUnprotected(label, target);
    const canonicalTarget = joinPosix(realTriesRoot, name);
    const pathLocks = canonicalTarget === target ? [`path:${target}`] : [`path:${target}`, `path:${canonicalTarget}`];
    const reserved = await ctx.locks.runExclusive(
      pathLocks,
      async (): Promise<NodeIdentity | null> => {
        if (ctx.locks.reservations.isReservedByOther(target) || ctx.locks.reservations.isReservedByOther(canonicalTarget)) {
          return null;
        }
        if (await ctx.fs.lexists(target)) return null;
        if (canonicalTarget !== target && (await ctx.fs.lexists(canonicalTarget))) return null;
        if (ctx.fs.mkdirExclusive) {
          if (!(await ctx.fs.mkdirExclusive(target))) return null;
        } else {
          await ctx.fs.mkdir(target);
        }
        const createdInfo = await ctx.fs.lstatEntry(target);
        return createdInfo ? normalizeNodeIdentity(createdInfo) : { deviceId: null, ino: null };
      },
      signal ? { signal } : {},
    );
    if (reserved !== null) return { name, target, canonicalTarget, pathLocks, reservedIdentity: reserved };
    tried.add(name);
  }
  throw new TryCoreError("ERR_NAME_EXHAUSTED", `Could not atomically reserve unique name for ${desired}`);
}

async function cleanupFailedReservedDirectory(
  ctx: PrepareContext,
  target: string,
  pathLocks: readonly string[],
  reservedIdentity: NodeIdentity,
): Promise<void> {
  await ctx.locks
    .runExclusive(pathLocks, async () => {
      if (ctx.locks.reservations.isReservedByOther(target)) return;
      const info = await ctx.fs.lstatEntry(target).catch(() => null);
      if (
        info !== null &&
        !info.isSymlink &&
        info.isDirectory &&
        matchesStrictIdentity(reservedIdentity, normalizeNodeIdentity(info))
      ) {
        await ctx.fs.removeRecursive(target).catch(() => {});
      }
    })
    .catch(() => {});
}

/** Prepares a new dated try directory without opening a host workspace. */
export async function prepareNewTryDirectory(
  ctx: PrepareContext,
  input: { readonly query: string; readonly nowMs?: number; readonly signal?: AbortSignal },
): Promise<PreparedDirectoryResult> {
  if (typeof input.query !== "string") throw new TryCoreError("ERR_INVALID_INPUT", "query must be a string");
  const desired = `${formatDatePrefix(input.nowMs ?? ctx.now())}-${slugify(input.query)}`;
  return ctx.locks.runExclusive(
    [`create:${ctx.triesRoot}`],
    async () => {
      const { name, target } = await createUniqueDirectoryExclusive(ctx, desired, "new try", input.signal);
      let warning: string | null = null;
      if (ctx.autoGitInit) {
        try {
          await ctx.git.initRepository(target);
        } catch (error) {
          warning = `git init failed: ${errorMessage(error)}`;
        }
      }
      return { cwd: target, basename: name, warning };
    },
    input.signal ? { signal: input.signal } : {},
  );
}

/** Validates remote input, reserves target under path lock, and clones outside path/move fences. */
export async function prepareCloneDirectory(
  ctx: PrepareContext,
  input: {
    readonly remoteUrl: string;
    readonly slug: string;
    readonly prNumber?: number;
    readonly nowMs?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<PreparedDirectoryResult> {
  const url = input.remoteUrl;
  const parsed = typeof url === "string" && !/\s/.test(url) ? parseRemote(url) : null;
  if (parsed === null) {
    throw new TryCoreError("ERR_INVALID_INPUT", `Unsupported remote URL: ${JSON.stringify(url)}`);
  }
  if (input.prNumber !== undefined && (!Number.isInteger(input.prNumber) || input.prNumber <= 0)) {
    throw new TryCoreError("ERR_INVALID_INPUT", "prNumber must be a positive integer");
  }
  const desired = `${formatDatePrefix(input.nowMs ?? ctx.now())}-${slugify(input.slug)}`;
  return ctx.locks.runExclusive(
    [`create:${ctx.triesRoot}`],
    async () => {
      const { name, target, pathLocks, reservedIdentity } = await createUniqueDirectoryExclusive(
        ctx,
        desired,
        "clone target",
        input.signal,
      );
      try {
        await ctx.git.cloneRepository({
          remoteUrl: parsed.remoteUrl,
          targetDir: target,
          ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
      } catch (error) {
        await cleanupFailedReservedDirectory(ctx, target, pathLocks, reservedIdentity);
        throw error;
      }
      await ctx.fs.touch(target, ctx.now());
      return { cwd: target, basename: name, warning: null };
    },
    input.signal ? { signal: input.signal } : {},
  );
}

/** Reserves a worktree destination under `triesRoot` and adds the git worktree under sorted path locks. */
export async function prepareCutWorktreeDirectory(
  ctx: PrepareContext,
  input: { readonly sourceRealPath: string; readonly topic?: string | null; readonly nowMs?: number },
): Promise<{ readonly target: string; readonly branchName: string }> {
  const layout = await ctx.git.inspectLayout(input.sourceRealPath);
  if (layout.kind === "non_git") throw new TryCoreError("ERR_NOT_A_GIT_REPO", `Not a git repository: ${input.sourceRealPath}`);
  if (layout.kind === "submodule_or_unsupported") {
    throw new TryCoreError("ERR_UNSUPPORTED_GIT_LAYOUT", "Cannot cut a worktree from a submodule");
  }
  const date = formatDatePrefix(input.nowMs ?? ctx.now());
  const repoSlug = slugify(stripDatePrefix(basenamePosix(input.sourceRealPath)).rest, "repo");
  const topicSlug = input.topic ? slugify(input.topic, "wt") : "wt";
  const desired = `${date}-${repoSlug}-${topicSlug}`;
  const { name, target, canonicalTarget, reservedIdentity } = await ctx.locks.runExclusive([`create:${ctx.triesRoot}`], () =>
    createUniqueDirectoryExclusive(ctx, desired, "worktree target"),
  );
  const rest = name.slice(date.length + 1);
  const topicPart = rest.startsWith(`${repoSlug}-`) ? rest.slice(repoSlug.length + 1) : rest;
  const branchName = `try/${date}-${topicPart}`;
  const pathKeys = [`path:${input.sourceRealPath}`, `path:${target}`, `path:${canonicalTarget}`];
  await ctx.locks.runExclusive(pathKeys, async () => {
    const preInfo = await ctx.fs.lstatEntry(target);
    if (
      preInfo === null ||
      preInfo.isSymlink ||
      !preInfo.isDirectory ||
      !matchesStrictIdentity(reservedIdentity, normalizeNodeIdentity(preInfo))
    ) {
      throw new TryCoreError("ERR_SOURCE_REPLACED", `worktree destination replaced before addWorktree: ${target}`);
    }
    try {
      await ctx.git.addWorktree({ repoDir: input.sourceRealPath, targetDir: target, branchName });
    } catch (error) {
      const errInfo = await ctx.fs.lstatEntry(target).catch(() => null);
      if (
        errInfo !== null &&
        !errInfo.isSymlink &&
        errInfo.isDirectory &&
        matchesStrictIdentity(reservedIdentity, normalizeNodeIdentity(errInfo))
      ) {
        await ctx.fs.removeRecursive(target).catch(() => {});
      }
      throw error;
    }
  });
  return { target, branchName };
}
