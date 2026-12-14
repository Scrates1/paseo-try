/**
 * Pure directory-preparation routines shared by local lifecycle operations
 * and the remote `workspace.create.before` hook.
 *
 * Both paths acquire the same `AsyncLockRegistry` key (`create:<triesRoot>`)
 * and never invoke `host.openDirectoryWorkspace`, preventing re-entry into
 * workspace creation/open hooks.
 */

import {
  AsyncLockRegistry,
  TryCoreError,
  assertInsideRoots,
  assertValidEntryName,
  errorMessage,
} from "./guards.ts";
import { parseRemote } from "./intent-parser.ts";
import { formatDatePrefix, resolveUniqueNameAsync, slugify } from "./naming.ts";
import { joinPosix } from "./posix-path.ts";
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
 * Reserves and creates a unique directory under `triesRoot` using atomic
 * exclusive mkdir when supported by the filesystem port, retrying on EEXIST.
 */
async function createUniqueDirectoryExclusive(
  ctx: PrepareContext,
  desired: string,
  label: string,
): Promise<{ readonly name: string; readonly target: string }> {
  await ctx.fs.mkdir(ctx.triesRoot);
  const tried = new Set<string>();
  for (let attempt = 0; attempt < MAX_EXCLUSIVE_ATTEMPTS; attempt += 1) {
    const name = await resolveUniqueNameAsync(desired, async (candidate) => {
      if (tried.has(candidate)) return true;
      return ctx.fs.lexists(joinPosix(ctx.triesRoot, candidate));
    });
    assertValidEntryName(name);
    const target = assertInsideRoots(joinPosix(ctx.triesRoot, name), [ctx.triesRoot], label);
    await ctx.assertUnprotected(label, target);
    if (ctx.fs.mkdirExclusive) {
      const created = await ctx.fs.mkdirExclusive(target);
      if (created) return { name, target };
      tried.add(name);
      continue;
    }
    await ctx.fs.mkdir(target);
    return { name, target };
  }
  throw new TryCoreError("ERR_NAME_EXHAUSTED", `Could not atomically reserve unique name for ${desired}`);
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
      const { name, target } = await createUniqueDirectoryExclusive(ctx, desired, "new try");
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

/** Validates remote input and clones into a fresh dated tries directory without opening a workspace. */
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
      await ctx.fs.mkdir(ctx.triesRoot);
      const name = await resolveUniqueNameAsync(desired, (n) => ctx.fs.lexists(joinPosix(ctx.triesRoot, n)));
      assertValidEntryName(name);
      const target = assertInsideRoots(joinPosix(ctx.triesRoot, name), [ctx.triesRoot], "clone target");
      await ctx.assertUnprotected("clone target", target);
      await ctx.git.cloneRepository({
        remoteUrl: parsed.remoteUrl,
        targetDir: target,
        ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      await ctx.fs.touch(target, ctx.now());
      return { cwd: target, basename: name, warning: null };
    },
    input.signal ? { signal: input.signal } : {},
  );
}
