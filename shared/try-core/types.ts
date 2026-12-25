/**
 * Domain entities and hexagonal ports of the clean-room try-core engine.
 *
 * Every side effect (disk, git, Paseo host) goes through an explicitly
 * injected port so this module tree stays free of host runtime imports.
 */

// ---------------------------------------------------------------------------
// Tiers & live states
// ---------------------------------------------------------------------------

export type ProjectTier = "try" | "code";

export type LiveWorkspaceState =
  | "unregistered" // only on disk, not registered in the host
  | "idle" // opened in the host, no busy agent
  | "running" // at least one agent is executing a turn
  | "needs_input" // waiting for permission / human input
  | "attention" // finished or failed and not yet viewed
  | "archiving"; // archive transition in progress

/** Paseo 0.15.2 workspace status bucket. */
export type HostWorkspaceStatus = "needs_input" | "failed" | "running" | "attention" | "done";

/** Paseo 0.15.2 agent lifecycle status. */
export type HostAgentStatus = "initializing" | "idle" | "running" | "error" | "closed";

export type HostWorkspaceKind = "directory" | "local_checkout" | "checkout" | "worktree";

// ---------------------------------------------------------------------------
// Host (Paseo) observation
// ---------------------------------------------------------------------------

export interface LiveWorkspaceSummary {
  readonly workspaceId: string;
  readonly projectId: string;
  /** Absolute working directory of the workspace as reported by the host. */
  readonly cwd: string;
  readonly title: string | null;
  readonly branch: string | null;
  readonly kind: HostWorkspaceKind;
  /** Raw host status bucket. */
  readonly status: HostWorkspaceStatus;
  /** Derived engine state (never `"unregistered"` for a live workspace). */
  readonly state: Exclude<LiveWorkspaceState, "unregistered">;
  /** Epoch ms of `workspace.pinnedAt`, `null` when not pinned. */
  readonly pinnedAt: number | null;
  /** Epoch ms of `workspace.archivingAt`, `null` when not archiving. */
  readonly archivingAt: number | null;
  /** Any workspace script whose lifecycle is not `"stopped"`. */
  readonly hasRunningScripts: boolean;
  readonly activeTerminalCount: number;
  /** Reported only with `includeBackground: true`. */
  readonly isBackground: boolean;
  /** Paseo-owned worktree (`gitRuntime.isPaseoOwnedWorktree` / `worktreeSlug`). */
  readonly isPaseoManagedWorktree: boolean;
  /**
   * `max(activityAt, lastUserMessageAt, statusEnteredAt, createdAt)` in epoch ms
   * (NaN filtered), `null` when no timestamp is available.
   */
  readonly activityAtMs: number | null;
  readonly activeAgentCount: number;
  readonly runningAgentCount: number;
  readonly diffStat: { readonly additions: number; readonly deletions: number } | null;
  readonly parentWorkspaceId?: string | null;
}

export interface LiveAgentSummary {
  readonly agentId: string;
  readonly workspaceId: string | null;
  readonly cwd: string;
  readonly status: HostAgentStatus;
  /** Independent of `status`: an `"idle"` agent may still require attention. */
  readonly requiresAttention: boolean;
  readonly attentionReason: "finished" | "error" | "permission" | null;
  readonly pendingPermissionCount: number;
  readonly isBackground: boolean;
  /** `max(lastActivityAt, updatedAt, createdAt)` in epoch ms, `null` if unknown. */
  readonly activityAtMs: number | null;
  readonly parentAgentId?: string | null;
  readonly hasForeignParent?: boolean;
  readonly hasUnresolvedLocalParent?: boolean;
  readonly backgroundWorkCount?: number;
  readonly createdAtMs?: number | null;
}

export interface ArchivedAgentLineageRecord {
  readonly agentId: string;
  readonly parentAgentId: string | null;
  readonly diskParentAgentId?: string | null;
  readonly conflictingParentAgentIds?: readonly string[];
  readonly hasForeignParent?: boolean;
  readonly hasUnresolvedLocalParent: boolean;
  readonly cwd: string;
  readonly workspaceId: string | null;
  readonly createdAtMs: number | null;
  readonly isArchivedOnDisk?: boolean;
}

export interface ArchivedLineageSnapshot {
  readonly complete: boolean;
  readonly records: readonly ArchivedAgentLineageRecord[];
  readonly errors: readonly string[];
  readonly selfServerId?: string | null;
}

export interface PersistedWorkspaceRow {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly cwd: string;
  readonly parentWorkspaceId: string | null;
  readonly isActive: boolean;
}

export interface PersistedWorkspacesObservation {
  readonly complete: boolean;
  readonly workspaces: readonly PersistedWorkspaceRow[];
  readonly statSignature?: string | null;
}

export interface PersistedArchivedAgentsObservation {
  readonly complete: boolean;
  readonly records: readonly ArchivedAgentLineageRecord[];
  readonly errors?: readonly string[];
  readonly selfServerId?: string | null;
  readonly statSignature?: string | null;
}

export interface AgentQueueObservation {
  readonly complete: boolean;
  readonly counts: ReadonlyMap<string, number>;
  readonly errors: readonly string[];
}

export interface HostProjectRecord {
  readonly projectId: string;
  readonly rootPath: string;
  readonly displayName: string | null;
  readonly kind: "git" | "non_git" | "directory" | null;
}

/**
 * One full observation of the host. `observationComplete === false` means
 * at least one page / call failed and every mutating decision must fail closed.
 */
export interface HostSnapshot {
  readonly observationComplete: boolean;
  readonly observedAtMs: number;
  readonly projects: readonly HostProjectRecord[];
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly agents: readonly LiveAgentSummary[];
  /** Human-readable reasons when the observation is incomplete. */
  readonly errors: readonly string[];
  readonly selfServerId?: string | null;
}

// ---------------------------------------------------------------------------
// Filesystem observation
// ---------------------------------------------------------------------------

export interface LstatInfo {
  readonly isSymlink: boolean;
  readonly isDirectory: boolean;
  readonly isFile: boolean;
  /** `stat.dev` of the inspected inode, `null` when unknown. */
  readonly deviceId: number | null;
  /** `stat.ino` of the inspected inode, `null` when unknown. */
  readonly ino?: number | null;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

export interface RawDirEntry {
  readonly name: string;
  /** Absolute path of the entry inside the scanned root. */
  readonly entryPath: string;
  /** Canonical target path, `null` for broken / looping / unreadable entries. */
  readonly realPath: string | null;
  /** Whether the (resolved) entry is a directory. */
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
  /** `ENOENT` / `ELOOP` / `EACCES` while resolving: excluded from every action. */
  readonly brokenSymlink: boolean;
  /** `stat.dev` of the resolved target, `null` when unknown. */
  readonly deviceId: number | null;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  /** `.git` entry kind inside the directory: `"dir"` repo, `"file"` linked worktree. */
  readonly gitKind: "none" | "dir" | "file" | null;
  /** C6 shallow disk activity (root + `.git` files + bounded children), `null` if not probed. */
  readonly shallowActivityMs: number | null;
  /** `false` when the shallow probe errored or was skipped: fail closed for auto-stow. */
  readonly diskProbeComplete: boolean;
}

/** Result of the bounded C6 disk probe (`.git` files + up to 64 shallow lstat calls). */
export interface ShallowActivityProbe {
  readonly path: string;
  readonly maxMtimeMs: number | null;
  readonly complete: boolean;
  readonly probedCount: number;
}

export type GitLayoutKind =
  | "non_git"
  | "standalone_repo"
  | "linked_worktree"
  | "repo_with_linked_worktrees"
  | "submodule_or_unsupported";

export interface GitLayoutInspection {
  readonly kind: GitLayoutKind;
  readonly isRepo: boolean;
  readonly isWorktree: boolean;
  /** `git status --porcelain` non-empty; `null` for non-git directories or unknown. */
  readonly isDirty: boolean | null;
  /** Main repository root for linked worktrees, otherwise `null`. */
  readonly mainRepoRoot: string | null;
  readonly worktreeCount: number;
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

export interface DirectoryPin {
  matches(atPath?: string): boolean;
  close(): void;
}

export interface FilesystemPort {
  /** `stat`-based existence (follows symlinks; dangling symlink => `false`). */
  exists(targetPath: string): Promise<boolean>;
  /** `lstat`-based existence (dangling symlink => `true`). */
  lexists(targetPath: string): Promise<boolean>;
  /** `lstat` of the entry itself, `null` when missing. */
  lstatEntry(targetPath: string): Promise<LstatInfo | null>;
  /** Per-child isolated `lstat` scan; never rejects because of one broken child. */
  listEntries(rootPath: string): Promise<readonly RawDirEntry[]>;
  /** C6 bounded shallow activity probe. */
  probeShallowActivity(dirPath: string): Promise<ShallowActivityProbe>;
  /** Recursive mkdir (`mkdir -p`). */
  mkdir(targetPath: string): Promise<void>;
  /** Atomic exclusive directory creation (`mkdir` without recursive); returns `false` on EEXIST. */
  mkdirExclusive?(targetPath: string, pin?: (value: DirectoryPin) => void): Promise<boolean>;
  /** Sets atime/mtime (defaults to now). */
  touch(targetPath: string, timeMs?: number): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  symlink(targetPath: string, linkPath: string): Promise<void>;
  /** Removes a single non-directory entry (used for symlink aliases only). */
  unlink(targetPath: string): Promise<void>;
  unlinkSync?(targetPath: string): void;
  moveToTrash(targetPath: string, trashRoot: string): Promise<{ readonly trashedTo: string }>;
  removeRecursive(targetPath: string): Promise<void>;
  /** Removes a single directory ONLY when it is completely empty (throws ENOTEMPTY otherwise). */
  rmdirEmpty?(targetPath: string): Promise<void>;
  realpath(targetPath: string): Promise<string>;
  /** Clone ownership checks and their mutations must run without an asynchronous handoff. */
  mkdirSync?(targetPath: string): void;
  mkdirExclusiveSync?(targetPath: string, pin: (value: DirectoryPin) => void): boolean;
  rmdirEmptySync?(targetPath: string): void;
  renameSync?(from: string, to: string): void;
  touchSync?(path: string, timeMs: number): void;
  readonly listEntriesSync?: (rootPath: string) => readonly RawDirEntry[];
  readonly lstatEntrySync?: (targetPath: string) => LstatInfo | null;
  readonly realpathSync?: (targetPath: string) => string;
  readonly symlinkSync?: (targetPath: string, linkPath: string) => void;
  readonly readlink?: (targetPath: string) => Promise<string>;
  readonly readlinkSync?: (targetPath: string) => string;
}

export interface GitPort {
  /** Must never walk up to an ancestor repository (`lstat(<dir>/.git)` first). */
  inspectLayout(dirPath: string): Promise<GitLayoutInspection>;
  initRepository(dirPath: string): Promise<void>;
  cloneRepository(input: {
    readonly remoteUrl: string;
    readonly targetDir: string;
    readonly prNumber?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly branch: string | null }>;
  addWorktree(input: {
    readonly repoDir: string;
    readonly targetDir: string;
    readonly branchName: string;
  }): Promise<void>;
  /** `git -C <mainRepoRoot> worktree move <old> <new>` (never a copy fallback). */
  moveWorktree(input: {
    readonly mainRepoRoot: string;
    readonly oldWorktreeDir: string;
    readonly newWorktreeDir: string;
  }): Promise<void>;
  /** Best-effort `git -C <dir> worktree prune` before inspecting graduation layout. */
  readonly pruneWorktrees?: (dirPath: string) => Promise<void>;
  /** Repairs linked-worktree admin gitdir pointer after forward or reverse partial moves. */
  readonly repairWorktree?: (input: { readonly worktreeDir: string; readonly mainRepoRoot?: string | null }) => Promise<void>;
}

export interface SpawnAgentRequest {
  readonly providerModel: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
  readonly initialPrompt?: string;
}

export interface OpenWorkspaceResult {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly agentId: string | null;
}

export interface WorkspaceHostPort {
  /** Full paginated observation (`includeBackground: true`); must not throw on partial failure. */
  observe(): Promise<HostSnapshot>;
  /** Opens (never creates) a directory workspace for an existing canonical path. */
  openDirectoryWorkspace(input: {
    readonly cwd: string;
    readonly title?: string;
    readonly spawnAgent?: SpawnAgentRequest;
    readonly graduatedFromPath?: string;
  }): Promise<OpenWorkspaceResult>;
  archiveWorkspace(workspaceId: string): Promise<void>;
  /** Unregisters the project from the host registry only; never deletes files. */
  unregisterProjectKeepFiles(projectId: string): Promise<void>;
  /** Optional archived agent lineage scan (disk + daemon includeArchived) for deferred graduate. */
  readonly observeArchivedLineage?: () => Promise<ArchivedLineageSnapshot>;
  /** Optional queued message count observation (Paseo 0.20.2+). */
  readonly observeAgentQueues?: (agentIds: readonly string[]) => Promise<AgentQueueObservation>;
  /** Optional lightweight self serverId query (no full host observation). */
  readonly observeSelfServerId?: () => Promise<string | null>;
  /** Optional direct local-disk persisted workspaces.json reader (zero daemon RPC). */
  readonly observePersistedWorkspaces?: () => Promise<PersistedWorkspacesObservation>;
  /** Optional non-yielding synchronous local-disk persisted workspaces.json reader. */
  readonly observePersistedWorkspacesSync?: () => PersistedWorkspacesObservation;
  /** Optional direct local-disk persisted agents reader (zero daemon RPC). */
  readonly observePersistedArchivedAgents?: () => Promise<PersistedArchivedAgentsObservation>;
  /** Optional non-yielding synchronous local-disk persisted agents reader. */
  readonly observePersistedArchivedAgentsSync?: () => PersistedArchivedAgentsObservation;
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export interface CatalogRootConfig {
  readonly trashRoot?: string;
  readonly triesRoot: string;
  readonly codeRoot: string;
  readonly extraCodeRoots?: readonly string[];
}

export type DeferredGraduateStatus =
  | "armed"
  | "settling"
  | "claiming"
  | "archiving"
  | "moving"
  | "opening"
  | "paused"
  | "graduated"
  | "canceled";

export interface DeferredGraduateSummary {
  readonly id: string;
  readonly sourcePath: string;
  readonly targetName: string;
  readonly targetPath: string;
  readonly status: DeferredGraduateStatus;
  readonly blockingReasons: readonly string[];
  readonly pauseReason: string | null;
  readonly pauseCode: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly quietSinceMs: number | null;
  readonly settleMs: number;
}

export type CachedRealpathEntry =
  | { readonly state: "resolved"; readonly canonicalPath: string }
  | { readonly state: "missing" };

export interface HookTreeRecord {
  readonly contributorAgentId?: string | null;
  readonly requiredParentEdge?: { readonly childId: string; readonly parentId: string } | null;
  readonly requiredPathWithin?: {
    readonly rawCandidatePath: string;
    readonly candidateWorkspaceId?: string | null;
    readonly anchorKind: "source" | "workspace" | "project";
    readonly anchorWorkspaceId?: string | null;
    readonly rawAnchorPath?: string | null;
  } | null;
  readonly requiredWorkspaceProject?: {
    readonly workspaceId: string;
    readonly projectId: string;
  } | null;
  readonly requiredWorktreeSource?: {
    readonly rawTargetPath: string;
    readonly targetWorkspaceId?: string | null;
    readonly worktreePath?: string | null;
    readonly sourceCheckout?: string | null;
    readonly sourceOverlapKind?: "base_paths" | "workspace" | "live_agent" | "archived_agent";
    readonly carrierWorkspaceId?: string | null;
    readonly rawCarrierCwd?: string | null;
  } | null;
  readonly requiredAgentLocation?: {
    readonly agentId: string;
    readonly expectedCwds?: readonly string[];
    readonly expectedWorkspaceId?: string | null;
  } | null;
  readonly requiredAgentLocations?: readonly {
    readonly agentId: string;
    readonly expectedCwds?: readonly string[];
    readonly expectedWorkspaceId?: string | null;
  }[] | null;
  readonly requiredAbsentWorkspace?: {
    readonly workspaceId?: string | null;
    readonly rawCheckoutCwd?: string | null;
  } | null;
  readonly originBaseAgentIds?: readonly string[];
  readonly originAgentIds?: readonly string[];
  readonly originArchivedAgentIds?: readonly string[];
  readonly originAnyAgentIds?: readonly string[];
  readonly originBaseWorkspaceIds?: readonly string[];
  readonly originBasePaths?: readonly string[];
  readonly originWorkspaceIds?: readonly string[];
  readonly originProjectIds?: readonly string[];
  readonly originPaths?: readonly string[];
  readonly addBaseAgentIds?: readonly string[];
  readonly addAgentIds?: readonly string[];
  readonly addArchivedAgentIds?: readonly string[];
  readonly addIdOnlyAgentIds?: readonly string[];
  readonly addBaseWorkspaceIds?: readonly string[];
  readonly addBasePaths?: readonly string[];
  readonly addWorkspaceIds?: readonly string[];
  readonly addProjectIds?: readonly string[];
  readonly addPaths?: readonly string[];
}

export interface PersistedDeferredIntent {
  readonly id: string;
  readonly sourcePath: string;
  readonly targetName: string;
  readonly targetPath: string;
  readonly expectedIno: number | null;
  readonly expectedDeviceId: number | null;
  readonly status: DeferredGraduateStatus;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly quietSinceMs: number | null;
  readonly pauseReason: string | null;
  readonly pauseCode: string | null;
  readonly blockingReasons: readonly string[];
  readonly rollbackToArmedInProgress?: boolean;
  readonly recoverableMoveUncertain?: boolean;
  readonly persistedSourceAliases?: readonly string[];
  readonly knownTreeAgentIds?: readonly string[];
  readonly knownTreeWorkspaceIds?: readonly string[];
  readonly knownTreePaths?: readonly string[];
  readonly knownBaseAgentIds?: readonly string[];
  readonly knownBaseWorkspaceIds?: readonly string[];
  readonly knownBasePaths?: readonly string[];
  readonly knownProjectIds?: readonly string[];
  readonly anchoredBaseAgentIds?: readonly string[];
  readonly anchoredBaseWorkspaceIds?: readonly string[];
  readonly anchoredBasePaths?: readonly string[];
  readonly anchoredProjectIds?: readonly string[];
  readonly anchoredTreeAgentIds?: readonly string[];
  readonly anchoredTreeWorkspaceIds?: readonly string[];
  readonly anchoredTreePaths?: readonly string[];
  readonly closureRecords?: readonly HookTreeRecord[];
  readonly speculativeClosureRecords?: readonly HookTreeRecord[];
  readonly anchoredClosureRecords?: readonly HookTreeRecord[];
  readonly hookRecords?: readonly HookTreeRecord[];
  readonly anchoredHookRecords?: readonly HookTreeRecord[];
  readonly legacyTerminalOutcome?: "graduated" | "canceled" | null;
}

export interface PendingRecoveryOpen {
  readonly targetPath: string;
  readonly graduatedFromPath: string;
  readonly expectedIno: number | null;
  readonly expectedDeviceId: number | null;
  readonly recordedAtMs: number;
  readonly mutationSeq?: number;
  awaitingDurableCommitWitness?: boolean;
}

export interface PersistedGraduatedAlias {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly graduatedAtMs: number;
  readonly mutationSeq?: number;
}

export interface AgentCreateReservation {
  readonly seq: number;
  readonly token: string;
  readonly cwd: string;
  readonly workspaceId: string | null;
  boundAgentId: string | null;
  stalled: boolean;
  readonly atMs: number;
}

export type WorktreeReservationState =
  | "checkout"
  | "stalled_checkout"
  | "provisioning_workspace"
  | "stalled_provisioning"
  | "completed";

export interface WorktreeReservation {
  readonly seq: number;
  state: WorktreeReservationState;
  readonly sourceCheckout: string;
  readonly repoRoot: string;
  readonly expectedWorktreePath: string;
  actualWorktreePath: string;
  ambiguous: boolean;
  atMs: number;
}

export interface TryCatalogItem {
  /** Stable key: `tier:realPath`. */
  readonly id: string;
  readonly tier: ProjectTier;
  /** Directory basename of the canonical entry, e.g. `2026-12-08-paseo_try`. */
  readonly basename: string;
  /** Basename without the `YYYY-MM-DD-` prefix. */
  readonly displayName: string;
  readonly datePrefix: string | null;
  /** Canonical physical path. Always open via this path. */
  readonly realPath: string;
  /** Scan entry path (for graduated items: the legacy tries symlink). */
  readonly entryPath: string;
  /** Every known path of this directory (entry paths, symlink aliases, realPath). */
  readonly aliasPaths: readonly string[];
  readonly isSymlink: boolean;
  /** Legacy tries basename when the code project was graduated from tries. */
  readonly graduatedFromTryName: string | null;
  readonly isGitRepo: boolean;
  readonly isGitWorktree: boolean;
  readonly deviceId: number | null;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  /** Max disk activity (root mtime + shallow probe) across all alias entries. */
  readonly diskActivityMs: number;
  readonly diskProbeComplete: boolean;
  /** C6 unified activity: max(disk activity, host workspace & agent activity). */
  readonly effectiveActivityMs: number;
  readonly projectIds: readonly string[];
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly agents: readonly LiveAgentSummary[];
  readonly aggregateState: LiveWorkspaceState;
  readonly deferredGraduate?: DeferredGraduateSummary | null;
}

export interface CatalogSnapshot {
  readonly items: readonly TryCatalogItem[];
  /** Broken / looping / unreadable entries isolated from every action. */
  readonly quarantined: readonly RawDirEntry[];
  /** Roots that could not be listed (scan continues with other roots). */
  readonly rootErrors: readonly { readonly rootPath: string; readonly message: string }[];
  readonly observationComplete: boolean;
}

export interface ScoredCatalogItem {
  readonly item: TryCatalogItem;
  readonly score: number;
  /** Character indices of the matched field for UI highlighting. */
  readonly highlightPositions: readonly number[];
  /** Which field matched the query (`null` for the empty query). */
  readonly matchedField: "basename" | "graduatedFromTryName" | null;
}

// ---------------------------------------------------------------------------
// Intents
// ---------------------------------------------------------------------------

export type OmniIntent =
  | { readonly kind: "browse" }
  | { readonly kind: "search_or_create"; readonly query: string; readonly slug: string }
  | {
      readonly kind: "clone_repo";
      readonly remoteUrl: string;
      readonly host: string;
      readonly owner: string;
      readonly repo: string;
      readonly customSlug: string | null;
      /** `customSlug ?? owner-repo` */
      readonly slug: string;
    }
  | {
      readonly kind: "checkout_pr";
      readonly remoteUrl: string;
      readonly host: string;
      readonly owner: string;
      readonly repo: string;
      readonly prNumber: number;
      /** `repo-pr-<n>` */
      readonly slug: string;
    }
  | { readonly kind: "cut_worktree"; readonly repoQuery: string; readonly topic: string | null };

export type OmniIntentKind = OmniIntent["kind"];

// ---------------------------------------------------------------------------
// Lifecycle results
// ---------------------------------------------------------------------------

export interface OpenResult {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly agentId: string | null;
  readonly cwd: string;
  readonly createdNew: boolean;
  /** Non-fatal warning (e.g. `git init` failed after mkdir). */
  readonly warning: string | null;
}

export interface GraduateResult {
  readonly newPath: string;
  readonly symlinkPath: string | null;
  /** Symlink creation failure message; never masks the successful move. */
  readonly symlinkWarning: string | null;
  readonly workspaceId: string | null;
  readonly projectId: string | null;
  readonly openWarning: string | null;
  readonly movedVia: "rename" | "git_worktree_move";
}

export interface RenameResult {
  readonly newPath: string;
  readonly workspaceId: string | null;
}

export type CleanupMode = "stow" | "unlink_alias" | "trash" | "hard_delete";

export type CleanupOutcome = "stowed" | "unlinked" | "trashed" | "deleted";

export interface CleanupResult {
  readonly processed: readonly {
    readonly path: string;
    readonly outcome: CleanupOutcome;
    readonly trashedTo?: string;
  }[];
  readonly blocked: readonly {
    readonly path: string;
    readonly code: string;
    readonly reason: string;
  }[];
}

// ---------------------------------------------------------------------------
// Auto-stow
// ---------------------------------------------------------------------------

export type AutoStowBlockReason =
  | "observation_incomplete"
  | "disk_probe_incomplete"
  | "outside_tries_root"
  | "managed_worktree"
  | "pinned"
  | "archiving"
  | "workspace_busy"
  | "running_scripts"
  | "active_terminals"
  | "agent_running"
  | "agent_requires_attention"
  | "agent_pending_permission"
  | "recently_active"
  | "activity_unknown"
  | "project_not_empty";

export interface StowPlan {
  readonly projectId: string;
  readonly projectRootPath: string;
  /** Phase 1: idle non-managed workspaces to archive. */
  readonly archiveWorkspaceIds: readonly string[];
  /** Phase 2: unregister the project only after re-confirming it is empty. */
  readonly unregisterProjectAfterArchive: true;
}

export interface AutoStowDecision {
  readonly projectId: string;
  readonly projectRootPath: string;
  readonly eligible: boolean;
  readonly reasons: readonly AutoStowBlockReason[];
  readonly details: readonly string[];
  readonly effectiveActivityMs: number | null;
  readonly idleMs: number | null;
  readonly plan: StowPlan | null;
}

export interface AutoStowReport {
  readonly observationComplete: boolean;
  readonly decisions: readonly AutoStowDecision[];
  readonly candidates: readonly StowPlan[];
}

export interface StowExecutionResult {
  readonly stowedProjectIds: readonly string[];
  readonly archivedWorkspaceIds: readonly string[];
  readonly skipped: readonly {
    readonly projectId: string;
    readonly reasons: readonly AutoStowBlockReason[];
    readonly details: readonly string[];
    /**
     * Where the project stopped: `precheck` (no mutation), `archive` (phase A
     * failed), `confirm` (phase B re-check found new workspaces / activity:
     * project NOT unregistered) or `unregister` (host call failed).
     */
    readonly stage: "precheck" | "archive" | "confirm" | "unregister";
  }[];
}

// ---------------------------------------------------------------------------
// Deferred auto-graduate internal state & hook contracts
// ---------------------------------------------------------------------------

export interface AgentHookContribution {
  readonly paths: Set<string>;
  readonly workspaceIds: Set<string>;
}

export interface KnownWorkspaceEntry {
  readonly cwd: string;
  readonly realCwd: string | null;
  readonly realpathState: "resolved" | "missing" | "pending";
  readonly realpathPending: boolean;
  readonly writeSeq: number;
  readonly pendingAttemptSeq: number;
  readonly projectId: string;
}

export interface KnownAgentLocation {
  readonly cwd: string;
  readonly workspaceId: string | null;
  readonly isLive: boolean;
}

export type KnownAgentPathMap = ReadonlyMap<string, KnownAgentLocation>;
export type KnownWorkspacePathMap = ReadonlyMap<string, KnownWorkspaceEntry>;

export interface IntentTreeSets {
  readonly sourcePath: string;
  readonly knownTreeAgentIds: Set<string>;
  readonly knownTreeWorkspaceIds: Set<string>;
  readonly knownTreePaths: Set<string>;
  readonly knownBaseAgentIds: Set<string>;
  readonly knownBaseWorkspaceIds: Set<string>;
  readonly knownBasePaths: Set<string>;
  readonly knownProjectIds: Set<string>;
  readonly anchoredBaseAgentIds: Set<string>;
  readonly anchoredBaseWorkspaceIds: Set<string>;
  readonly anchoredBasePaths: Set<string>;
  readonly anchoredProjectIds: Set<string>;
  readonly anchoredTreeAgentIds: Set<string>;
  readonly anchoredTreePaths: Set<string>;
  readonly anchoredTreeWorkspaceIds: Set<string>;
  readonly agentHookContribs: Map<string, AgentHookContribution>;
  closureRecords: HookTreeRecord[];
  speculativeClosureRecords: HookTreeRecord[];
  anchoredClosureRecords: HookTreeRecord[];
  hookRecords: HookTreeRecord[];
  anchoredHookRecords: HookTreeRecord[];
  persistedSourceAliases: string[];
  legacyRestoredSpeculative?: {
    readonly agentIds: readonly string[];
    readonly workspaceIds: readonly string[];
    readonly paths: readonly string[];
  } | null;
}

export interface IntentMatchTarget {
  readonly paths?: readonly (string | null | undefined)[];
  readonly projectId?: string | null;
  readonly workspaceId?: string | null;
  readonly agentId?: string | null;
  readonly parentAgentId?: string | null;
  readonly agentIds?: readonly (string | null | undefined)[];
}

export type StartupReconcileOutcome =
  | {
      readonly kind: "recovered";
      readonly alias: PersistedGraduatedAlias | null;
      readonly recoveryOpen: PendingRecoveryOpen;
      readonly needsRepairSymlink?: boolean;
    }
  | { readonly kind: "retired" }
  | { readonly kind: "keep"; readonly intent: PersistedDeferredIntent };

export interface AgentOpenBeforeRequest {
  readonly agentId: string;
  readonly cwd?: string;
  readonly workspaceId?: string;
  readonly reason?: string;
  readonly purpose?: string;
  readonly env?: Record<string, string>;
  readonly appendSystemPrompt?: readonly string[];
  readonly labels?: Record<string, string | null>;
}

export interface WorkspaceCreateAfterEvent {
  readonly workspace: {
    readonly id?: string;
    readonly cwd?: string;
    readonly workspaceDirectory?: string;
    readonly projectRootPath?: string;
    readonly projectId?: string;
    readonly parentWorkspaceId?: string | null;
  };
}

export interface AgentCreateAfterEvent {
  readonly agent: {
    readonly id: string;
    readonly cwd?: string;
    readonly workspaceId?: string | null;
    readonly parentAgentId?: string | null;
    readonly labels?: Record<string, string | null>;
  };
}

export interface ActivityHintEvent {
  readonly agentId?: string;
  readonly parentAgentId?: string | null;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly resetSettle?: boolean;
  readonly wake?: boolean;
  readonly archived?: boolean;
  readonly workspaceArchived?: boolean;
}

export interface ImmutableIntentClosureSnapshot {
  readonly sourcePath: string;
  readonly treeAgentIds: ReadonlySet<string>;
  readonly treeWorkspaceIds: ReadonlySet<string>;
  readonly treePaths: ReadonlySet<string>;
  readonly projectIds: ReadonlySet<string>;
  readonly sourceAliases: readonly string[];
}

export interface MutableIntent extends IntentTreeSets {
  readonly id: string;
  readonly targetName: string;
  targetPath: string;
  readonly expectedIno: number | null;
  readonly expectedDeviceId: number | null;
  status: DeferredGraduateStatus;
  revision: number;
  readonly createdAtMs: number;
  updatedAtMs: number;
  quietSinceMs: number | null;
  pauseReason: string | null;
  pauseCode: string | null;
  blockingReasons: readonly string[];
  rollbackToArmedInProgress?: boolean;
  recoverableMoveUncertain?: boolean;
  uncommittedSchedule?: boolean;
  uncommittedCancel?: boolean;
  uncommittedPreviousIntent?: PersistedDeferredIntent;
}
