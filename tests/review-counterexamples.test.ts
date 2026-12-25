import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runtimeApp } from "./setup.ts";

const { trySettings } = await import("../shared/settings.ts");
const { REMOTE_CREATE_METADATA_KEY, buildRemoteCreateAck } = await import("../shared/try-core/index.ts");

type Props = Record<string, unknown>;
type Element = { type: string | ((props: never) => unknown); props: Props; key?: string };
type Cell = { value?: unknown; deps?: readonly unknown[]; cleanup?: () => void; layout?: boolean };
type Root = { dirty: boolean; renders: number; layoutEffects: (() => void)[]; effects: (() => void)[]; postUnmountUpdates: number };
type Slot = { cells: Cell[]; cursor: number; mounted: boolean; root: Root };

let active: Slot | undefined;
function cell() {
  if (!active) throw Error("hook outside component");
  return active.cells[active.cursor++] ??= {};
}

const hooks = {
  useState(value: unknown) {
    const c = cell();
    if (!("value" in c)) c.value = value;
    const owner = active!;
    return [c.value, (next: unknown) => {
      if (!owner.mounted) { owner.root.postUnmountUpdates++; return; }
      const update = typeof next === "function" ? next as (v: unknown) => unknown : () => next;
      const resolved = update(c.value);
      owner.root.dirty ||= !Object.is(c.value, resolved);
      c.value = resolved;
    }];
  },
  useRef(value: unknown) { const c = cell(); return c.value ??= { current: value }; },
  useEffect(effect: () => void | (() => void), deps?: unknown[]) {
    const c = cell();
    c.layout = false;
    if (c.deps && deps?.every((v, i) => Object.is(c.deps![i], v))) return;
    c.deps = deps;
    active!.root.effects.push(() => { c.cleanup?.(); c.cleanup = effect() || undefined; });
  },
  useLayoutEffect(effect: () => void | (() => void), deps?: unknown[]) {
    const c = cell();
    c.layout = true;
    if (c.deps && deps?.every((v, i) => Object.is(c.deps![i], v))) return;
    c.deps = deps;
    active!.root.layoutEffects.push(() => { c.cleanup?.(); c.cleanup = effect() || undefined; });
  },
};

const toastLog: string[] = [];
const rpcCalls: { name: string; input: Props }[] = [];
const rpcHandlers: Record<string, (input: Props) => unknown> = {};
const rpcBindings = new Map<string, (input: unknown) => Promise<unknown>>();
let currentHosts: { serverId: string; label: string; status: "online" | "offline" | "connecting" }[] = [];
const remoteClients = new Map<string, Props>();
const settingsState: {
  status: "loading" | "ready" | "error" | "invalid";
  values: ReturnType<typeof trySettings.schema.parse>;
  revision: string;
  saving: boolean;
  saveError: string | null;
  error?: string;
  save: (values: Props, revision: string) => Promise<boolean>;
} = {
  status: "ready",
  values: trySettings.schema.parse({}),
  revision: "r1",
  saving: false,
  saveError: null,
  error: undefined,
  save: async (values: Props, revision: string) => {
    settingsState.values = trySettings.schema.parse(values);
    rpcCalls.push({ name: "settings.save", input: { values: settingsState.values, revision } });
    return true;
  },
};

const sdk = {
  useHosts: () => currentHosts,
  getPaseoClient: (serverId: string) => {
    const client = remoteClients.get(serverId);
    if (!client) throw new Error(`Offline host: ${serverId}`);
    return client;
  },
  useSettings: () => settingsState,
  useRpc(contract: { name: string; input: { parse(v: unknown): Props } }) {
    if (!rpcBindings.has(contract.name)) {
      rpcBindings.set(contract.name, async (input: unknown) => {
        const parsed = contract.input.parse(input);
        rpcCalls.push({ name: contract.name, input: parsed });
        return rpcHandlers[contract.name]!(parsed);
      });
    }
    return rpcBindings.get(contract.name)!;
  },
  defineTranslations: (def: { resources: Record<string, Record<string, string>> }) => ({
    ...def,
    message: (key: string) => def.resources.en[key],
  }),
  useTranslation: (def: { resources: Record<string, Record<string, string>> }) => ({
    locale: "en",
    t: (key: string) => def.resources.en[key],
  }),
};

const jsx = (type: Element["type"], props: Props, key?: string): Element => ({ type, props, key });
const Modal = Object.assign((props: Props) => jsx("Modal", props), { Content: "Modal.Content" });
const ui = Object.assign(
  Object.fromEntries(
    ["SidebarRow", "TextInput", "ScrollView", "SettingsSection", "SettingsCard", "SettingsRow",
      "SettingsInput", "SettingsSwitch", "SettingsSelect", "SettingsAction"].map(name => [name, name]),
  ),
  { Modal, useToast: () => ({ show: (msg: string) => toastLog.push(msg) }) },
);

const modules: Record<string, Props> = {
  react: hooks,
  "react/jsx-runtime": { jsx, jsxs: jsx },
  "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
  "@getpaseo/plugin/client": sdk,
  "@getpaseo/plugin/client/ui": ui,
};
Object.assign(globalThis, { reviewCounterexampleModules: modules });
const { loadEsbuild } = await import(join(runtimeApp, "node_modules/@getpaseo/server/dist/server/server/plugins/compiler-esbuild.js"));
const esbuild = loadEsbuild();
registerHooks({
  resolve(specifier, context, next) {
    if (modules[specifier]) {
      const source = Object.keys(modules[specifier])
        .map(k => `export const ${k}=globalThis.reviewCounterexampleModules[${JSON.stringify(specifier)}].${k}`)
        .join("\n");
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith(".tsx")) return next(url, context);
    const result = esbuild.transformSync(readFileSync(fileURLToPath(url), "utf8"), { loader: "tsx", jsx: "automatic", format: "esm" });
    return { format: "module", source: result.code, shortCircuit: true };
  },
});

const { default: contributeClient } = await import("../index.client.tsx");
const { TryScreen } = await import("../client/try-screen.tsx");
const { TryQuickPopover } = await import("../client/sidebar-header.tsx");

function mount<P extends object>(component: (props: P) => unknown, props: P) {
  const root: Root = { dirty: false, renders: 0, layoutEffects: [], effects: [], postUnmountUpdates: 0 };
  const slots = new Map<string, Slot>();
  const visited = new Set<string>();
  let nodes: Element[] = [];
  let currentProps = props;
  function visit(child: unknown, path: string) {
    if (Array.isArray(child)) { child.forEach((v, i) => visit(v, `${path}/${(v as Element | null)?.key ?? i}`)); return; }
    if (!child || typeof child !== "object") return;
    const el = child as Element;
    if (typeof el.type === "function") {
      const id = `${path}/${el.type.name}/${el.key ?? ""}`;
      visited.add(id);
      if (!slots.has(id)) slots.set(id, { cells: [], cursor: 0, mounted: true, root });
      active = slots.get(id)!;
      active.cursor = 0;
      const rendered = (el.type as (p: Props) => unknown)(el.props);
      active = undefined;
      visit(rendered, id);
    } else {
      nodes.push(el);
      visit(el.props.children, `${path}/body`);
      visit(el.props.trailing, `${path}/trailing`);
    }
  }
  function render(nextProps?: P) {
    if (nextProps) currentProps = nextProps;
    root.dirty = false;
    root.renders += 1;
    nodes = [];
    visited.clear();
    root.layoutEffects = [];
    root.effects = [];
    visit(jsx(component as (p: never) => unknown, currentProps as unknown as Props), "root");
    for (const [id, slot] of slots) {
      if (!visited.has(id)) {
        slots.delete(id);
        slot.mounted = false;
        for (const c of slot.cells) { c.cleanup?.(); c.cleanup = undefined; }
      }
    }
    for (const eff of root.layoutEffects) eff();
    for (const eff of root.effects) eff();
  }
  render();
  return {
    render,
    renders: () => root.renders,
    isDirty: () => root.dirty,
    all: (type: string) => nodes.filter(n => n.type === type).map(n => n.props),
    texts: () => nodes.filter(n => n.type === "Text").map(n => [n.props.children].flat(Infinity).filter(Boolean).join("")),
    find(type: string, label?: string) {
      const hit = nodes.find(n => n.type === type && (!label || n.props.accessibilityLabel === label || n.props.label === label));
      assert.ok(hit, `Missing ${type} ${label ?? ""}`);
      return hit.props;
    },
    /** Strictly asserts render convergence (fails on infinite render loops instead of silently truncating). */
    async settle(maxTicks = 12) {
      for (let i = 0; i < maxTicks; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 0));
        if (root.dirty) render();
        else if (i > 1) return;
      }
      assert.equal(root.dirty, false, `Component failed to converge after ${maxTicks} ticks (${root.renders} renders)`);
    },
    unmount() {
      for (const slot of slots.values()) {
        slot.mounted = false;
        for (const c of slot.cells) { c.cleanup?.(); c.cleanup = undefined; }
      }
    },
    postUnmountUpdates: () => root.postUnmountUpdates,
  };
}

function makeCatalog(name = "demo") {
  const item = {
    id: `try:/local/${name}`, tier: "try", basename: name, displayName: name, datePrefix: null,
    realPath: `/local/${name}`, entryPath: `/local/${name}`, aliasPaths: [`/local/${name}`],
    isSymlink: false, graduatedFromTryName: null, isGitRepo: true, isGitWorktree: false,
    deviceId: 1, mtimeMs: 1000, ctimeMs: 1000, diskActivityMs: 1000, diskProbeComplete: true,
    effectiveActivityMs: 1000, projectIds: ["p_local"], workspaces: [], agents: [], aggregateState: "idle",
  };
  return {
    intent: { kind: "browse" },
    synthesizedAction: { action: "create", basename: "2026-12-14-new", targetPath: "/local/2026-12-14-new", query: "new" },
    entries: [{ item, score: 10, highlightPositions: [], matchedField: null }],
    quarantinedCount: 0,
    rootErrors: [],
    observationComplete: true,
    idleCandidateCount: 0,
    stats: { totalTries: 1, totalCode: 0, activeTryWorkspaces: 0 },
  };
}

function baseProps(overrides: Props = {}) {
  const colors = Object.fromEntries(
    ["foreground", "foregroundMuted", "border", "accent", "accentForeground", "surface0",
      "surface1", "surface2", "statusWarning", "statusDanger", "statusSuccess"].map(k => [k, k]),
  ) as Record<"foreground" | "foregroundMuted" | "border" | "accent" | "accentForeground" | "surface0"
    | "surface1" | "surface2" | "statusWarning" | "statusDanger" | "statusSuccess", string>;
  return {
    host: { id: "host-a", label: "MacBook" },
    layout: { compact: false, platform: "web" as const },
    theme: { colors },
    params: {} as Record<string, string>,
    navigation: {
      supportsFocusHost: true,
      openWorkspace: () => {},
      openAgent: () => {},
    },
    ...overrides,
  };
}

function reset() {
  toastLog.length = 0;
  rpcCalls.length = 0;
  remoteClients.clear();
  settingsState.status = "ready";
  settingsState.error = undefined;
  settingsState.values = trySettings.schema.parse({});
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
  ];
  rpcHandlers["try.catalog.query"] = () => makeCatalog("demo");
  rpcHandlers["try.intent.execute"] = () => ({
    workspaceId: "ws_local", projectId: "p_local", agentId: null, cwd: "/local/demo", createdNew: true, warning: null,
  });
}

test("A1: removed pinned/temporary target stays visible with offline warning and allows explicit switch back to local (plus legacy /try follows local)", async () => {
  reset();
  currentHosts = [{ serverId: "host-a", label: "MacBook", status: "online" }];
  settingsState.values = trySettings.schema.parse({ defaultTargetHostId: "removed-host" });

  // Main screen must NOT hide DevicePicker when pinned target was removed!
  const screen = mount(TryScreen, baseProps());
  await screen.settle();
  assert.ok(screen.texts().some(t => t.includes("removed-host")));
  assert.ok(screen.texts().some(t => t.includes("Selected target device is offline")));
  (screen.find("Pressable", "Target: removed-host (Default)").onPress as () => void)();
  screen.render();
  (screen.find("Pressable", "MacBook").onPress as () => void)();
  screen.render();
  await screen.settle();
  assert.ok(screen.texts().some(t => t.includes("MacBook ▾")));
  screen.unmount();

  // Quick popover must also keep DevicePicker visible so user is never locked out.
  const pop = mount(TryQuickPopover, { ...baseProps(), close() {}, openScreen() {} });
  await pop.settle();
  (pop.find("Pressable", "Target: removed-host (Default)").onPress as () => void)();
  pop.render();
  (pop.find("Pressable", "MacBook").onPress as () => void)();
  pop.render();
  await pop.settle();
  assert.ok(pop.texts().some(t => t.includes("MacBook ▾")));
  pop.unmount();

  // Legacy 0.15.2 /try (workspace has no hostId) must follow local host, NOT pinned remote default!
  const slashScreens: Props[] = [];
  let slashHandler: ((ctx: Props) => void) | undefined;
  const dispose = contributeClient({
    i18n: { locale: "en", t: (_m: unknown, k: string) => k },
    rpc: async () => ({}),
    openScreen() {},
    addScreen: () => () => {},
    addSidebarHeaderItem: () => () => {},
    addSettingsScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addSlashCommand: (item: { onSubmit(ctx: Props): void }) => { slashHandler = item.onSubmit; return () => {}; },
  } as never);
  slashHandler!({ args: "legacy", workspace: { directory: "/local/demo" }, openScreen: (s: Props) => slashScreens.push(s) });
  await dispose();
  const slashScreen = mount(TryScreen, baseProps({ params: slashScreens[0]!.params as Record<string, string> }));
  await slashScreen.settle();
  assert.ok(slashScreen.texts().some(t => t.includes("MacBook ▾")));
  slashScreen.unmount();

  // Adjacent A1 checks: wt from Other devices returning to local forces refresh; Other devices open blocked while busy.
  reset();
  let localQueryCalls = 0;
  let resolveLocalOpen!: (v: unknown) => void;
  rpcHandlers["try.catalog.query"] = () => { localQueryCalls += 1; return makeCatalog("demo"); };
  rpcHandlers["try.intent.execute"] = () => new Promise(resolve => { resolveLocalOpen = resolve; });
  remoteClients.set("host-b", {
    projects: { list: async () => ({ projects: [{ projectId: "p_b", projectRootPath: "/b/r", projectDisplayName: "r", projectKind: "git" }] }) },
    workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });
  const wtScreen = mount(TryScreen, baseProps({ params: { hostId: "host-b", queryNonce: "wt1" } }));
  await wtScreen.settle();
  const queriesBeforeWt = localQueryCalls;
  // Click Worktree on local MacBook row inside Other devices -> switches to host-a and forces local refresh.
  const wtButtons = wtScreen.all("Pressable").filter(p => p.accessibilityLabel === "🌿 Worktree");
  assert.ok(wtButtons.length >= 2);
  (wtButtons[1]!.onPress as () => void)();
  wtScreen.render();
  await wtScreen.settle();
  assert.ok(localQueryCalls > queriesBeforeWt, "returning to local via Other devices Worktree must refresh local catalog");
  // Start a slow local open, then verify Other devices Open is ignored while submitting.
  (wtScreen.find("Pressable", "Open").onPress as () => void)();
  wtScreen.render();
  const otherOpens = wtScreen.all("Pressable").filter(p => p.accessibilityLabel === "Open");
  if (otherOpens.length > 1) (otherOpens[1]!.onPress as () => void)();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 1);
  resolveLocalOpen({ workspaceId: "w", projectId: "p", agentId: null, cwd: "/local/demo", createdNew: false, warning: null });
  await wtScreen.settle();
  wtScreen.unmount();
});

test("B1: remote target converges cleanly without infinite setMarked([]) re-render loop", async () => {
  reset();
  remoteClients.set("host-b", {
    projects: { list: async () => ({ projects: [{ projectId: "p1", projectRootPath: "/b/app", projectDisplayName: "app", projectKind: "git" }] }) },
    workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });
  const screen = mount(TryScreen, baseProps({ params: { hostId: "host-b", queryNonce: "q1" } }));
  await screen.settle(12);
  assert.equal(screen.isDirty(), false);
  assert.ok(screen.renders() <= 6, `expected <= 6 renders, got ${screen.renders()}`);
  screen.unmount();
});

test("B2: delayed explicit Create on local & remote (Main Screen & Quick Popover) does NOT self-cancel, prevents double submit, and navigates once", async () => {
  reset();
  let resolveLocal!: (v: unknown) => void;
  let localExecCount = 0;
  rpcHandlers["try.intent.execute"] = () => {
    localExecCount += 1;
    return new Promise(resolve => { resolveLocal = resolve; });
  };

  // 1. Main Screen local delayed Create (with intermediate busy render!).
  const navLocal: Props[] = [];
  const screen = mount(TryScreen, baseProps({
    navigation: { openWorkspace: (v: Props) => navLocal.push(v), openAgent: (v: Props) => navLocal.push(v) },
  }));
  await screen.settle();
  (screen.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
  screen.render(); // commits busy=true + epoch+1 BEFORE RPC resolves!
  // Second click while in-flight is ignored.
  (screen.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
  resolveLocal({ workspaceId: "ws_delayed_local", projectId: "p1", agentId: null, cwd: "/local/x", createdNew: true, warning: null });
  await screen.settle();
  assert.equal(localExecCount, 1);
  assert.deepEqual(navLocal, [{ workspaceId: "ws_delayed_local", serverId: "host-a" }]);
  screen.unmount();

  // 2. Main Screen remote delayed Create.
  let resolveRemote!: (v: unknown) => void;
  let remoteCreateCount = 0;
  remoteClients.set("host-b", {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      create: (input: Props) => {
        remoteCreateCount += 1;
        const meta = input.metadata as Record<string, { nonce: string; idempotencyKey: string; intent: { action: "create" } }>;
        const req = meta[REMOTE_CREATE_METADATA_KEY]!;
        const targetPath = "/remote/tries/2026-12-14-delayed";
        const ack = buildRemoteCreateAck({
          nonce: req.nonce, idempotencyKey: req.idempotencyKey, targetServerId: "host-b",
          targetPath, basename: "2026-12-14-delayed", action: req.intent.action, warning: null,
        });
        return new Promise(resolve => {
          resolveRemote = () => resolve({
            id: "ws_delayed_remote", projectId: "p_b", directory: targetPath,
            metadata: { [REMOTE_CREATE_METADATA_KEY]: ack }, refresh: async () => null,
            agents: { create: async () => ({ id: "agt_b" }) },
          });
        });
      },
    },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });
  const navRemote: Props[] = [];
  const rScreen = mount(TryScreen, baseProps({
    params: { hostId: "host-b", queryNonce: "r1" },
    navigation: { openWorkspace: (v: Props) => navRemote.push(v), openAgent: (v: Props) => navRemote.push(v) },
  }));
  await rScreen.settle();
  (rScreen.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
  rScreen.render(); // commits busy=true + epoch+1 BEFORE remote create resolves!
  resolveRemote(undefined);
  await rScreen.settle();
  assert.equal(remoteCreateCount, 1);
  assert.deepEqual(navRemote, [{ workspaceId: "ws_delayed_remote", serverId: "host-b" }]);
  rScreen.unmount();

  // 3. Quick Popover remote delayed Create.
  const popScreens: Props[] = [];
  const pop = mount(TryQuickPopover, {
    ...baseProps(),
    close() {},
    openScreen: (s: unknown) => { popScreens.push(s as Props); },
  });
  await pop.settle();
  (pop.find("Pressable", "Target: MacBook (Default)").onPress as () => void)();
  pop.render();
  (pop.find("Pressable", "Linux Box").onPress as () => void)();
  pop.render();
  await pop.settle();
  (pop.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
  pop.render(); // commits busy=true + epoch+1 BEFORE remote create resolves!
  resolveRemote(undefined);
  await pop.settle();
  assert.equal(remoteCreateCount, 2);
  assert.equal(popScreens.length, 1);
  assert.equal((popScreens[0]!.params as Record<string, string>).jumpWorkspaceId, "ws_delayed_remote");
  assert.equal((popScreens[0]!.params as Record<string, string>).jumpHostId, "host-b");
  pop.unmount();
});

test("B3: partial remote list failure (projects or workspaces fails) or empty registered-only scan NEVER auto-creates on Enter in Main Screen or Quick Popover", async () => {
  reset();
  let remoteCreates = 0;
  remoteClients.set("host-b", {
    projects: { list: async () => { throw new Error("projects failed"); } },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      create: async () => { remoteCreates += 1; throw new Error("must not auto-create"); },
    },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });

  // Main screen: Enter with partial remote failure must NOT create!
  const screen = mount(TryScreen, baseProps({ params: { hostId: "host-b", q: "phantom", queryNonce: "b3" } }));
  await screen.settle();
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter" },
    preventDefault() {},
  });
  await screen.settle();
  assert.equal(remoteCreates, 0);
  screen.unmount();

  // Even when remote scan succeeds (observationComplete=true) with 0 registered matches, implicit Enter must NOT treat registered-only as full disk scan!
  remoteClients.set("host-b", {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      create: async () => { remoteCreates += 1; throw new Error("must not auto-create"); },
    },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });
  const screen2 = mount(TryScreen, baseProps({ params: { hostId: "host-b", q: "maybe-on-disk", queryNonce: "b3b" } }));
  await screen2.settle();
  (screen2.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter" },
    preventDefault() {},
  });
  await screen2.settle();
  assert.equal(remoteCreates, 0);
  screen2.unmount();
});

function makeB4RemoteHostApi(
  onCaptureResolver: (fn: (v: unknown) => void) => void,
  onAgentCreated: () => void,
) {
  return {
    projects: { list: async () => ({ projects: [{ projectId: "p_b", projectRootPath: "/b/repo", projectDisplayName: "repo", projectKind: "git" }] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      open: async ({ cwd }: { cwd: string }) => ({
        id: "ws_b_open", projectId: "p_b", directory: cwd, refresh: async () => null,
        agents: { create: async () => { onAgentCreated(); return { id: "agt_stale" }; } },
      }),
      create: async (input: Props) => {
        const source = input.source as { kind: string; cwd?: string };
        if (source.kind === "worktree") {
          return {
            id: "ws_b_wt", projectId: "p_b", directory: "/b/wt/demo", refresh: async () => null,
            agents: { create: async () => { onAgentCreated(); return { id: "agt_stale" }; } },
          };
        }
        const meta = input.metadata as Record<string, { nonce: string; idempotencyKey: string; intent: { action: "create" } }>;
        const req = meta[REMOTE_CREATE_METADATA_KEY]!;
        const targetPath = "/b/tries/2026-12-14-b4";
        const ack = buildRemoteCreateAck({
          nonce: req.nonce, idempotencyKey: req.idempotencyKey, targetServerId: "host-b",
          targetPath, basename: "2026-12-14-b4", action: req.intent.action, warning: null,
        });
        return {
          id: "ws_b_new", projectId: "p_b", directory: targetPath,
          metadata: { [REMOTE_CREATE_METADATA_KEY]: ack }, refresh: async () => null,
          agents: { create: async () => { onAgentCreated(); return { id: "agt_stale" }; } },
        };
      },
    },
    config: { get: () => new Promise(resolve => { onCaptureResolver(resolve); }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  };
}

test("B4: switching host via /try while awaiting remote agent profile cancels agent creation across open, create, and worktree", async () => {
  reset();
  let resolveConfig!: (v: unknown) => void;
  let agentsCreated = 0;
  const navEvents: Props[] = [];
  remoteClients.set("host-b", makeB4RemoteHostApi(fn => { resolveConfig = fn; }, () => { agentsCreated += 1; }));

  // 1. Main Screen open (+ Agent): switch via /try during config.get() cancels agent creation & navigation.
  const initialProps = baseProps({
    params: { hostId: "host-b", queryNonce: "b4-1" },
    navigation: { openWorkspace: (v: Props) => navEvents.push(v), openAgent: (v: Props) => navEvents.push(v) },
  });
  const screen = mount(TryScreen, initialProps);
  await screen.settle();
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter", shiftKey: true },
    preventDefault() {},
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  screen.render({ ...initialProps, params: { hostId: "host-a", q: "new-home", queryNonce: "b4-2" } });
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "m" }] } });
  await screen.settle();
  assert.equal(agentsCreated, 0, "open: must NOT create stale agent after host switched during config.get()");
  assert.equal(navEvents.length, 0, "open: must NOT navigate after host switched during config.get()");
  screen.unmount();

  // 2. Main Screen remote create (+ Agent): switch via /try during config.get() cancels agent creation & navigation.
  const createProps = baseProps({
    params: { hostId: "host-b", q: "brand-new", queryNonce: "b4-3" },
    navigation: { openWorkspace: (v: Props) => navEvents.push(v), openAgent: (v: Props) => navEvents.push(v) },
  });
  const createScreen = mount(TryScreen, createProps);
  await createScreen.settle();
  (createScreen.find("Pressable", "Create and start Agent").onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  createScreen.render({ ...createProps, params: { hostId: "host-a", q: "switched", queryNonce: "b4-4" } });
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "m" }] } });
  await createScreen.settle();
  assert.equal(agentsCreated, 0, "create: must NOT create stale agent after host switched during config.get()");
  assert.equal(navEvents.length, 0, "create: must NOT navigate after host switched during config.get()");
  createScreen.unmount();

  // 3. Main Screen remote worktree (+ Agent): switch via /try during config.get() cancels agent creation & navigation.
  const wtProps = baseProps({
    params: { hostId: "host-b", q: "wt repo fix", queryNonce: "b4-5" },
    navigation: { openWorkspace: (v: Props) => navEvents.push(v), openAgent: (v: Props) => navEvents.push(v) },
  });
  const wtScreen = mount(TryScreen, wtProps);
  await wtScreen.settle();
  (wtScreen.find("Pressable", "Create and start Agent").onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  wtScreen.render({ ...wtProps, params: { hostId: "host-a", q: "switched-wt", queryNonce: "b4-6" } });
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "m" }] } });
  await wtScreen.settle();
  assert.equal(agentsCreated, 0, "wt: must NOT create stale agent after host switched during config.get()");
  assert.equal(navEvents.length, 0, "wt: must NOT navigate after host switched during config.get()");
  wtScreen.unmount();

  // 4. Quick Popover (+ Agent): unmounting popover during config.get() cancels agent creation & jump!
  const popJumps: Props[] = [];
  const pop = mount(TryQuickPopover, { ...baseProps(), close() {}, openScreen: (s: unknown) => { popJumps.push(s as Props); } });
  await pop.settle();
  (pop.find("Pressable", "Target: MacBook (Default)").onPress as () => void)();
  pop.render();
  (pop.find("Pressable", "Linux Box").onPress as () => void)();
  pop.render();
  await pop.settle();
  (pop.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter", shiftKey: true },
    preventDefault() {},
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  pop.unmount();
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "m" }] } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(agentsCreated, 0, "quick popover: must NOT create stale agent after unmount during config.get()");
  assert.equal(popJumps.length, 0, "quick popover: must NOT openScreen after unmount during config.get()");
});

test("C1: cross-device Other devices + Agent from screen A to device B honors generation (/try A->C, A->C->A), disconnect/reconnect, late agent commit, and unmount on Main Screen & Quick Popover", async () => {
  reset();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  let resolveConfig!: (v: unknown) => void;
  let agentsCreated = 0;
  const navEvents: Props[] = [];

  const makeCrossHostB = () => ({
    projects: { list: async () => ({ projects: [{ projectId: "p_b", projectRootPath: "/b/repo", projectDisplayName: "repo", projectKind: "git" }] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      open: async ({ cwd }: { cwd: string }) => ({
        id: "ws_b_open", projectId: "p_b", directory: cwd, refresh: async () => null,
        agents: {
          create: async () => {
            agentsCreated += 1;
            return { id: `agt_b_${agentsCreated}` };
          },
        },
      }),
    },
    config: { get: () => new Promise(resolve => { resolveConfig = resolve; }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });
  remoteClients.set("host-b", makeCrossHostB());
  remoteClients.set("host-c", {
    projects: { list: async () => ({ projects: [{ projectId: "p_c", projectRootPath: "/c/gpu", projectDisplayName: "gpu", projectKind: "git" }] }) },
    workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });

  // 1a. Control (positive): on screen A, click + Agent on B and do NOT switch -> B spawns agent & navigates.
  const pControl = baseProps({
    navigation: { openWorkspace: (v: Props) => navEvents.push(v), openAgent: (v: Props) => navEvents.push(v) },
  });
  const sControl = mount(TryScreen, pControl);
  await sControl.settle();
  const otherAgentBtns = sControl.all("Pressable").filter(p => p.accessibilityLabel === "+ Agent");
  assert.ok(otherAgentBtns.length >= 2, "expected local + Other devices + Agent buttons");
  (otherAgentBtns[1]!.onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "b-ok" }] } });
  await sControl.settle();
  assert.equal(agentsCreated, 1, "control: B should spawn agent when screen A did not switch");
  assert.deepEqual(navEvents, [{ agentId: "agt_b_1", serverId: "host-b" }] as Props[]);
  sControl.unmount();

  // 1b. Main Screen: on screen A, click + Agent on B, /try switches A -> C during config.get() -> NO agent, NO nav.
  agentsCreated = 0;
  navEvents.length = 0;
  const pSwitch = baseProps({
    navigation: { openWorkspace: (v: Props) => navEvents.push(v), openAgent: (v: Props) => navEvents.push(v) },
  });
  const sSwitch = mount(TryScreen, pSwitch);
  await sSwitch.settle();
  (sSwitch.all("Pressable").filter(p => p.accessibilityLabel === "+ Agent")[1]!.onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  sSwitch.render({ ...pSwitch, params: { hostId: "host-c", q: "gpu", queryNonce: "c1-ac" } });
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "b-stale" }] } });
  await sSwitch.settle();
  assert.equal(agentsCreated, 0, "A -> C: old B request must NOT spawn agent");
  assert.equal(navEvents.length, 0, "A -> C: old B request must NOT navigate");
  sSwitch.unmount();

  // 1c. Main Screen: on screen A, click + Agent on B, /try switches A -> C -> A during config.get() -> MUST NOT revive old B!
  agentsCreated = 0;
  navEvents.length = 0;
  const pRoundTrip = baseProps({
    navigation: { openWorkspace: (v: Props) => navEvents.push(v), openAgent: (v: Props) => navEvents.push(v) },
  });
  const sRoundTrip = mount(TryScreen, pRoundTrip);
  await sRoundTrip.settle();
  (sRoundTrip.all("Pressable").filter(p => p.accessibilityLabel === "+ Agent")[1]!.onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  sRoundTrip.render({ ...pRoundTrip, params: { hostId: "host-c", q: "gpu", queryNonce: "c1-aca-1" } });
  sRoundTrip.render({ ...pRoundTrip, params: { hostId: "host-a", q: "back", queryNonce: "c1-aca-2" } });
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "b-revived" }] } });
  await sRoundTrip.settle();
  assert.equal(agentsCreated, 0, "A -> C -> A: old B request must NEVER revive");
  assert.equal(navEvents.length, 0, "A -> C -> A: old B request must NEVER navigate");
  sRoundTrip.unmount();
});

function setupCrossHostClients(params: {
  readonly onResolveConfig: (fn: (v: unknown) => void) => void;
  readonly onResolveAgentCreate: (fn: (v: { id: string }) => void) => void;
  readonly isHoldingAgentCreate: () => boolean;
  readonly nextAgentNum: () => number;
}) {
  remoteClients.set("host-b", {
    projects: { list: async () => ({ projects: [{ projectId: "p_b", projectRootPath: "/b/repo", projectDisplayName: "repo", projectKind: "git" }] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      open: async ({ cwd }: { cwd: string }) => ({
        id: "ws_b_open", projectId: "p_b", directory: cwd, refresh: async () => null,
        agents: {
          create: async () => {
            const n = params.nextAgentNum();
            if (params.isHoldingAgentCreate()) return new Promise<{ id: string }>(resolve => { params.onResolveAgentCreate(resolve); });
            return { id: `agt_b_${n}` };
          },
        },
      }),
    },
    config: { get: () => new Promise(resolve => { params.onResolveConfig(resolve); }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });
  remoteClients.set("host-c", {
    projects: { list: async () => ({ projects: [{ projectId: "p_c", projectRootPath: "/c/gpu", projectDisplayName: "gpu", projectKind: "git" }] }) },
    workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });
}

test("C1 (reconnect & unmount): cross-device Other devices + Agent drops stale requests across B disconnect/reconnect, late agents.create, and unmount", async () => {
  reset();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  let resolveConfig!: (v: unknown) => void;
  let resolveAgentCreate: ((v: { id: string }) => void) | null = null;
  let holdAgentCreate = false;
  let agentsCreated = 0;
  const navEvents: Props[] = [];
  setupCrossHostClients({
    onResolveConfig: fn => { resolveConfig = fn; },
    onResolveAgentCreate: fn => { resolveAgentCreate = fn; },
    isHoldingAgentCreate: () => holdAgentCreate,
    nextAgentNum: () => ++agentsCreated,
  });

  // 1d. Main Screen: B disconnects and reconnects (same ID) during config.get(), AND after agents.create was already submitted!
  agentsCreated = 0;
  navEvents.length = 0;
  const pReconn = baseProps({
    navigation: { openWorkspace: (v: Props) => navEvents.push(v), openAgent: (v: Props) => navEvents.push(v) },
  });
  const sReconn = mount(TryScreen, pReconn);
  await sReconn.settle();
  (sReconn.all("Pressable").filter(p => p.accessibilityLabel === "+ Agent")[1]!.onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "offline" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  sReconn.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  sReconn.render();
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "b-reconn" }] } });
  await sReconn.settle();
  assert.equal(agentsCreated, 0, "Main Screen: B disconnect+reconnect must invalidate old request before agents.create");
  assert.equal(navEvents.length, 0, "Main Screen: B disconnect+reconnect must NOT navigate");

  // Already-submitted agents.create resolving late after B disconnect+reconnect must NOT navigate.
  holdAgentCreate = true;
  (sReconn.all("Pressable").filter(p => p.accessibilityLabel === "+ Agent")[1]!.onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "b-late-agent" }] } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(agentsCreated, 1, "agents.create was already submitted before disconnect");
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "offline" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  sReconn.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  sReconn.render();
  resolveAgentCreate!({ id: "agt_b_late" });
  await sReconn.settle();
  assert.equal(navEvents.length, 0, "Main Screen: late agents.create reply after B disconnect+reconnect must NOT navigate");

  // Retained + Agent callback captured BEFORE B disconnect+reconnect must remain inert after reconnect!
  holdAgentCreate = false;
  agentsCreated = 0;
  const staleOtherAgentBtn = sReconn.all("Pressable").filter(p => p.accessibilityLabel === "+ Agent")[1]!.onPress as () => void;
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "offline" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  sReconn.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  sReconn.render();
  staleOtherAgentBtn();
  await sReconn.settle();
  assert.equal(agentsCreated, 0, "Main Screen: retained Other devices + Agent callback from before reconnect must stay inert");

  // Unmounting Main Screen while B agents.create is already in flight must NOT navigate or update unmounted state.
  holdAgentCreate = true;
  (sReconn.all("Pressable").filter(p => p.accessibilityLabel === "+ Agent")[1]!.onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "b-unmount" }] } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(agentsCreated, 1);
  sReconn.unmount();
  resolveAgentCreate!({ id: "agt_b_after_close" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(navEvents.length, 0, "Main Screen: late agents.create reply after screen close must NOT navigate");
  assert.equal(sReconn.postUnmountUpdates(), 0, "Main Screen: zero post-unmount state updates");
});

test("C1 (Quick Popover): cross-device Other devices + Agent drops stale requests across B disconnect/reconnect and late agents.create", async () => {
  reset();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  let resolveConfig!: (v: unknown) => void;
  let resolveAgentCreate: ((v: { id: string }) => void) | null = null;
  let holdAgentCreate = false;
  let agentsCreated = 0;
  remoteClients.set("host-b", {
    projects: { list: async () => ({ projects: [{ projectId: "p_b", projectRootPath: "/b/repo", projectDisplayName: "repo", projectKind: "git" }] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      open: async ({ cwd }: { cwd: string }) => ({
        id: "ws_b_open", projectId: "p_b", directory: cwd, refresh: async () => null,
        agents: {
          create: async () => {
            agentsCreated += 1;
            if (holdAgentCreate) return new Promise<{ id: string }>(resolve => { resolveAgentCreate = resolve; });
            return { id: `agt_b_${agentsCreated}` };
          },
        },
      }),
    },
    config: { get: () => new Promise(resolve => { resolveConfig = resolve; }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });
  remoteClients.set("host-c", {
    projects: { list: async () => ({ projects: [{ projectId: "p_c", projectRootPath: "/c/gpu", projectDisplayName: "gpu", projectKind: "git" }] }) },
    workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });

  // 1e. Quick Popover: B disconnect+reconnect during config.get(), late agents.create reply, and A->C->A switch must NOT spawn/jump.
  agentsCreated = 0;
  holdAgentCreate = false;
  const popJumps: Props[] = [];
  let popClosed = 0;
  const pop = mount(TryQuickPopover, {
    ...baseProps(),
    close: () => { popClosed += 1; },
    openScreen: (s: unknown) => { popJumps.push(s as Props); },
  });
  await pop.settle();
  (pop.find("Pressable", "+ Agent").onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "offline" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  pop.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  pop.render();
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "pop-reconn" }] } });
  await pop.settle();
  assert.equal(agentsCreated, 0, "Quick Popover: B disconnect+reconnect must cancel agent spawn");
  assert.equal(popJumps.length, 0, "Quick Popover: B disconnect+reconnect must NOT jump");
  assert.equal(popClosed, 0);

  // Quick Popover late already-submitted agents.create after B disconnect+reconnect must NOT jump/close.
  holdAgentCreate = true;
  (pop.find("Pressable", "+ Agent").onPress as () => void)();
  await new Promise(resolve => setTimeout(resolve, 0));
  resolveConfig({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "pop-late" }] } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(agentsCreated, 1);
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "offline" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  pop.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "GPU Box", status: "online" },
  ];
  pop.render();
  resolveAgentCreate!({ id: "agt_pop_late" });
  await pop.settle();
  assert.equal(popJumps.length, 0, "Quick Popover: late agents.create reply must NOT jump");
  assert.equal(popClosed, 0, "Quick Popover: late agents.create reply must NOT close popover");
  assert.equal(pop.postUnmountUpdates(), 0);
  pop.unmount();
});

test("C2: unready settings (loading/invalid/error) and offline/unknown hosts on Main Screen & Quick Popover NEVER implicitly fall back to local, submit, or queue; show reason and explicit recovery", async () => {
  reset();
  let remoteCreates = 0;
  remoteClients.set("host-b", {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      create: async (input: Props) => {
        remoteCreates += 1;
        const meta = input.metadata as Record<string, { nonce: string; idempotencyKey: string; intent: { action: "create" } }>;
        const req = meta[REMOTE_CREATE_METADATA_KEY]!;
        const targetPath = "/b/tries/2026-12-14-pinned";
        const ack = buildRemoteCreateAck({
          nonce: req.nonce, idempotencyKey: req.idempotencyKey, targetServerId: "host-b",
          targetPath, basename: "2026-12-14-pinned", action: req.intent.action, warning: null,
        });
        return {
          id: "ws_b_pinned", projectId: "p_b", directory: targetPath,
          metadata: { [REMOTE_CREATE_METADATA_KEY]: ack }, refresh: async () => null,
          agents: { create: async () => ({ id: "agt_b" }) },
        };
      },
    },
    config: { get: async () => ({ config: {} }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });

  // 1. Main Screen mounts while settings are loading (pinned default is host-b).
  settingsState.status = "loading";
  settingsState.values = trySettings.schema.parse({ defaultTargetHostId: "host-b" });
  const navMain: Props[] = [];
  const screen = mount(TryScreen, baseProps({
    navigation: { openWorkspace: (v: Props) => navMain.push(v), openAgent: (v: Props) => navMain.push(v) },
  }));
  await screen.settle();

  // Attempt Create, Go, Enter, Shift+Enter, Alt+N while settings are loading -> MUST NOT fall back to local or queue!
  assert.ok(screen.texts().some(t => t.includes("Waiting for target device settings to load")), "Main Screen: shows loading reason");
  assert.ok(screen.all("Pressable").some(p => p.accessibilityLabel === "Use MacBook"), "Main Screen: shows explicit recovery path");
  const retainedCreate = screen.find("Pressable", "＋ 📂 Create experiment").onPress as () => void;
  retainedCreate();
  (screen.find("Pressable", "Go").onPress as () => void)();
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter" }, preventDefault() {},
  });
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "n", code: "KeyN", altKey: true }, preventDefault() {},
  });
  await screen.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0, "Main Screen: must NOT create/open on local while settings loading");
  assert.equal(remoteCreates, 0, "Main Screen: must NOT create on remote while settings loading");

  // Settings finish loading -> resolves cleanly to pinned host-b with zero queued auto-submit!
  settingsState.status = "ready";
  screen.render();
  await screen.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0, "Main Screen: no queued local submit after settings ready");
  assert.equal(remoteCreates, 0, "Main Screen: no queued remote submit after settings ready");
  assert.ok(screen.texts().some(t => t.includes("Linux Box ▾")), "Main Screen: resolves to pinned Linux Box once ready");

  // Retained Create callback from loading render must remain inert!
  retainedCreate();
  await screen.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);
  assert.equal(remoteCreates, 0, "Main Screen: retained Create from loading render must stay inert");

  // Live Create now targets pinned host-b!
  (screen.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
  await screen.settle();
  assert.equal(remoteCreates, 1, "Main Screen: live Create targets pinned host-b");
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);
  assert.deepEqual(navMain, [{ workspaceId: "ws_b_pinned", serverId: "host-b" }]);
  screen.unmount();

  // 2. Quick Popover mounts while settings are loading (pinned default is host-b).
  settingsState.status = "loading";
  const popScreens: Props[] = [];
  const pop = mount(TryQuickPopover, {
    ...baseProps(),
    close() {},
    openScreen: (s: unknown) => { popScreens.push(s as Props); },
  });
  await pop.settle();
  const retainedPopCreate = pop.find("Pressable", "＋ 📂 Create experiment").onPress as () => void;
  retainedPopCreate();
  (pop.find("Pressable", "Go").onPress as () => void)();
  (pop.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter" }, preventDefault() {},
  });
  await pop.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0, "Quick Popover: must NOT execute locally while settings loading");
  assert.equal(remoteCreates, 1);

  settingsState.status = "ready";
  pop.render();
  await pop.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);
  assert.equal(remoteCreates, 1);
  assert.ok(pop.texts().some(t => t.includes("Linux Box ▾")));
  retainedPopCreate();
  await pop.settle();
  assert.equal(remoteCreates, 1, "Quick Popover: retained Create from loading render must stay inert");
  (pop.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
  await pop.settle();
  assert.equal(remoteCreates, 2, "Quick Popover: live Create targets pinned host-b");
  assert.equal((popScreens[0]!.params as Record<string, string>).jumpHostId, "host-b");
  pop.unmount();
});

test("C2 (invalid & error settings): Main Screen & Quick Popover show reason + error detail, block fallback, and recover via explicit device choice", async () => {
  reset();
  settingsState.values = trySettings.schema.parse({ defaultTargetHostId: "host-b" });

  // 3. Invalid & error settings on Main Screen and Quick Popover: show reason + error detail, block submit/queue, recover via explicit device choice!
  for (const badStatus of ["invalid", "error"] as const) {
    settingsState.status = badStatus;
    settingsState.error = `settings-${badStatus}-detail`;
    rpcCalls.length = 0;

    const badScreen = mount(TryScreen, baseProps({ layout: { compact: false, platform: "ios" } }));
    await badScreen.settle();
    assert.ok(badScreen.texts().some(t => t.includes("Target device settings are invalid or failed to load")), `Main Screen (${badStatus}): shows reason`);
    assert.ok(badScreen.texts().some(t => t.includes(`settings-${badStatus}-detail`)), `Main Screen (${badStatus}): shows error detail`);
    (badScreen.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
    (badScreen.find("Pressable", "Go").onPress as () => void)();
    (badScreen.find("TextInput", "Search or create an experiment").onSubmitEditing as () => void)();
    await badScreen.settle();
    assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0, `Main Screen (${badStatus}): zero local fallback`);

    // Explicit recovery via "Use MacBook" button activates local host explicitly!
    (badScreen.find("Pressable", "Use MacBook").onPress as () => void)();
    badScreen.render();
    await badScreen.settle();
    assert.ok(badScreen.texts().some(t => t.includes("MacBook ▾")), `Main Screen (${badStatus}): explicit recovery works`);
    (badScreen.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
    await badScreen.settle();
    assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 1, `Main Screen (${badStatus}): explicit local create works after recovery`);
    badScreen.unmount();

    rpcCalls.length = 0;
    const badPop = mount(TryQuickPopover, { ...baseProps({ layout: { compact: true, platform: "ios" } }), close() {}, openScreen() {} });
    await badPop.settle();
    assert.ok(badPop.texts().some(t => t.includes("Target device settings are invalid or failed to load")), `Quick Popover (${badStatus}): shows reason`);
    (badPop.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
    (badPop.find("Pressable", "Go").onPress as () => void)();
    (badPop.find("TextInput", "Search or create an experiment").onSubmitEditing as () => void)();
    await badPop.settle();
    assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0, `Quick Popover (${badStatus}): zero local fallback`);
    (badPop.find("Pressable", "Use MacBook").onPress as () => void)();
    badPop.render();
    await badPop.settle();
    assert.ok(badPop.texts().some(t => t.includes("MacBook ▾")), `Quick Popover (${badStatus}): explicit recovery works`);
    badPop.unmount();
  }
});

test("C3: stale remote create reply after workspace already created on B (disconnect+reconnect or /try switch) marks pending confirmation without delete, retry, agent spawn, or navigation", async () => {
  reset();
  let createCalls = 0;
  let agentsCreated = 0;
  let resolveRemoteCreate!: () => void;

  remoteClients.set("host-b", {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      create: (input: Props) => {
        createCalls += 1;
        const meta = input.metadata as Record<string, { nonce: string; idempotencyKey: string; intent: { action: "create" } }>;
        const req = meta[REMOTE_CREATE_METADATA_KEY]!;
        const targetPath = `/b/tries/2026-12-14-stale-${createCalls}`;
        const ack = buildRemoteCreateAck({
          nonce: req.nonce, idempotencyKey: req.idempotencyKey, targetServerId: "host-b",
          targetPath, basename: `2026-12-14-stale-${createCalls}`, action: req.intent.action, warning: null,
        });
        return new Promise(resolve => {
          resolveRemoteCreate = () => resolve({
            id: `ws_b_stale_${createCalls}`, projectId: "p_b", directory: targetPath,
            metadata: { [REMOTE_CREATE_METADATA_KEY]: ack }, refresh: async () => null,
            agents: { create: async () => { agentsCreated += 1; return { id: "agt_stale" }; } },
          });
        });
      },
    },
    config: { get: async () => ({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: "m" }] } }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  });

  // 1. Main Screen: Create (+ Agent) on B -> B disconnects & reconnects while create is in flight -> reply arrives stale.
  const navEvents: Props[] = [];
  const screen = mount(TryScreen, baseProps({
    params: { hostId: "host-b", q: "stale-exp", queryNonce: "c3-1" },
    navigation: { openWorkspace: (v: Props) => navEvents.push(v), openAgent: (v: Props) => navEvents.push(v) },
  }));
  await screen.settle();
  (screen.find("Pressable", "Create and start Agent").onPress as () => void)();
  screen.render();
  assert.equal(createCalls, 1);

  // B disconnects and comes back online with the SAME ID while workspaces.create is in flight.
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "offline" },
  ];
  screen.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
  ];
  screen.render();

  resolveRemoteCreate();
  await screen.settle();
  assert.equal(createCalls, 1, "Main Screen: must NOT auto-retry stale remote create");
  assert.equal(agentsCreated, 0, "Main Screen: must NOT spawn agent on stale create reply");
  assert.equal(navEvents.length, 0, "Main Screen: must NOT navigate on stale create reply");
  assert.ok(toastLog.some(m => m.includes("pending confirmation")), "Main Screen: marks stale created workspace as pending confirmation");
  screen.unmount();

  // 2. Quick Popover: Create on B -> B disconnects & reconnects while create is in flight -> reply arrives stale.
  toastLog.length = 0;
  const popScreens: Props[] = [];
  let popClosed = 0;
  const pop = mount(TryQuickPopover, {
    ...baseProps(),
    close: () => { popClosed += 1; },
    openScreen: (s: unknown) => { popScreens.push(s as Props); },
  });
  await pop.settle();
  (pop.find("Pressable", "Target: MacBook (Default)").onPress as () => void)();
  pop.render();
  (pop.find("Pressable", "Linux Box").onPress as () => void)();
  pop.render();
  await pop.settle();

  (pop.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
  pop.render();
  assert.equal(createCalls, 2);

  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "offline" },
  ];
  pop.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
  ];
  pop.render();

  resolveRemoteCreate();
  await pop.settle();
  assert.equal(createCalls, 2, "Quick Popover: must NOT auto-retry stale remote create");
  assert.equal(agentsCreated, 0);
  assert.equal(popScreens.length, 0, "Quick Popover: must NOT navigate on stale create reply");
  assert.equal(popClosed, 0, "Quick Popover: must NOT close on stale create reply");
  assert.ok(toastLog.some(m => m.includes("pending confirmation")), "Quick Popover: marks stale created workspace as pending confirmation");
  pop.unmount();
});
