import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const string = z.string();
const text = string.min(1);
const number = z.number();
const flag = z.boolean();
const count = number.int().min(0);
const strings = z.array(string);
const nullableText = string.nullable();
const timestamp = number.nullable();
const state = z.enum(["idle", "running", "needs_input", "attention", "archiving"]);
const workspace = z.object({
  workspaceId: string, projectId: string, cwd: string, title: nullableText, branch: nullableText,
  kind: z.enum(["directory", "local_checkout", "checkout", "worktree"]),
  status: z.enum(["needs_input", "failed", "running", "attention", "done"]), state,
  pinnedAt: timestamp, archivingAt: timestamp, hasRunningScripts: flag, activeTerminalCount: count,
  isBackground: flag, isPaseoManagedWorktree: flag, activityAtMs: timestamp,
  activeAgentCount: count, runningAgentCount: count,
  diffStat: z.object({ additions: count, deletions: count }).nullable(),
  parentWorkspaceId: nullableText.optional(),
});
const agent = z.object({
  agentId: string, workspaceId: nullableText, cwd: string,
  status: z.enum(["initializing", "idle", "running", "error", "closed"]),
  requiresAttention: flag, attentionReason: z.enum(["finished", "error", "permission"]).nullable(),
  pendingPermissionCount: count, isBackground: flag, activityAtMs: timestamp,
  parentAgentId: nullableText.optional(),
  hasForeignParent: flag.optional(),
  hasUnresolvedLocalParent: flag.optional(),
  backgroundWorkCount: count.optional(),
  createdAtMs: timestamp.optional(),
});
const deferredGraduateStatus = z.enum([
  "armed", "settling", "claiming", "archiving", "moving", "opening", "paused", "graduated", "canceled",
]);
const deferredGraduateSummary = z.object({
  id: text,
  sourcePath: text,
  targetName: text,
  targetPath: text,
  status: deferredGraduateStatus,
  blockingReasons: strings,
  pauseReason: nullableText,
  pauseCode: nullableText,
  createdAtMs: number,
  updatedAtMs: number,
  quietSinceMs: timestamp,
  settleMs: count,
});
const item = z.object({
  id: string, tier: z.enum(["try", "code"]), basename: string, displayName: string,
  datePrefix: nullableText, realPath: string, entryPath: string, aliasPaths: strings,
  isSymlink: flag, graduatedFromTryName: nullableText, isGitRepo: flag, isGitWorktree: flag,
  deviceId: number.nullable(), mtimeMs: number, ctimeMs: number, diskActivityMs: number,
  diskProbeComplete: flag, effectiveActivityMs: number, projectIds: strings,
  workspaces: z.array(workspace), agents: z.array(agent),
  aggregateState: z.union([state, z.literal("unregistered")]),
  deferredGraduate: deferredGraduateSummary.nullable().optional(),
});
const remote = { remoteUrl: text, host: text, owner: text, repo: text, slug: text };
const prNumber = number.int().min(1);
const intent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("browse") }),
  z.object({ kind: z.literal("search_or_create"), query: string, slug: text }),
  z.object({ kind: z.literal("clone_repo"), ...remote, customSlug: nullableText }),
  z.object({ kind: z.literal("checkout_pr"), ...remote, prNumber }),
  z.object({ kind: z.literal("cut_worktree"), repoQuery: text, topic: nullableText }),
]);
const target = { basename: text, targetPath: text };
const synthesizedAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), ...target, query: text }),
  z.object({ action: z.literal("clone"), ...target, remoteUrl: text, slug: text }),
  z.object({ action: z.literal("checkout_pr"), ...target, remoteUrl: text, slug: text, prNumber }),
  z.object({ action: z.literal("cut_worktree"), ...target, sourceRepo: text, sourceRepoPath: text,
    topic: nullableText, branchName: text }),
]);

export const tryCatalogQueryRpc = defineRpc({
  name: "try.catalog.query",
  input: z.object({ query: string.optional(), limit: count.optional(), tierFilter: z.enum(["all", "try", "code"]).optional() }),
  output: z.object({
    intent, synthesizedAction: synthesizedAction.nullable(),
    entries: z.array(z.object({ item, score: number, highlightPositions: z.array(count),
      matchedField: z.enum(["basename", "graduatedFromTryName"]).nullable() })),
    quarantinedCount: count, rootErrors: z.array(z.object({ rootPath: string, message: string })),
    observationComplete: flag, idleCandidateCount: count,
    stats: z.object({ totalTries: count, totalCode: count, activeTryWorkspaces: count }),
  }),
});
const spawnAgent = flag.optional();
export const tryExecuteIntentRpc = defineRpc({
  name: "try.intent.execute",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("open"), targetPath: text, spawnAgent }),
    z.object({ action: z.literal("create"), query: string.optional(), spawnAgent }),
    z.object({ action: z.literal("clone"), remoteUrl: text, slug: text.optional(), spawnAgent }),
    z.object({ action: z.literal("checkout_pr"), remoteUrl: text, slug: text.optional(), prNumber, spawnAgent }),
    z.object({ action: z.literal("cut_worktree"), sourceRepoPath: text, topic: nullableText.optional(), spawnAgent }),
  ]),
  output: z.object({ workspaceId: text, projectId: text, agentId: nullableText, cwd: text, createdNew: flag, warning: nullableText }),
});
export const tryGraduateRpc = defineRpc({
  name: "try.lifecycle.graduate", input: z.object({ sourcePath: text, targetName: text }),
  output: z.object({ newPath: text, symlinkPath: nullableText, symlinkWarning: nullableText,
    openWarning: nullableText, workspaceId: nullableText, projectId: nullableText,
    movedVia: z.enum(["rename", "git_worktree_move"]) }),
});
export { CANCELLABLE_DEFERRED_STATUSES } from "./try-core/guards.ts";

export const tryScheduleGraduateRpc = defineRpc({
  name: "try.lifecycle.graduate.schedule",
  input: z.object({ sourcePath: text, targetName: text, expectedIntentId: text.nullable() }),
  output: deferredGraduateSummary,
});
export const tryCancelGraduateRpc = defineRpc({
  name: "try.lifecycle.graduate.cancel",
  input: z.object({ sourcePath: text, expectedIntentId: text }),
  output: z.object({ canceled: flag, sourcePath: text }),
});
export const tryRenameRpc = defineRpc({
  name: "try.lifecycle.rename", input: z.object({ targetPath: text, newBasename: text }),
  output: z.object({ newPath: text, workspaceId: nullableText }),
});
export const tryCleanupRpc = defineRpc({
  name: "try.lifecycle.cleanup",
  input: z.object({ targetPaths: z.array(text), mode: z.enum(["stow", "unlink_alias", "trash", "hard_delete"]), forceDirty: flag.optional() }),
  output: z.object({ processed: z.array(z.object({ path: text, outcome: z.enum(["stowed", "unlinked", "trashed", "deleted"]), trashedTo: text.optional() })),
    blocked: z.array(z.object({ path: text, code: text, reason: string })) }),
});
const plan = z.object({ projectId: text, projectRootPath: text, archiveWorkspaceIds: strings, unregisterProjectAfterArchive: z.literal(true) });
const reasons = z.array(z.enum(["observation_incomplete", "disk_probe_incomplete", "outside_tries_root", "managed_worktree",
  "pinned", "archiving", "workspace_busy", "running_scripts", "active_terminals", "agent_running", "agent_requires_attention",
  "agent_pending_permission", "recently_active", "activity_unknown", "project_not_empty"]));
export const trySweepNowRpc = defineRpc({
  name: "try.sweeper.run",
  input: z.object({ dryRun: flag.default(true), projectIds: z.array(text).optional() }),
  output: z.object({ dryRun: flag, observationComplete: flag, candidates: z.array(plan),
    decisions: z.array(z.object({ projectId: text, projectRootPath: string, eligible: flag, reasons, details: strings,
      effectiveActivityMs: timestamp, idleMs: timestamp, plan: plan.nullable() })),
    execution: z.object({ stowedProjectIds: strings, archivedWorkspaceIds: strings,
      skipped: z.array(z.object({ projectId: text, reasons, details: strings, stage: z.enum(["precheck", "archive", "confirm", "unregister"]) })) }).nullable() }),
});
