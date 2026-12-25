/**
 * Minimal ambient declarations for the Node built-ins used by the test suite.
 * The repository intentionally ships without node_modules (no @types/node),
 * so `tsc --noEmit` relies on these narrow shims. Production core code never
 * imports any of these modules (enforced by tests/core-purity.test.ts).
 */

declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined;
    run<R>(store: T, run: () => R): R;
  }
}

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
  interface Stats {
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    isFile(): boolean;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
  }
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function writeFileSync(path: string, data: string, encoding?: "utf8"): void;
  export function renameSync(oldPath: string, newPath: string): void;
  export function readdirSync(path: string): string[];
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[];
  export function existsSync(path: string): boolean;
  export function unlinkSync(path: string): void;
  export function mkdirSync(path: string, options?: { recursive: boolean }): void;
  export function rmdirSync(path: string): void;
  export function opendirSync(path: string): { closeSync(): void };
  export function lstatSync(path: string, options: { bigint: true }): { isDirectory(): boolean; dev: bigint; ino: bigint };
  export function lstatSync(path: string): Stats;
  export function statSync(path: string): Stats;
  export function realpathSync(path: string): string;
  export function symlinkSync(target: string, link: string): void;
  export function readlinkSync(path: string): string;
  export function chmodSync(path: string, mode: number): void;
  export function utimesSync(path: string, atime: number, mtime: number): void;
}

declare module "node:crypto" {
  export function randomUUID(): string;
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array, inputEncoding?: string): { digest(encoding: "hex"): string };
  };
}

declare module "node:fs/promises" {
  export function mkdtemp(prefix: string): Promise<string>;
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }): Promise<void>;
  export function writeFile(path: string, data: string, encoding?: "utf8"): Promise<void>;
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>;
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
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
  export function createRequire(filename: string): (specifier: string) => unknown;
  export const builtinModules: readonly string[];
  export function isBuiltin(moduleName: string): boolean;
}

declare module "node:child_process" {
  export function execFileSync(
    file: string,
    args: readonly string[],
    options: { cwd?: string; encoding: "utf8"; env?: Record<string, string | undefined>; stdio?: readonly ("ignore" | "pipe")[] },
  ): string;
}

declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  cwd(): string;
  exit(code?: number): never;
  stdout: { write(chunk: string): boolean };
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
};
declare function setInterval(callback: () => void, ms: number): { unref(): void };
declare function clearInterval(timer: ReturnType<typeof setInterval>): void;

declare module "node:fs/promises" {
  interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }
  interface Stats { isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean; dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }
  export function lstat(path: string): Promise<Stats>;
  export const stat: typeof lstat;
  export function readdir(path: string): Promise<string[]>;
  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>;
  export function readFile(path: string, encoding: "utf8"): Promise<string>;
  export function realpath(path: string): Promise<string>;
  export function readlink(path: string): Promise<string>;
  export function chmod(path: string, mode: number): Promise<void>;
  export function rename(from: string, to: string): Promise<void>;
  export function utimes(path: string, atime: number, mtime: number): Promise<void>;
  export const lutimes: typeof utimes;
  export function symlink(target: string, link: string, type?: "junction"): Promise<void>;
  export function unlink(path: string): Promise<void>;
  export function rmdir(path: string): Promise<void>;
  export function cp(from: string, to: string, options: { recursive: boolean }): Promise<void>;
}
declare module "node:child_process" {
  export function execFile(file: string, args: string[], options: {
    timeout: number; encoding: "utf8"; env: Record<string, string | undefined>; signal?: AbortSignal;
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
    parentWorkspaceId?: string | null;
    gitRuntime?: { currentBranch?: string | null; isPaseoOwnedWorktree?: boolean } | null;
    pinnedAt?: string | null; archivingAt: string | null; activityAt: string | null;
    createdAt?: string; lastUserMessageAt?: string | null; statusEnteredAt: string | null;
    diffStat?: Core["diffStat"]; scripts: { lifecycle: "running" | "stopped" }[];
    metadata?: Record<string, unknown> | null;
  }
  export type WorkspaceUpdate =
    | { kind: "upsert"; workspace: Workspace; subscriptionId?: string }
    | { kind: "remove"; id: string; subscriptionId?: string };
  interface ListOpts { includeBackground?: boolean; subscribe?: Record<string, never>; filter?: { includeArchived?: boolean }; page?: { limit: number; cursor?: string } }
  interface Page<T> { entries: T[]; pageInfo: { hasMore: boolean; nextCursor: string | null }; subscription?: { release(): Promise<void> }; subscriptionId?: string | null }
  interface AgentConfig { provider: string; modeId?: string; thinkingOptionId?: string }
  interface WorkspaceCreateSource {
    kind: "directory";
    path: string;
    projectId?: string;
  }
  interface WorktreeCreateSource {
    kind: "worktree";
    cwd?: string;
    projectId?: string;
    action?: "branch-off" | "checkout";
    branchName?: string;
    worktreeSlug?: string;
  }
  interface WorkspaceHandle {
    id: string;
    projectId: string | null;
    directory?: string | null;
    name?: string | null;
    metadata?: Record<string, unknown> | null;
    refresh(): Promise<Workspace | null>;
    setTitle(title: string): Promise<unknown>;
    setMetadata?(patch: Record<string, unknown>): Promise<unknown>;
    agents: { create(input: { config: AgentConfig; prompt?: string }): Promise<{ id: string }> };
  }
  export interface PaseoClientApi {
    projects: { list(): Promise<{ projects: { projectId: string; projectRootPath: string; projectDisplayName: string;
      projectKind: "git" | "non_git" | "directory" }[] }> };
    workspaces: {
      list(options: ListOpts): Promise<Page<Workspace>>;
      subscribe?(handler: (update: WorkspaceUpdate) => void): () => void;
      open(input: { cwd: string }): Promise<WorkspaceHandle>;
      create?(input: {
        source: WorkspaceCreateSource | WorktreeCreateSource;
        idempotencyKey?: string;
        title?: string;
        metadata?: Record<string, unknown>;
      }): Promise<WorkspaceHandle>;
      archive(id: string): Promise<{ archivedAt: string | null; error: string | null }>;
    };
    agents: {
      list(options: ListOpts): Promise<Page<{ agent: { id: string; cwd: string; workspaceId?: string;
        status: Agent["status"]; attentionReason?: Agent["attentionReason"]; requiresAttention?: boolean;
        pendingPermissions: unknown[]; updatedAt: string; createdAt: string; archivedAt?: string | null;
        labels?: Record<string, string | null>; backgroundWork?: { count?: number; runningCount?: number } } }>>;
      ref?(id: string): { queue?: { list(): Promise<{ held?: boolean; items: unknown[] }> } };
    };
    terminals: { list(input: { workspaceId: string }): Promise<{ entries: unknown[] }> };
    config: { get(): Promise<{ config: { agentProfiles?: (AgentConfig & { id: string; model?: string })[] } }> };
    providers: { snapshot(): Promise<{ entries: { status: string; enabled: boolean; provider: string;
      models?: { id: string; isSelectable?: boolean }[] }[] }> };
    hosts: { list(): Promise<{ self?: { serverId: string } | null }> };
  }
  export interface PluginHandlerContext {
    paseo: PaseoClientApi;
  }
  export interface PluginHookContext extends PluginHandlerContext { signal: AbortSignal }
  export type PluginHookName =
    | "workspace.create.before"
    | "workspace.create.after"
    | "workspace.archive.after"
    | "worktree.create.before"
    | "worktree.create.after"
    | "agent.create.before"
    | "agent.create.after"
    | "agent.open.before"
    | "agent.close.after"
    | "agent.archive.after"
    | "agent.turn.before"
    | "agent.turn.after"
    | "agent.permission.before"
    | "agent.permission.after"
    | "terminal.create.before"
    | "command.run.before";
  export interface PluginServerContext {
    registerSettings<S>(def: Definition<S>): { read(): Promise<{ status: "ready"; values: S } | { status: "invalid"; error: string }> };
    handle<I, O>(contract: Contract<I, O>, handler: (input: I, ctx: PluginHandlerContext) => Promise<O>): void;
    addHook(name: PluginHookName,
      handler: (payload: unknown, ctx: PluginHookContext) => unknown): () => void;
  }
}

declare module "node:test" {
  export function test(name: string, options: {skip: boolean | string}, fn: () => Promise<void>): Promise<void>;
}
declare module "node:fs/promises" {
  export function cp(from: string, to: string, options: {recursive: boolean; filter(path: string): boolean}): Promise<void>;
}

declare module "react" {
  export type SetState<T> = (next: T | ((previous: T) => T)) => void;
  export function useState<T>(initial: T): [T, SetState<T>];
  export function useEffect(effect: () => void | (() => void), dependencies?: readonly unknown[]): void;
  export function useLayoutEffect(effect: () => void | (() => void), dependencies?: readonly unknown[]): void;
  export function useRef<T>(initial: T): { current: T };
}
declare module "node:vm" {
  export interface Context { [key: string]: unknown }
  export function createContext<T extends object>(sandbox?: T): T & Context;
  export function runInContext(code: string, context: Context): unknown;
  export function runInNewContext(code: string, sandbox?: object): unknown;
}
declare module "react/jsx-runtime" {
  export namespace JSX {
    interface Element {}
    interface IntrinsicAttributes {key?: string | number}
    interface ElementChildrenAttribute {children: unknown}
  }
}
declare module "react-native" {
  type Props = {children?: unknown; style?: object; selectable?: boolean; accessibilityRole?: string; accessibilityLabel?: string;
    onLayout?(e: {nativeEvent: {layout: {y: number}}}): void; accessibilityState?: object; disabled?: boolean; onPress?(): void};
  export function Text(props: Props): import("react/jsx-runtime").JSX.Element;
  export const View: typeof Text, Pressable: typeof Text;
  export interface TextInput { focus(): void }
  export interface ScrollView {scrollTo(options: {y: number; animated: boolean}): void}
}
declare module "@getpaseo/plugin/client" {
  import type { Contract, Definition } from "@getpaseo/plugin";
  import type { PaseoClientApi } from "@getpaseo/plugin/server";
  export interface PluginHostSummary {
    readonly serverId: string;
    readonly label: string;
    readonly status: "idle" | "connecting" | "online" | "offline" | "error";
  }
  export function useHosts(): readonly PluginHostSummary[];
  export function getPaseoClient(serverId: string): PaseoClientApi;
  export function useRpc<I,O>(contract: Contract<I,O>): (input: I) => Promise<O>;
  export function useSettings<S>(definition: Definition<S>): (
    { status: "ready"; values: S; revision: string } | { status: "loading" } | { status: "error" | "invalid"; error: string }
  ) & { saving: boolean; saveError: string | null; save(values: S, revision: string): Promise<boolean> };
  export type PluginText = object | string;
  export interface Messages<K extends string> {resources: {en: Record<K,string>}; message(key: K): PluginText}
  export function defineTranslations<K extends string>(def: {resources: {en: Record<K,string>; "zh-CN": Record<K,string>}}): Messages<K>;
  export function useTranslation<K extends string>(messages: Messages<K>): {t(key: K): string; locale: string};
  export interface PluginHostProps {
    host: {id: string; label: string}; layout: {compact: boolean; platform: "web" | "android" | "ios"};
    theme: {colors: Record<"foreground" | "foregroundMuted" | "border" | "accent" | "accentForeground" | "surface0" | "surface1" | "surface2" | "statusWarning" | "statusDanger" | "statusSuccess", string>};
  }
  export interface PluginSurfaceProps extends PluginHostProps {
    navigation?: {
      supportsFocusHost?: boolean;
      openWorkspace(input: {workspaceId: string; serverId?: string; focusHost?: boolean}): void;
      openAgent(input: {agentId: string; serverId?: string; focusHost?: boolean}): void;
    }
  }
  interface Location {screenId: string; params?: Record<string,string>}
  export interface PluginScreenProps extends PluginSurfaceProps { params: Record<string,string> }
  export interface PluginPopoverProps extends PluginHostProps {close(): void; openScreen(input: Location): void}
  export interface PluginSidebarItemProps extends PluginHostProps {
    currentScreen: Location | null; openScreen(input: Location): void; openPopover(component: Component<PluginPopoverProps>): void
  }
  type Component<P> = (props: P) => unknown;
  type Cleanup = () => void | Promise<void>;
  interface CommandContext {rpc<I,O>(contract: Contract<I,O>, input: I): Promise<O>; openScreen(input: Location): void}
  interface WorkspaceContext extends CommandContext { workspace: {directory: string; hostId?: string; ref?: {hostId?: string}} }
  interface Item<P> {id: string; title: PluginText; Component: Component<P>}
  export interface PluginClientContext extends CommandContext {
    i18n: { readonly locale: string; t<K extends string>(messages: Messages<K>, key: K): string };
    addScreen(item: Item<PluginScreenProps>): Cleanup;
    addSidebarHeaderItem(item: Item<PluginSidebarItemProps>): Cleanup;
    addSettingsScreen(item: Item<PluginSurfaceProps> & {icon: string}): Cleanup;
    addCommandCenterItem(item: {id: string; title: PluginText; icon: string} & (
      {context: "global"; onSelect(ctx: CommandContext): void} | {context: "workspace"; onSelect(ctx: WorkspaceContext): void}
    )): Cleanup;
    addSlashCommand(item: {name: string; context: "workspace" | "agent"; description: PluginText; argumentHint: PluginText;
      onSubmit(ctx: WorkspaceContext & {args: string}): void}): Cleanup;
  }
}
declare module "@getpaseo/plugin/client/ui" {
  type Element = import("react/jsx-runtime").JSX.Element;
  type Box = {children?: unknown};
  export type StyleProp<T> = T | readonly StyleProp<T>[] | null | undefined | false;
  type Dimension = number | `${number}%` | "auto";
  export interface ViewStyle {
    flex?: number; flexGrow?: number; flexShrink?: number; flexBasis?: Dimension; flexDirection?: "row" | "column";
    flexWrap?: "wrap" | "nowrap"; alignItems?: "flex-start" | "flex-end" | "center" | "stretch"; gap?: number;
    width?: Dimension; height?: Dimension; minHeight?: Dimension; maxHeight?: Dimension;
    padding?: number; paddingHorizontal?: number; paddingVertical?: number; margin?: number;
    backgroundColor?: string; borderColor?: string; borderWidth?: number; borderRadius?: number;
  }
  export interface TextStyle extends ViewStyle { color?: string; fontSize?: number; fontWeight?: "normal" | "bold" }
  export function ScrollView(props: Box & {ref?: {current: import("react-native").ScrollView | null}; style?: StyleProp<ViewStyle>;
    keyboardShouldPersistTaps?: "always" | "never" | "handled" | boolean; contentContainerStyle?: StyleProp<ViewStyle>}): Element;
  export function TextInput(props: {autoFocus?: boolean; accessibilityLabel?: string; placeholder?: string; placeholderTextColor?: string;
    ref?: {current: import("react-native").TextInput | null}; style?: StyleProp<TextStyle>; value: string; onChangeText(text: string): void;
    blurOnSubmit?: boolean; submitBehavior?: "submit" | "blurAndSubmit" | "newline"; returnKeyType?: "done" | "go" | "next" | "search" | "send";
    onSubmitEditing?(e: {nativeEvent: {text: string}}): void;
    onKeyPress?(e: {nativeEvent: {key: string}; preventDefault(): void}): void}): Element;
  export function Modal(props: Box & {title: string; open: boolean; onOpenChange(value: boolean): void}): Element;
  export namespace Modal {function Content(props: Box): Element}
  export function useToast(): {show(message: string, options?: {variant?: string}): void};
  export function SidebarRow(props: {icon: string; label: string; active: boolean; onPress(): void; trailing?: unknown}): Element;
  export function SettingsSection(props: Box & {title: string}): Element;
  export function SettingsRow(props: Box & {label: string}): Element;
  export function SettingsCard(props: Box): Element;
  export function SettingsInput(props: {label: string; initialValue: string; onChangeText(text: string): void}): Element;
  export function SettingsSwitch(props: {label: string; value: boolean; onValueChange(value: boolean): void}): Element;
  export function SettingsSelect<T extends string>(props: {label: string; value: T; options: readonly {value: T; label: string}[]; onValueChange(value: T): void}): Element;
  export function SettingsAction(props: {label: string; hint?: string; actionLabel: string; disabled?: boolean; error?: string | null; onPress(): void}): Element;
}
declare module "node:module" {
  type LoadResult = {format: string; source: unknown; shortCircuit?: boolean};
  type Load = (url: string, context: object) => LoadResult;
  export function registerHooks(hooks: {
    resolve(specifier: string, context: ResolveContext, next: Resolve): {url: string; shortCircuit?: boolean};
    load(url: string, context: object, next: Load): LoadResult;
  }): void;
}
