/**
 * Minimal ambient declarations for the Node built-ins used by the test suite.
 * The repository intentionally ships without node_modules (no @types/node),
 * so `tsc --noEmit` relies on these narrow shims. Production core code never
 * imports any of these modules (enforced by tests/core-purity.test.ts).
 */

declare module "node:test" {
  type TestFn = (t: unknown) => void | Promise<void>;
  export function test(name: string, fn: TestFn): Promise<void>;
  export function describe(name: string, fn: () => void | Promise<void>): Promise<void>;
  export function it(name: string, fn: TestFn): Promise<void>;
  export default test;
}

declare module "node:assert/strict" {
  interface StrictAssert {
    (value: unknown, message?: string): asserts value;
    ok(value: unknown, message?: string): asserts value;
    equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T;
    notEqual(actual: unknown, expected: unknown, message?: string): void;
    deepEqual<T>(actual: unknown, expected: T, message?: string): asserts actual is T;
    notDeepEqual(actual: unknown, expected: unknown, message?: string): void;
    match(value: string, pattern: RegExp, message?: string): void;
    doesNotMatch(value: string, pattern: RegExp, message?: string): void;
    throws(fn: () => unknown, expected?: unknown, message?: string): void;
    rejects(promiseOrFn: Promise<unknown> | (() => Promise<unknown>), expected?: unknown, message?: string): Promise<void>;
    fail(message?: string): never;
  }
  const assert: StrictAssert;
  export default assert;
}

declare module "node:fs" {
  interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[];
  export function existsSync(path: string): boolean;
}

declare module "node:fs/promises" {
  export function mkdtemp(prefix: string): Promise<string>;
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  export function writeFile(path: string, data: string): Promise<void>;
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>;
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function relative(from: string, to: string): string;
  export function dirname(path: string): string;
  export const sep: string;
}

declare module "node:os" {
  export function tmpdir(): string;
  export function homedir(): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string): string;
}

declare module "node:module" {
  export const builtinModules: readonly string[];
  export function isBuiltin(moduleName: string): boolean;
}

declare module "node:child_process" {
  export function execFileSync(
    file: string,
    args: readonly string[],
    options: { cwd?: string; encoding: "utf8"; stdio?: readonly ("ignore" | "pipe")[] },
  ): string;
}

declare const process: { env: Record<string, string | undefined>; cwd(): string };
declare function setInterval(callback: () => void, ms: number): { unref(): void };
declare function clearInterval(timer: ReturnType<typeof setInterval>): void;

declare module "node:fs/promises" {
  interface Stats { isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean; dev: number; mtimeMs: number; ctimeMs: number }
  export function lstat(path: string): Promise<Stats>;
  export const stat: typeof lstat;
  export function readdir(path: string): Promise<string[]>;
  export function readFile(path: string, encoding: "utf8"): Promise<string>;
  export function realpath(path: string): Promise<string>;
  export function rename(from: string, to: string): Promise<void>;
  export function utimes(path: string, atime: number, mtime: number): Promise<void>;
  export const lutimes: typeof utimes;
  export function symlink(target: string, link: string): Promise<void>;
  export function unlink(path: string): Promise<void>;
  export function rmdir(path: string): Promise<void>;
  export function cp(from: string, to: string, options: { recursive: boolean }): Promise<void>;
}
declare module "node:child_process" {
  export function execFile(file: string, args: string[], options: {
    timeout: number; encoding: "utf8"; env: Record<string, string | undefined>;
  }, callback: (err: Error | null, stdout: string) => void): void;
}
declare module "node:path" { export function basename(path: string): string }
declare module "node:url" { export function pathToFileURL(path: string): URL }
declare module "node:module" {
  interface ResolveContext { parentURL?: string }
  type Resolve = (specifier: string, context: ResolveContext) => { url: string };
  export function registerHooks(hooks: { resolve(specifier: string, context: ResolveContext, next: Resolve): ReturnType<Resolve> }): void;
}

declare module "zod" {
  export interface Schema<T> {
    parse(input: unknown): T;
    optional(): Schema<T | undefined>;
    nullable(): Schema<T | null>;
    default(value: T): Schema<Exclude<T, undefined>>;
  }
  interface Sized<T> extends Schema<T> { min(n: number): Sized<T>; max(n: number): Sized<T> }
  interface Numeric extends Sized<number> { int(): Numeric }
  type Value<S> = S extends Schema<infer T> ? T : never;
  type Obj<S> = { [K in keyof S as undefined extends Value<S[K]> ? never : K]: Value<S[K]> }
    & { [K in keyof S as undefined extends Value<S[K]> ? K : never]?: Value<S[K]> };
  export const z: {
    string(): Sized<string>; boolean(): Schema<boolean>; number(): Numeric;
    enum<const T extends string>(values: T[]): Schema<T>;
    literal<const T extends string | boolean>(value: T): Schema<T>;
    object<S extends Record<string, Schema<unknown>>>(shape: S): Schema<Obj<S>>;
    array<T>(element: Schema<T>): Schema<T[]>;
    union<const S extends readonly Schema<unknown>[]>(schemas: S): Schema<Value<S[number]>>;
    discriminatedUnion<const S extends readonly Schema<unknown>[]>(key: string, schemas: S): Schema<Value<S[number]>>;
  };
}
declare module "@getpaseo/plugin" {
  import type { Schema } from "zod";
  export interface Definition<S> { id: string; scope: "host"; version: number; schema: Schema<S> }
  export interface Contract<I, O> { name: string; input: Schema<I>; output: Schema<O> }
  export function defineRpc<I, O>(contract: Contract<I, O>): Contract<I, O>;
  export function defineSettings<S>(settings: Definition<S>): Definition<S>;
}
declare module "@getpaseo/plugin/server" {
  import type { Contract, Definition } from "@getpaseo/plugin";
  type Core = import("../shared/try-core/types.ts").LiveWorkspaceSummary;
  type Agent = import("../shared/try-core/types.ts").LiveAgentSummary;
  interface Workspace {
    id: string; projectId: string; projectRootPath: string; workspaceDirectory: string; name: string; title?: string | null;
    workspaceKind: Core["kind"]; status: Core["status"]; background?: boolean; worktreeSlug?: string;
    gitRuntime?: { currentBranch?: string | null; isPaseoOwnedWorktree?: boolean } | null;
    pinnedAt?: string | null; archivingAt: string | null; activityAt: string | null;
    createdAt?: string; lastUserMessageAt?: string | null; statusEnteredAt: string | null;
    diffStat?: Core["diffStat"]; scripts: { lifecycle: "running" | "stopped" }[];
  }
  interface ListOpts { includeBackground?: boolean; page?: { limit: number; cursor?: string } }
  interface Page<T> { entries: T[]; pageInfo: { hasMore: boolean; nextCursor: string | null } }
  interface AgentConfig { provider: string; modeId?: string; thinkingOptionId?: string }
  export interface PluginHandlerContext {
    paseo: {
      projects: { list(): Promise<{ projects: { projectId: string; projectRootPath: string; projectDisplayName: string;
        projectKind: "git" | "non_git" | "directory" }[] }> };
      workspaces: {
        list(options: ListOpts): Promise<Page<Workspace>>;
        open(input: { cwd: string }): Promise<{ id: string; projectId: string | null;
          refresh(): Promise<Workspace | null>; setTitle(title: string): Promise<unknown>;
          agents: { create(input: { config: AgentConfig; prompt?: string }): Promise<{ id: string }> } }>;
        archive(id: string): Promise<{ archivedAt: string | null; error: string | null }>;
      };
      agents: { list(options: ListOpts): Promise<Page<{ agent: { id: string; cwd: string; workspaceId?: string;
        status: Agent["status"]; attentionReason?: Agent["attentionReason"]; requiresAttention?: boolean;
        pendingPermissions: unknown[]; updatedAt: string; createdAt: string } }>> };
      terminals: { list(input: { workspaceId: string }): Promise<{ entries: unknown[] }> };
      config: { get(): Promise<{ config: { agentProfiles?: (AgentConfig & { id: string; model?: string })[] } }> };
      providers: { snapshot(): Promise<{ entries: { status: string; enabled: boolean; provider: string;
        models?: { id: string; isSelectable?: boolean }[] }[] }> };
      hosts: { list(): Promise<{ self?: { serverId: string } | null }> };
    };
  }
  export interface PluginHookContext extends PluginHandlerContext { signal: AbortSignal }
  export interface PluginServerContext {
    registerSettings<S>(def: Definition<S>): { read(): Promise<{ status: "ready"; values: S } | { status: "invalid"; error: string }> };
    handle<I, O>(contract: Contract<I, O>, handler: (input: I, ctx: PluginHandlerContext) => Promise<O>): void;
    addHook(name: "workspace.create.before" | "agent.create.before" | "agent.open.before",
      handler: (payload: unknown, ctx: PluginHandlerContext & { signal: AbortSignal }) => Promise<void>): () => void;
  }
}
