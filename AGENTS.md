# AGENTS.md — Engineering & AI-Agent Contract (`paseo-try`)

This repository implements **Paseo Try** (plugin ID `paseo-try`), a zero-lockfile Paseo plugin providing search-is-create experiment launching (`tries` → `graduate` → `stow`) backed by a clean-room TypeScript kernel.

## 1. Clean-Room Unidirectional Layer DAG

All production code MUST strictly preserve this dependency direction (enforced by `code-health.json` and `tests/core-purity.test.ts`):

```text
shared/try-core/** (pure zero-dep TypeScript kernel)
        │
        ▼
shared/*.ts (Zod RPC & Paseo settings contracts)
        │
   ┌────┴────┐
   ▼         ▼
server/**   client/**
index.server.ts   index.client.tsx
```

- **`shared/try-core/**`**: Zero external dependencies — NO `node:*`, NO bare Node builtins (`fs`, `path`, `os`, etc.), NO `react`, NO `react-native`, NO `zod`, NO `@getpaseo/**`, NO `require()`, NO `/// <reference>`. All I/O flows through explicit ports (`FilesystemPort`, `GitPort`, `WorkspaceHostPort`).
- **`shared/*.ts`**: Runtime-agnostic schemas and RPC/settings contracts only; NEVER import `server/**`, `client/**`, `index.server.ts`, `index.client.tsx`, or `node:*`.
- **`client/**` & `index.client.tsx`**: Paseo Client SDK / React Native UI only; NEVER import `server/**`, `index.server.ts`, or `node:*`. Keep client bundles free of `Intl` assumptions (Hermes compatibility).
- **`server/**` & `index.server.ts`**: Node.js, Git, and Paseo Daemon host adapters; NEVER import `client/**`, `index.client.tsx`, `react`, or `react-native`.
- **Plugin ID compatibility**: Keep `paseo-plugin.json` `"id": "paseo-try"` unchanged so existing Paseo host registrations and settings remain compatible.

## 2. Repository Hygiene & Anti-Reward-Hacking Rules

- **Zero in-repo dependencies**: NEVER create `node_modules/` or `package-lock.json` inside the repository root (`tests/core-purity.test.ts` hard-enforces this). Keep `package.json` `"type": "module"`, `"engines": { "node": ">=22.15.0" }`, and `"scripts": { "test": "node --experimental-strip-types --test tests/*.test.ts" }`.
- **Refactor cleanly — never bypass gates**:
  - NEVER weaken or bypass `code-health.json` budgets using `@ts-ignore`, `@ts-expect-error`, `eslint-disable`, `biome-ignore`, empty `catch {}` blocks, statement cramming onto single lines, or raising ratchet watermarks.
  - When shrinking a legacy hotspot, tighten `code-health.json` with `python3 -B scripts/check_code_health.py verify --repo . --update-ratchet-down`.
  - Keep zero unused imports across all production TypeScript files (enforced by `tests/repo-hygiene.test.ts`).
- **Privacy & path hygiene**:
  - NEVER embed absolute developer home paths (`$HOME` / `~` or relative paths only; never hardcode user home directories) or RFC 1918 private IPv4 addresses (`10.x`, `172.16-31.x`, `192.168.x`) — use RFC 5737 documentation ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) if an IP literal is ever required.
- **Zero bytecode pollution**: Always invoke Python scripts with `python3 -B` so `__pycache__/` and `.pyc` files are never written.

## 3. Mandatory Local Verification Commands

Run every check from the repository root (using `$HOME` / environment variables — never hardcoded user paths) before committing or opening a PR:

```bash
export PATH="$HOME/.local/share/paseo-runtime/node/bin:$PATH"

# 1. Privacy, secrets, private IPs & path hygiene
python3 -B scripts/check_privacy.py --repo . --include-untracked

# 2. Architectural layer DAG, complexity budgets, anti-bypass & ratchet
python3 -B scripts/check_code_health.py verify --repo .

# 3. CI workflow supply-chain security (40-char SHAs, persist-credentials, permissions, timeouts)
python3 -B scripts/sync_branch_rules.py audit --repo .

# 4. Full unit + real Paseo compiler test suite (dual-runtime parity)
REQUIRE_PASEO_COMPILER=1 npm test
PASEO_RUNTIME_APP="$HOME/.local/share/paseo-runtime/app.bak-0.15.2" REQUIRE_PASEO_COMPILER=1 npm test

# 5. Strict static typecheck (Node --experimental-strip-types does NOT typecheck!)
node "${PASEO_RUNTIME_APP:-$HOME/.local/share/paseo-runtime/app}/node_modules/typescript/bin/tsc" -p tsconfig.json --noEmit

# 6. Clean working tree check
git status --porcelain
```

## 4. PR-First & Branch-Ruleset Discipline

- Develop on feature/chore branches and merge via Pull Request targeting `main`.
- Never force-push (`git push --force`) or delete `main`.
- Every PR must pass all required CI status checks on both Linux and Windows before merge.
- All third-party GitHub Actions in `.github/workflows/*.yml` must remain pinned to 40-char lowercase hex commit SHAs with `persist-credentials: false`, least-privilege `permissions: contents: read`, and explicit `timeout-minutes`.
