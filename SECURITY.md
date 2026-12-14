# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately through GitHub Private Vulnerability Reporting rather than opening a public issue:

- **Private Advisory**: https://github.com/Scrates1/paseo-try/security/advisories/new

Include reproduction steps, affected version/commit SHA, and expected vs. actual behavior (especially for path-containment, symlink handling, Git argument handling, or destructive lifecycle operations).

## Trust Boundaries & Security Invariants

**Paseo Try** (`paseo-try`) operates on local developer directories, Git repositories/worktrees, and the local Paseo Daemon. Its core safety boundaries are enforced inside the zero-dependency kernel (`shared/try-core/guards.ts`, `shared/try-core/posix-path.ts`, and `shared/try-core/session-graph.ts`):

1. **POSIX Path Containment Sandbox (`shared/try-core/posix-path.ts`, `shared/try-core/guards.ts`, `shared/try-core/lifecycle-service.ts`)**:
   - `rename`, `trash`, and `hard_delete`: require a direct-child non-symlink directory under `triesRoot`, `codeRoot`, or `extraCodeRoots` (`isStrictSubpath` containment + `realpath(dirname(entryPath))` matching a resolved canonical root + `#assertUnprotected` + `realpath(location) === location`); `rename` additionally validates the unoccupied sibling destination (`assertValidEntryName`, `#assertUnprotected`, `lexists === false`) under the same resolved parent root.
   - `graduate`: requires a direct-child non-symlink source directory strictly under `triesRoot` and validates an unoccupied direct-child destination strictly under `codeRoot` (`assertValidEntryName`, `#assertUnprotected`, `lexists === false`, canonical `realpath(codeRoot)` containment, and same-device verification).
   - `stow`: requires a direct-child entry under a configured root whose path variants (`entryPath`, `location`, and non-null `realPath`) all resolve within the `try` tier (and when the entry is a symlink alias with a resolvable referent, requires that referent to be a direct child of a configured root).
   - Creation actions (`create`, `clone`, `checkout_pr`, `cut_worktree`): derive slugified direct-child destination names under `triesRoot` (with `assertValidEntryName` on `create` and `resolveUniqueNameAsync` checking `lexists === false`), enforcing `isStrictSubpath` containment strictly under `triesRoot` and `#assertUnprotected` (plus `cut_worktree` validating its source Git repository via `#resolveCanonicalDir` as an unprotected canonical directory strictly inside a configured root).
   - `unlink_alias`: requires a direct-child symlink strictly under `triesRoot` (`realpath(dirname(entryPath)) === realpath(triesRoot)` and `lstat(location).isSymbolicLink()`) and unlinks only the alias entry without requiring a broken or external referent to lie inside a configured root — while `#assertUnprotected` still checks `entryPath`, `location`, and any resolved `realPath` referent to reject overlap with protected ancestor roots (`containsProtectedRoot`) or `trashRoot` (`owningTier === "trash"`).
   - Full-path containment (`isStrictSubpath` in `shared/try-core/posix-path.ts`): uses `/` as the POSIX path separator, requires both parent and child to be absolute `/` paths with the child strictly under a non-`/` parent, and rejects empty strings, equal parent/child paths, `..` segments, NUL bytes, and C0/DEL control characters (literal backslashes in existing POSIX path components are permitted by `isStrictSubpath`).
   - Destination basename validation (`assertValidEntryName` / `isValidEntryName` in `shared/try-core/guards.ts` and `shared/try-core/posix-path.ts`): validates a single directory entry name and rejects empty or `>255`-character names, `.` and `..`, leading-dot names (`name.startsWith(".")`), `/` and `\` characters, NUL bytes, and C0/DEL control characters.
2. **Leaf-Symlink Mutation Guard (`shared/try-core/guards.ts`, `shared/try-core/lifecycle-service.ts`)**:
   - Leaf symlinks are hard-rejected for `graduate`, `rename`, `trash`, and `hard_delete`: all four operations acquire path-keyed lifecycle locks (`path:<location>`) and re-verify `lstat` leaf non-symlink status before awaiting host workspace detachment and executing the filesystem move or removal.
   - Alias cleanup (`unlink_alias`) verifies `lstat(location).isSymbolicLink()` (`location = realpath(dirname(entryPath))/basename(entryPath)` under `triesRoot`) and only unlinks the symlink itself, never touching its referent.
3. **Worktree & Active-Session Protection (`shared/try-core/guards.ts`, `shared/try-core/session-graph.ts`)**:
   - Paseo-managed worktrees (`isPaseoManagedWorktree`) are never stowed, graduated, renamed, or deleted (`ERR_MANAGED_WORKTREE`).
   - Git layout inspection checks `lstat(<dir>/.git)` first so Git commands never traverse upward into an ancestor repository; Git URLs starting with `-` are rejected to prevent option injection.
   - Incomplete preflight host observations fail closed with `ERR_OBSERVATION_INCOMPLETE` on move and cleanup operations (`graduate`, `rename`, `trash`, `hard_delete`, `stow`, `unlink_alias`); during two-phase `stow`, an incomplete post-archival re-observation skips project unregistering (recorded in `skipped` for `try.stow.sweep_now`, or mapped to `ERR_CONCURRENT_HOST_CHANGE` for manual `cleanupEntries` `stow`), and during `unlink_alias`, an incomplete post-unlink re-observation skips optional legacy shell-project unregistering while returning `unlinked`. Candidate evaluation in auto-stow records `observation_incomplete` or `disk_probe_incomplete` as block reasons, and `SweeperScheduler` publishes zero idle candidates when `observationComplete` is `false`. Active sessions, running scripts, active terminals, or pending attention/input on the inspected target closure block `graduate`, `rename`, `trash`, `hard_delete`, `stow`, and `unlink_alias` (`unlink_alias` inspects sessions bound directly to the alias path, whereas creation actions create new unoccupied entries under `triesRoot` without an existing-session preflight).
4. **Recoverable-First Cleanup**:
   - Background discovery (`SweeperScheduler`) is strictly read-only (calling `AutoStowService.computeCandidates()` only, while `try.stow.sweep_now` with `dryRun: true` also previews without execution) and never deletes files or unregisters workspaces.
   - Explicit two-phase `stow` (both manual `cleanupEntries` mode `"stow"` and `try.stow.sweep_now` with `dryRun: false`) archives eligible idle Paseo workspaces first, then re-observes the host and unregisters a project record only when it remains empty and eligible, performing zero filesystem-deletion calls.

## Scope & Out-of-Scope Environment

- This plugin assumes a trusted local Paseo Daemon and local user filesystem permissions.
- Do not commit secrets, tokens, private keys, personal home paths, or private network addresses into the repository (`scripts/check_privacy.py` enforces this in CI).
