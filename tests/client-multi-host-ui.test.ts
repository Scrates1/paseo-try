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
type Root = { dirty: boolean; layoutEffects: (() => void)[]; effects: (() => void)[]; postUnmountUpdates: number };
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
let currentHosts: { serverId: string; label: string; status: "online" | "offline" | "connecting" }[] = [];
const remoteClients = new Map<string, Props>();
let activeLocale = "en";
const settingsState = {
  status: "ready" as const,
  values: trySettings.schema.parse({}),
  revision: "r1",
  saving: false,
  saveError: null as string | null,
  save: async (values: Props, revision: string) => {
    settingsState.values = trySettings.schema.parse(values);
    rpcCalls.push({ name: "settings.save", input: { values: settingsState.values, revision } });
    return true;
  },
};

const rpcBindings = new Map<string, (input: unknown) => Promise<unknown>>();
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
    locale: activeLocale,
    t: (key: string) => (activeLocale.startsWith("zh") ? def.resources["zh-CN"][key] : def.resources.en[key]),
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
Object.assign(globalThis, { multiHostTestModules: modules });
const { loadEsbuild } = await import(join(runtimeApp, "node_modules/@getpaseo/server/dist/server/server/plugins/compiler-esbuild.js"));
const esbuild = loadEsbuild();
registerHooks({
  resolve(specifier, context, next) {
    if (modules[specifier]) {
      const source = Object.keys(modules[specifier])
        .map(k => `export const ${k}=globalThis.multiHostTestModules[${JSON.stringify(specifier)}].${k}`)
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
  const root: Root = { dirty: false, layoutEffects: [], effects: [], postUnmountUpdates: 0 };
  const slots = new Map<string, Slot>();
  const visited = new Set<string>();
  let nodes: { el: Element; path: string }[] = [];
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
      nodes.push({ el, path });
      visit(el.props.children, `${path}/body`);
      visit(el.props.trailing, `${path}/trailing`);
    }
  }
  function render() {
    root.dirty = false;
    nodes = [];
    visited.clear();
    root.layoutEffects = [];
    root.effects = [];
    visit(jsx(component as (p: never) => unknown, props as unknown as Props), "root");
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
    get postUnmountUpdates() { return root.postUnmountUpdates; },
    all: (type: string) => nodes.filter(n => n.el.type === type).map(n => n.el.props),
    texts: () => nodes.filter(n => n.el.type === "Text").map(n => [n.el.props.children].flat(Infinity).filter(Boolean).join("")),
    find(type: string, label?: string) {
      const hit = nodes.find(n => n.el.type === type && (!label || n.el.props.accessibilityLabel === label || n.el.props.label === label));
      assert.ok(hit, `Missing ${type} ${label ?? ""}`);
      return hit.el.props;
    },
    findInModal(type: string, label?: string) {
      const hit = nodes.find(
        n => n.path.includes("/GraduateModal/") && n.el.type === type && (!label || n.el.props.accessibilityLabel === label || n.el.props.label === label),
      );
      assert.ok(hit, `Missing modal ${type} ${label ?? ""}`);
      return hit.el.props;
    },
    async settle(maxTicks = 12) {
      for (let i = 0; i < maxTicks; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 0));
        if (root.dirty) render();
        else if (i > 1) return;
      }
      assert.equal(root.dirty, false, `Component failed to converge after ${maxTicks} ticks`);
    },
    unmount() {
      for (const slot of slots.values()) {
        slot.mounted = false;
        for (const c of slot.cells) { c.cleanup?.(); c.cleanup = undefined; }
      }
    },
  };
}

function makeLocalCatalog(name = "shared-app") {
  const item = {
    id: `try:/local/${name}`, tier: "try", basename: name, displayName: name, datePrefix: null,
    realPath: `/local/${name}`, entryPath: `/local/${name}`, aliasPaths: [`/local/${name}`],
    isSymlink: false, graduatedFromTryName: null, isGitRepo: true, isGitWorktree: false,
    deviceId: 1, mtimeMs: 1000, ctimeMs: 1000, diskActivityMs: 1000, diskProbeComplete: true,
    effectiveActivityMs: 1000, projectIds: ["p_local"], workspaces: [], agents: [], aggregateState: "idle",
  };
  return {
    intent: { kind: "browse" },
    synthesizedAction: null,
    entries: [{ item, score: 10, highlightPositions: [], matchedField: null }],
    quarantinedCount: 0,
    rootErrors: [],
    observationComplete: true,
    idleCandidateCount: 1,
    stats: { totalTries: 1, totalCode: 0, activeTryWorkspaces: 0 },
  };
}

function makeRemoteApi(serverId: string, options: {
  projects?: { projectId: string; projectRootPath: string; projectDisplayName: string; projectKind: "git" | "directory" }[];
  failList?: boolean;
  tamperAck?: boolean;
  onList?: () => void;
  onOpen?: (cwd: string) => void;
  onCreate?: (input: Props) => void;
  onAgent?: (provider: string) => void;
} = {}) {
  const projects = options.projects ?? [
    { projectId: `prj_${serverId}`, projectRootPath: `/remote/${serverId}/shared-app`, projectDisplayName: "shared-app", projectKind: "git" as const },
  ];
  return {
    projects: {
      list: async () => {
        options.onList?.();
        if (options.failList) throw new Error("remote list failed");
        return { projects };
      },
    },
    workspaces: {
      list: async () => {
        if (options.failList) throw new Error("remote list failed");
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
      open: async ({ cwd }: { cwd: string }) => {
        options.onOpen?.(cwd);
        return {
          id: `ws_${serverId}_open`,
          projectId: `prj_${serverId}`,
          directory: cwd,
          refresh: async () => null,
          agents: {
            create: async ({ config }: { config: { provider: string } }) => {
              options.onAgent?.(config.provider);
              return { id: `agt_${serverId}_open` };
            },
          },
        };
      },
      create: async (input: Props) => {
        options.onCreate?.(input);
        const metadata = input.metadata as Record<string, { nonce: string; idempotencyKey: string; targetServerId: string; intent: { action: "create" } }>;
        const req = metadata[REMOTE_CREATE_METADATA_KEY]!;
        const targetPath = `/remote/${serverId}/tries/2026-12-14-new`;
        const ack = buildRemoteCreateAck({
          nonce: req.nonce,
          idempotencyKey: req.idempotencyKey,
          targetServerId: serverId,
          targetPath,
          basename: "2026-12-14-new",
          action: req.intent.action,
          warning: null,
        });
        return {
          id: `ws_${serverId}_created`,
          projectId: `prj_${serverId}_created`,
          directory: options.tamperAck ? "/remote/hijacked" : targetPath,
          metadata: options.tamperAck ? {} : { [REMOTE_CREATE_METADATA_KEY]: ack },
          refresh: async () => null,
          agents: {
            create: async ({ config }: { config: { provider: string } }) => {
              options.onAgent?.(config.provider);
              return { id: `agt_${serverId}_created` };
            },
          },
        };
      },
    },
    config: { get: async () => ({ config: { agentProfiles: [{ id: "auto", provider: "mock", model: `${serverId}-m` }] } }) },
    providers: { snapshot: async () => ({ entries: [] }) },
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

function resetHarness() {
  toastLog.length = 0;
  rpcCalls.length = 0;
  activeLocale = "en";
  settingsState.values = trySettings.schema.parse({});
  remoteClients.clear();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "Sleeping Rig", status: "offline" },
  ];
  rpcHandlers["try.catalog.query"] = () => makeLocalCatalog("shared-app");
  rpcHandlers["try.intent.execute"] = () => ({ workspaceId: "ws_local", projectId: "p_local", agentId: null, cwd: "/local/shared-app", createdNew: false, warning: null });
}

function openDevicePicker(view: ReturnType<typeof mount>, triggerA11y: string) {
  (view.find("Pressable", triggerA11y).onPress as () => void)();
  view.render();
}

test("same-named item on other device never steals Enter, explicit open targets that host, and remote typing avoids per-keystroke fan-out", async () => {
  resetHarness();
  let hostBListCalls = 0;
  const navEvents: Props[] = [];
  remoteClients.set("host-b", makeRemoteApi("host-b", { onList: () => { hostBListCalls += 1; } }));

  const props = baseProps({
    navigation: {
      supportsFocusHost: true,
      openWorkspace: (v: Props) => navEvents.push({ kind: "workspace", ...v }),
      openAgent: (v: Props) => navEvents.push({ kind: "agent", ...v }),
    },
  });
  const screen = mount(TryScreen, props);
  await screen.settle();

  // Closed picker shows only ONE compact selector trigger [MacBook ▾], no permanent host button row.
  assert.ok(screen.texts().some(t => t.includes("MacBook ▾")));
  assert.equal(screen.all("Pressable").some(p => p.accessibilityLabel === "Sleeping Rig · Offline"), false);
  assert.ok(screen.texts().some(t => t.includes("Other devices (explicit open only)")));
  assert.equal(hostBListCalls, 1);

  // Open picker to inspect offline disabled row, then close without losing input.
  openDevicePicker(screen, "Target: MacBook (Default)");
  assert.equal(screen.find("Pressable", "Sleeping Rig · Offline").disabled, true);
  openDevicePicker(screen, "Target: MacBook (Default)");

  // Enter acts on local target MacBook, NEVER stolen by same-named "shared-app" on Linux Box.
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter" },
    preventDefault() {},
  });
  await screen.settle();
  assert.deepEqual(navEvents[0], { kind: "workspace", workspaceId: "ws_local", serverId: "host-a", focusHost: true });

  // Switch to Linux Box via compact selector: query preserved, remote scope honest, typing does NOT re-fetch remote host.
  (screen.find("TextInput", "Search or create an experiment").onChangeText as (q: string) => void)("shared");
  screen.render();
  openDevicePicker(screen, "Target: MacBook (Default)");
  (screen.find("Pressable", "Linux Box").onPress as () => void)();
  screen.render();
  await screen.settle();
  assert.equal(screen.find("TextInput", "Search or create an experiment").value, "shared");
  assert.ok(screen.texts().some(t => t.includes("Showing registered projects & workspaces on this device only")));

  // Type multiple characters on remote host: ZERO additional remote list calls!
  const beforeTyping = hostBListCalls;
  for (const q of ["sh", "sha", "shar", "shared"]) {
    (screen.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)(q);
    screen.render();
  }
  await screen.settle();
  assert.equal(hostBListCalls, beforeTyping);

  // Non-local management actions (Graduate, Rename, Clean up, Select, Sweep) are absent on remote host.
  const buttonLabels = screen.all("Pressable").map(p => String(p.accessibilityLabel ?? ""));
  assert.equal(buttonLabels.some(l => l.includes("Graduate") || l.includes("Rename") || l.includes("Clean up")), false);

  // Alt+G / Alt+R / Alt+D on remote host do NOT open local modals.
  for (const key of ["g", "r", "d"]) {
    (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
      nativeEvent: { key, altKey: true },
      preventDefault() {},
    });
    screen.render();
  }
  assert.deepEqual(screen.all("Modal"), []);

  // Pin default target to Linux Box from inside the device picker.
  openDevicePicker(screen, "Target: Linux Box");
  (screen.find("Pressable", "Set default").onPress as () => void)();
  await screen.settle();
  assert.equal(settingsState.values.defaultTargetHostId, "host-b");
  screen.unmount();
});

test("A -> B -> A out-of-order host switch preserves query, cancels pending submit, clears selection, and drops stale replies", async () => {
  resetHarness();
  let resolveSlowA!: (v: unknown) => void;
  let aCall = 0;
  rpcHandlers["try.catalog.query"] = () => {
    aCall += 1;
    if (aCall === 1) return makeLocalCatalog("first-a");
    if (aCall === 2) return new Promise(resolve => { resolveSlowA = resolve; });
    return makeLocalCatalog("fresh-a");
  };
  remoteClients.set("host-b", makeRemoteApi("host-b"));

  const screen = mount(TryScreen, baseProps());
  await screen.settle();

  // Mark an item on A, edit query (triggers slow A call #2), queue pending Enter while loading.
  (screen.find("Pressable", "Select").onPress as () => void)();
  screen.render();
  assert.ok(screen.all("Pressable").some(p => p.accessibilityLabel === "Clear selection"));

  (screen.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)("keep-query");
  screen.render();
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter" },
    preventDefault() {},
  });
  screen.render();

  // Switch A -> B -> A before slow A(#2) resolves: query preserved, selection cleared, pending cancelled.
  openDevicePicker(screen, "Target: MacBook (Default)");
  (screen.find("Pressable", "Linux Box").onPress as () => void)();
  screen.render();
  assert.equal(screen.find("TextInput", "Search or create an experiment").value, "keep-query");
  assert.equal(screen.all("Pressable").some(p => p.accessibilityLabel === "Clear selection"), false);

  openDevicePicker(screen, "Target: Linux Box");
  (screen.find("Pressable", "MacBook · Default").onPress as () => void)();
  screen.render();
  await screen.settle();

  // Late slow A(#2) resolves now: MUST NOT fire old pending Enter or overwrite fresh A(#3).
  resolveSlowA(makeLocalCatalog("stale-a"));
  await screen.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);
  assert.equal(screen.texts().some(t => t.includes("stale-a")), false);
  assert.equal(screen.texts().some(t => t.includes("fresh-a")), true);
  screen.unmount();
});

test("remote create failure or tampered ack never falls back to local host, never navigates, and never starts an agent", async () => {
  resetHarness();
  const navEvents: Props[] = [];
  let agentsStarted = 0;
  remoteClients.set("host-b", makeRemoteApi("host-b", { tamperAck: true, onAgent: () => { agentsStarted += 1; } }));

  const screen = mount(TryScreen, baseProps({
    navigation: {
      openWorkspace: (v: Props) => navEvents.push(v),
      openAgent: (v: Props) => navEvents.push(v),
    },
  }));
  await screen.settle();

  openDevicePicker(screen, "Target: MacBook (Default)");
  (screen.find("Pressable", "Linux Box").onPress as () => void)();
  screen.render();
  await screen.settle();

  (screen.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)("risky-exp");
  screen.render();
  await screen.settle();
  (screen.find("Pressable", "Create and start Agent").onPress as () => void)();
  await screen.settle();

  assert.equal(navEvents.length, 0);
  assert.equal(agentsStarted, 0);
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);
  assert.ok(toastLog.some(msg => msg.includes("could not be verified")));
  screen.unmount();
});

test("Quick Popover keeps single [device ▾] trigger with 6+ hosts, forwards jumpHostId, /try follows workspace host, and zh-CN renders cleanly", async () => {
  resetHarness();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
    { serverId: "host-c", label: "Sleeping Rig", status: "offline" },
    { serverId: "host-d", label: "Win ST0000331", status: "online" },
    { serverId: "host-e", label: "GPU Box", status: "online" },
    { serverId: "host-f", label: "NAS Node", status: "offline" },
  ];
  const screens: Props[] = [];
  const navEvents: Props[] = [];
  remoteClients.set("host-b", makeRemoteApi("host-b"));
  remoteClients.set("host-d", makeRemoteApi("host-d"));
  remoteClients.set("host-e", makeRemoteApi("host-e"));

  // 1. Quick popover with 6 hosts stays compact (no permanent host buttons until trigger clicked).
  const pop = mount(TryQuickPopover, {
    ...baseProps({ layout: { compact: true, platform: "ios" } }),
    close() {},
    openScreen: (input: { screenId: string; params?: Record<string, string> }) => { screens.push(input); },
  });
  await pop.settle();
  assert.ok(pop.texts().some(t => t.includes("MacBook ▾")));
  assert.equal(pop.all("Pressable").some(p => p.accessibilityLabel === "Linux Box"), false);

  (pop.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)("quick-remote");
  pop.render();
  openDevicePicker(pop, "Target: MacBook (Default)");
  // Opening and closing preserves typed query.
  (pop.find("Pressable", "Cancel").onPress as () => void)();
  pop.render();
  assert.equal(pop.find("TextInput", "Search or create an experiment").value, "quick-remote");

  openDevicePicker(pop, "Target: MacBook (Default)");
  const linuxRow = pop.find("Pressable", "Linux Box");
  assert.equal((linuxRow.style as { minHeight?: number }).minHeight, 44);
  (linuxRow.onPress as () => void)();
  pop.render();
  await pop.settle();
  assert.equal(pop.find("TextInput", "Search or create an experiment").value, "quick-remote");
  (pop.find("Pressable", "＋ 📂 Create experiment").onPress as () => void)();
  await pop.settle();
  assert.equal(screens.length, 1);
  const jumpParams = screens[0]!.params as Record<string, string>;
  assert.equal(jumpParams.jumpHostId, "host-b");
  assert.equal(jumpParams.jumpWorkspaceId, "ws_host-b_created");

  // 2. TryScreen honors jumpHostId when navigating.
  const jumpScreen = mount(TryScreen, baseProps({
    params: jumpParams,
    navigation: {
      supportsFocusHost: true,
      openWorkspace: (v: Props) => navEvents.push(v),
      openAgent: (v: Props) => navEvents.push(v),
    },
  }));
  await jumpScreen.settle();
  assert.deepEqual(navEvents[0], { workspaceId: "ws_host-b_created", serverId: "host-b", focusHost: true });
  jumpScreen.unmount();
  pop.unmount();

  // 3. /try slash command forwards workspace hostId.
  const slashCalls: Props[] = [];
  let slashHandler: ((ctx: Props) => void) | undefined;
  const dispose = contributeClient({
    i18n: { locale: "zh-CN", t: (_m: unknown, k: string) => k },
    rpc: async () => ({}),
    openScreen() {},
    addScreen: () => () => {},
    addSidebarHeaderItem: () => () => {},
    addSettingsScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addSlashCommand: (item: { onSubmit(ctx: Props): void }) => { slashHandler = item.onSubmit; return () => {}; },
  } as never);
  assert.ok(slashHandler);
  slashHandler({
    args: "gpu-bench",
    workspace: { directory: "/remote/host-b/repo", hostId: "host-b" },
    openScreen: (input: Props) => slashCalls.push(input),
  });
  assert.equal((slashCalls[0]!.params as Record<string, string>).hostId, "host-b");
  assert.equal((slashCalls[0]!.params as Record<string, string>).q, "gpu-bench");
  await dispose();

  // 4. zh-CN bilingual offline/scope labels render cleanly on compact mobile layout.
  activeLocale = "zh-CN";
  const zhScreen = mount(TryScreen, baseProps({
    layout: { compact: true, platform: "android" },
    params: { q: "gpu-bench", hostId: "host-b", queryNonce: "n1" },
  }));
  await zhScreen.settle();
  assert.ok(zhScreen.texts().some(t => t.includes("Linux Box ▾")));
  assert.ok(zhScreen.texts().some(t => t.includes("仅显示该设备上已注册的项目与工作区")));
  openDevicePicker(zhScreen, "目标设备: Linux Box");
  assert.equal(zhScreen.find("Pressable", "Sleeping Rig · 离线").disabled, true);
  zhScreen.unmount();
});

test("counterexample 1: fast host settling never drops slow host result, and reconnecting offline host recovers from loading/error", async () => {
  resetHarness();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-fast", label: "Fast Box", status: "online" },
    { serverId: "host-slow", label: "Slow Box", status: "online" },
  ];
  let resolveSlowProjects!: (v: unknown) => void;
  let slowCalls = 0;
  remoteClients.set("host-fast", makeRemoteApi("host-fast", {
    projects: [{ projectId: "p_fast", projectRootPath: "/fast/alpha", projectDisplayName: "alpha", projectKind: "git" }],
  }));
  remoteClients.set("host-slow", {
    ...makeRemoteApi("host-slow"),
    projects: {
      list: () => {
        slowCalls += 1;
        if (slowCalls === 1) return new Promise(resolve => { resolveSlowProjects = resolve; });
        return Promise.resolve({
          projects: [{ projectId: "p_slow_reconn", projectRootPath: "/slow/reconnected-repo", projectDisplayName: "reconnected-repo", projectKind: "git" }],
        });
      },
    },
  });

  const screen = mount(TryScreen, baseProps());
  await screen.settle();
  // Fast Box already settled and updated cache while Slow Box is still in flight.
  assert.ok(screen.texts().some(t => t.includes("alpha")));

  // Now Slow Box finally resolves AFTER Fast Box triggered state update: must NOT be dropped or stuck loading!
  resolveSlowProjects({
    projects: [{ projectId: "p_slow", projectRootPath: "/slow/delayed-repo", projectDisplayName: "delayed-repo", projectKind: "git" }],
  });
  await screen.settle();
  assert.ok(screen.texts().some(t => t.includes("delayed-repo")));

  // Switch to Slow Box: already ready (no stuck loading).
  openDevicePicker(screen, "Target: MacBook (Default)");
  (screen.find("Pressable", "Slow Box").onPress as () => void)();
  screen.render();
  await screen.settle();
  assert.ok(screen.texts().some(t => t.includes("delayed-repo")));

  // Simulate Slow Box disconnecting -> reconnecting: must fetch fresh data on reconnect.
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-fast", label: "Fast Box", status: "online" },
    { serverId: "host-slow", label: "Slow Box", status: "offline" },
  ];
  screen.render();
  assert.ok(screen.texts().some(t => t.includes("Selected target device is offline")));

  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-fast", label: "Fast Box", status: "online" },
    { serverId: "host-slow", label: "Slow Box", status: "online" },
  ];
  screen.render();
  await screen.settle();
  assert.equal(slowCalls, 2);
  assert.ok(screen.texts().some(t => t.includes("reconnected-repo")));
  screen.unmount();
});

test("counterexample 2: targeting a remote host still shows local experiments in Other devices for explicit-only open without stealing Enter", async () => {
  resetHarness();
  const navEvents: Props[] = [];
  const remoteOpened: string[] = [];
  remoteClients.set("host-b", makeRemoteApi("host-b", {
    projects: [{ projectId: "prj_b", projectRootPath: "/remote/host-b/shared-app", projectDisplayName: "shared-app", projectKind: "git" }],
    onOpen: cwd => remoteOpened.push(cwd),
  }));
  rpcHandlers["try.catalog.query"] = () => makeLocalCatalog("shared-app");

  const screen = mount(TryScreen, baseProps({
    params: { hostId: "host-b", queryNonce: "h1" },
    navigation: {
      supportsFocusHost: true,
      openWorkspace: (v: Props) => navEvents.push({ kind: "workspace", ...v }),
      openAgent: (v: Props) => navEvents.push({ kind: "agent", ...v }),
    },
  }));
  await screen.settle();

  // Remote Linux Box is active target; local MacBook appears in Other devices with its same-named experiment!
  assert.ok(screen.texts().some(t => t.includes("Linux Box ▾")));
  assert.ok(screen.texts().some(t => t.includes("Other devices (explicit open only)")));
  assert.ok(screen.texts().some(t => t === "MacBook"));

  // Pressing Enter opens on remote Linux Box — local MacBook does NOT steal focus or Enter.
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter" },
    preventDefault() {},
  });
  await screen.settle();
  assert.deepEqual(remoteOpened, ["/remote/host-b/shared-app"]);
  assert.deepEqual(navEvents[0], { kind: "workspace", workspaceId: "ws_host-b_open", serverId: "host-b", focusHost: true });
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);

  // Explicit click on the second "Open" button (in Other devices -> MacBook) opens on local host-a!
  const openButtons = screen.all("Pressable").filter(p => p.accessibilityLabel === "Open");
  assert.equal(openButtons.length, 2);
  (openButtons[1]!.onPress as () => void)();
  await screen.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 1);
  assert.deepEqual(navEvents[1], { kind: "workspace", workspaceId: "ws_local", serverId: "host-a", focusHost: true });
  screen.unmount();
});

function collectNodeTexts(node: unknown): string[] {
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap(collectNodeTexts);
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (typeof node === "object" && "type" in node && "props" in node) {
    const el = node as Element;
    if (el.type === "Text") {
      return [collectNodeTexts(el.props.children).join("")];
    }
    return collectNodeTexts(el.props.children);
  }
  return [];
}

test("other-device groups decode structured RPC wire errors with clear device attribution without blocking the main target", async () => {
  for (const locale of ["en", "zh-CN"] as const) {
    resetHarness();
    activeLocale = locale;
    currentHosts = [
      { serverId: "host-a", label: "MacBook", status: "online" },
      { serverId: "host-b", label: "Linux Box", status: "online" },
      { serverId: "host-c", label: "Staging Box", status: "online" },
    ];
    const navEvents: Props[] = [];
    const remoteOpened: string[] = [];
    remoteClients.set("host-b", makeRemoteApi("host-b", {
      projects: [{ projectId: "prj_b", projectRootPath: "/remote/host-b/target-app", projectDisplayName: "target-app", projectKind: "git" }],
      onOpen: cwd => remoteOpened.push(cwd),
    }));
    // Remote other-device group throws a structured Paseo RPC wire error (never degraded to String(error)).
    const remoteWireError = Object.assign(new Error("Request failed: [paseo-try:ERR_ACTIVE_SESSION] remote session active"), {
      code: "handler_error",
      requestType: "plugin.rpc.invoke.request",
    });
    remoteClients.set("host-c", {
      ...makeRemoteApi("host-c"),
      projects: {
        list() { throw remoteWireError; },
      },
    });
    // Local host (in Other devices while host-b is active target) rejects with a structured wire error.
    rpcHandlers["try.catalog.query"] = () => Promise.reject(Object.assign(
      new Error("Request failed: [paseo-try:ERR_OBSERVATION_INCOMPLETE] local daemon busy"),
      { code: "handler_error", requestType: "plugin.rpc.invoke.request" },
    ));

    const screen = mount(TryScreen, baseProps({
      params: { hostId: "host-b", queryNonce: `err-${locale}` },
      navigation: {
        supportsFocusHost: true,
        openWorkspace: (v: Props) => navEvents.push({ kind: "workspace", ...v }),
        openAgent: (v: Props) => navEvents.push({ kind: "agent", ...v }),
      },
    }));
    await screen.settle();

    const expectedLocalMsg = locale === "zh-CN" ? "无法完整核实宿主活动。" : "Host activity could not be verified.";
    const expectedRemoteMsg = locale === "zh-CN" ? "请先结束活跃会话。" : "Finish active sessions first.";

    // Each failing device renders its decoded message inside its own attributed card View.
    const views = screen.all("View");
    const macCard = views.find(v => {
      const cardTexts = collectNodeTexts(v.children);
      return cardTexts[0] === "MacBook" && cardTexts.includes(expectedLocalMsg);
    });
    const stagingCard = views.find(v => {
      const cardTexts = collectNodeTexts(v.children);
      return cardTexts[0] === "Staging Box" && cardTexts.includes(expectedRemoteMsg);
    });
    assert.ok(macCard, `Expected MacBook card to display decoded error (${locale})`);
    assert.ok(stagingCard, `Expected Staging Box card to display decoded error (${locale})`);
    const allCardTexts = [...collectNodeTexts(macCard.children), ...collectNodeTexts(stagingCard.children)];
    assert.equal(allCardTexts.some(t => t.includes("[paseo-try:") || t.includes("[object Object]")), false);
    assert.equal(screen.texts().some(t => t.includes("[paseo-try:")), false);

    // Main target (host-b) remains completely unblocked and opens via Enter.
    assert.ok(screen.texts().some(t => t.includes("target-app")));
    const searchLabel = locale === "zh-CN" ? "搜索或新建实验" : "Search or create an experiment";
    (screen.find("TextInput", searchLabel).onKeyPress as (e: Props) => void)({
      nativeEvent: { key: "Enter" },
      preventDefault() {},
    });
    await screen.settle();
    assert.deepEqual(remoteOpened, ["/remote/host-b/target-app"]);
    assert.deepEqual(navEvents[0], { kind: "workspace", workspaceId: "ws_host-b_open", serverId: "host-b", focusHost: true });
    screen.unmount();
  }
});

test("other-device groups in Quick Popover decode RAW-escaped and structured RPC wire errors without blocking Go", async () => {
  for (const locale of ["en", "zh-CN"] as const) {
    resetHarness();
    activeLocale = locale;
    currentHosts = [
      { serverId: "host-a", label: "MacBook", status: "online" },
      { serverId: "host-b", label: "Linux Box", status: "online" },
      { serverId: "host-c", label: "Staging Box", status: "online" },
    ];
    remoteClients.set("host-b", makeRemoteApi("host-b", {
      projects: [{ projectId: "prj_b", projectRootPath: "/remote/host-b/target-app", projectDisplayName: "target-app", projectKind: "git" }],
    }));
    const remoteWireError = Object.assign(new Error("Request failed: [paseo-try:ERR_ACTIVE_SESSION] remote session active"), {
      code: "handler_error",
      requestType: "plugin.rpc.invoke.request",
    });
    remoteClients.set("host-c", { ...makeRemoteApi("host-c"), projects: { list() { throw remoteWireError; } } });
    const expectedRemoteMsg = locale === "zh-CN" ? "请先结束活跃会话。" : "Finish active sessions first.";

    // Quick Popover also decodes RAW-escaped wire errors without spoofing i18n and keeps main target unblocked.
    rpcHandlers["try.catalog.query"] = () => Promise.reject(Object.assign(
      new Error("Request failed: [paseo-try:RAW] [paseo-try:ERR_ACTIVE_SESSION] spoofed"),
      { code: "handler_error", requestType: "plugin.rpc.invoke.request" },
    ));
    const openedScreens: { screenId: string; params?: Record<string, string> }[] = [];
    const pop = mount(TryQuickPopover, {
      ...baseProps(),
      openScreen: (v: { screenId: string; params?: Record<string, string> }) => { openedScreens.push(v); },
      close: () => {},
    });
    await pop.settle();
    // Switch popover target to Linux Box (host-b) so MacBook & Staging Box appear in Other devices.
    const pickerPrefix = locale === "zh-CN" ? "目标设备: MacBook" : "Target: MacBook";
    const pickerBtn = pop.all("Pressable").find(p => typeof p.accessibilityLabel === "string" && p.accessibilityLabel.startsWith(pickerPrefix));
    assert.ok(pickerBtn, "Missing popover device picker");
    (pickerBtn.onPress as () => void)();
    pop.render();
    (pop.find("Pressable", "Linux Box").onPress as () => void)();
    pop.render();
    await pop.settle();

    const popViews = pop.all("View");
    const popMacCard = popViews.find(v => {
      const cardTexts = collectNodeTexts(v.children);
      return cardTexts[0] === "MacBook" && cardTexts.includes("Request failed: [paseo-try:ERR_ACTIVE_SESSION] spoofed");
    });
    const popStagingCard = popViews.find(v => {
      const cardTexts = collectNodeTexts(v.children);
      return cardTexts[0] === "Staging Box" && cardTexts.includes(expectedRemoteMsg);
    });
    assert.ok(popMacCard, "Expected popover MacBook card to unescape RAW wire error without false i18n");
    assert.ok(popStagingCard, "Expected popover Staging Box card to decode structured RPC error");

    const goLabel = locale === "zh-CN" ? "前往" : "Go";
    (pop.find("Pressable", goLabel).onPress as () => void)();
    await pop.settle();
    assert.equal(openedScreens.length, 1);
    assert.equal((openedScreens[0]!.params as Props).jumpHostId, "host-b");
    pop.unmount();
  }
});

test("explicit other-device Open and +Agent while target A is loading cancel queued Shift+Enter without self-cancelling B", async () => {
  // 1. Main Screen: B +Agent fails -> late empty A catalog must NOT create or start agent on A; then B Open succeeds without self-cancel.
  resetHarness();
  const navEvents: Props[] = [];
  let failRemoteOpen = true;
  const remoteOpened: string[] = [];
  const remoteProjects = [
    { projectId: "prj_b1", projectRootPath: "/remote/host-b/brand-new-exp", projectDisplayName: "brand-new-exp", projectKind: "git" as const },
    { projectId: "prj_b2", projectRootPath: "/remote/host-b/another-exp", projectDisplayName: "another-exp", projectKind: "git" as const },
  ];
  remoteClients.set("host-b", {
    ...makeRemoteApi("host-b", { projects: remoteProjects }),
    workspaces: {
      ...makeRemoteApi("host-b", { projects: remoteProjects }).workspaces as Props,
      open: async ({ cwd }: { cwd: string }) => {
        if (failRemoteOpen) throw new Error("remote open failed");
        remoteOpened.push(cwd);
        return {
          id: "ws_host-b_open",
          projectId: "prj_b2",
          directory: cwd,
          agents: { create: async () => ({ id: "ag_b" }) },
        };
      },
    },
  });
  const emptyCatalog = (query: string) => ({
    ...makeLocalCatalog(),
    intent: { kind: "search_or_create", query, slug: query },
    entries: [],
    synthesizedAction: { action: "create", query, basename: `2026-12-14-${query}`, targetPath: `/local/2026-12-14-${query}` },
    observationComplete: true,
    rootErrors: [],
  });
  let resolveA!: (v: unknown) => void;
  rpcHandlers["try.catalog.query"] = input => {
    if (input.query === "brand-new-exp" || input.query === "another-exp") {
      return new Promise(resolve => { resolveA = resolve; });
    }
    return makeLocalCatalog();
  };

  const screen = mount(TryScreen, baseProps({
    navigation: {
      supportsFocusHost: true,
      openWorkspace: (v: Props) => navEvents.push({ kind: "workspace", ...v }),
      openAgent: (v: Props) => navEvents.push({ kind: "agent", ...v }),
    },
  }));
  await screen.settle();

  // Trigger loading on A, press Shift+Enter to queue pending submit, then click Other devices -> B -> + Agent (which fails).
  (screen.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)("brand-new-exp");
  screen.render();
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter", shiftKey: true },
    preventDefault() {},
  });
  screen.render();
  const agentBtnB = screen.all("Pressable").find(p => p.accessibilityLabel === "+ Agent");
  assert.ok(agentBtnB, "Missing + Agent button in Other devices");
  (agentBtnB.onPress as () => void)();
  await screen.settle();
  assert.ok(toastLog.some(msg => msg.includes("remote open failed")));

  // Now A's search finishes with no match: old Shift+Enter MUST NOT fire on A!
  resolveA(emptyCatalog("brand-new-exp"));
  await screen.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);
  assert.equal(navEvents.length, 0);

  // Repeat with plain Open on B succeeding: must NOT self-cancel B and must still kill A's queued Shift+Enter.
  failRemoteOpen = false;
  (screen.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)("another-exp");
  screen.render();
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter", shiftKey: true },
    preventDefault() {},
  });
  screen.render();
  const openBtnB = screen.all("Pressable").find(p => p.accessibilityLabel === "Open");
  assert.ok(openBtnB, "Missing Open button in Other devices");
  (openBtnB.onPress as () => void)();
  await screen.settle();
  assert.deepEqual(remoteOpened, ["/remote/host-b/another-exp"]);
  assert.deepEqual(navEvents[0], { kind: "workspace", workspaceId: "ws_host-b_open", serverId: "host-b", focusHost: true });

  resolveA(emptyCatalog("another-exp"));
  await screen.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);
  screen.unmount();
});

test("Quick Popover explicit other-device Open and +Agent while target A is loading cancel queued Shift+Enter without self-cancelling B", async () => {
  resetHarness();
  let failRemoteOpen = true;
  const emptyCatalog = (query: string) => ({
    ...makeLocalCatalog(),
    intent: { kind: "search_or_create", query, slug: query },
    entries: [],
    synthesizedAction: { action: "create", query, basename: `2026-12-14-${query}`, targetPath: `/local/2026-12-14-${query}` },
    observationComplete: true,
    rootErrors: [],
  });
  const popOpened: { screenId: string; params?: Record<string, string> }[] = [];
  const popRemoteProjects = [
    { projectId: "prj_p1", projectRootPath: "/remote/host-b/pop-exp-1", projectDisplayName: "pop-exp-1", projectKind: "git" as const },
    { projectId: "prj_p2", projectRootPath: "/remote/host-b/pop-exp-2", projectDisplayName: "pop-exp-2", projectKind: "git" as const },
  ];
  remoteClients.set("host-b", {
    ...makeRemoteApi("host-b", { projects: popRemoteProjects }),
    workspaces: {
      ...makeRemoteApi("host-b", { projects: popRemoteProjects }).workspaces as Props,
      open: async ({ cwd }: { cwd: string }) => {
        if (failRemoteOpen) throw new Error("popover remote open failed");
        return {
          id: "ws_pop_b",
          projectId: "prj_p2",
          directory: cwd,
          agents: { create: async () => ({ id: "ag_pop_b" }) },
        };
      },
    },
  });
  let resolvePopA!: (v: unknown) => void;
  rpcHandlers["try.catalog.query"] = input => {
    if (input.query === "pop-exp-1" || input.query === "pop-exp-2") {
      return new Promise(resolve => { resolvePopA = resolve; });
    }
    return makeLocalCatalog();
  };

  const pop = mount(TryQuickPopover, {
    ...baseProps(),
    openScreen: (v: { screenId: string; params?: Record<string, string> }) => { popOpened.push(v); },
    close: () => {},
  });
  await pop.settle();

  (pop.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)("pop-exp-1");
  pop.render();
  (pop.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter", shiftKey: true },
    preventDefault() {},
  });
  pop.render();
  (pop.find("Pressable", "+ Agent").onPress as () => void)();
  await pop.settle();
  assert.ok(toastLog.some(msg => msg.includes("popover remote open failed")));

  resolvePopA(emptyCatalog("pop-exp-1"));
  await pop.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);
  assert.equal(popOpened.length, 0);

  // Plain Open on B succeeds without self-cancelling, and late A catalog does NOT execute queued Shift+Enter.
  failRemoteOpen = false;
  (pop.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)("pop-exp-2");
  pop.render();
  (pop.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter", shiftKey: true },
    preventDefault() {},
  });
  pop.render();
  (pop.find("Pressable", "Open").onPress as () => void)();
  await pop.settle();
  assert.equal(popOpened.length, 1);
  assert.equal(popOpened[0]!.params?.jumpHostId, "host-b");
  assert.equal(popOpened[0]!.params?.jumpWorkspaceId, "ws_pop_b");

  resolvePopA(emptyCatalog("pop-exp-2"));
  await pop.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.intent.execute").length, 0);
  pop.unmount();
});

test("host removal without offline transition invalidates cache, drops stale in-flight replies, clears queued Enter, and refreshes on same-ID re-add (Main Screen & Quick Popover)", async () => {
  // 1. Main Screen: target host B removed directly -> re-added online with same ID (cached, in-flight, and queued Enter).
  resetHarness();
  const openedB: string[] = [];
  let listCallsB = 0;
  const resolversB: ((v: unknown) => void)[] = [];
  remoteClients.set("host-b", {
    ...makeRemoteApi("host-b", { onOpen: cwd => openedB.push(cwd) }),
    projects: {
      list: () => {
        listCallsB += 1;
        if (listCallsB === 1) {
          return Promise.resolve({
            projects: [{ projectId: "p1", projectRootPath: "/remote/b/repo-v1", projectDisplayName: "repo-v1", projectKind: "git" }],
          });
        }
        return new Promise(resolve => { resolversB.push(resolve); });
      },
    },
  });

  const screen = mount(TryScreen, baseProps({ params: { hostId: "host-b", queryNonce: "rem1" } }));
  await screen.settle();
  assert.equal(listCallsB, 1);
  assert.ok(screen.texts().some(t => t.includes("repo-v1")));

  // Remove B directly from host list (NO offline state!).
  currentHosts = [{ serverId: "host-a", label: "MacBook", status: "online" }];
  screen.render();
  await screen.settle();
  assert.equal(screen.texts().some(t => t.includes("repo-v1")), false);

  // Re-add B directly as online with the exact same serverId: must NOT serve stale repo-v1, must fetch fresh call #2.
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
  ];
  screen.render();
  await screen.settle();
  assert.equal(listCallsB, 2);
  assert.equal(screen.texts().some(t => t.includes("repo-v1")), false);

  // Queue Enter while call #2 is loading, then remove B again while call #2 is STILL in flight, then re-add B online (call #3).
  (screen.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter" },
    preventDefault() {},
  });
  screen.render();
  currentHosts = [{ serverId: "host-a", label: "MacBook", status: "online" }];
  screen.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
  ];
  screen.render();
  await screen.settle();
  assert.equal(listCallsB, 3);

  // Late call #2 resolves after re-add: must be DROPPED (repo-v2 never shown, Enter never fires).
  resolversB[0]!({
    projects: [{ projectId: "p2", projectRootPath: "/remote/b/repo-v2-stale", projectDisplayName: "repo-v2-stale", projectKind: "git" }],
  });
  await screen.settle();
  assert.equal(screen.texts().some(t => t.includes("repo-v2-stale")), false);
  assert.deepEqual(openedB, []);

  // Fresh call #3 resolves: repo-v3 renders cleanly, and queued Enter from before removal MUST NOT fire!
  resolversB[1]!({
    projects: [{ projectId: "p3", projectRootPath: "/remote/b/repo-v3-fresh", projectDisplayName: "repo-v3-fresh", projectKind: "git" }],
  });
  await screen.settle();
  assert.ok(screen.texts().some(t => t.includes("repo-v3-fresh")));
  assert.deepEqual(openedB, []);
  screen.unmount();
});

test("host removal without offline transition invalidates Other Devices and Quick Popover caches and drops stale replies", async () => {
  // 2. Main Screen Other Devices group: host B removed while in-flight -> re-added online -> old reply dropped, fresh renders.
  resetHarness();
  let otherCalls = 0;
  const otherResolvers: ((v: unknown) => void)[] = [];
  remoteClients.set("host-b", {
    ...makeRemoteApi("host-b"),
    projects: {
      list: () => {
        otherCalls += 1;
        return new Promise(resolve => { otherResolvers.push(resolve); });
      },
    },
  });
  const otherScreen = mount(TryScreen, baseProps());
  await otherScreen.settle();
  assert.equal(otherCalls, 1);

  currentHosts = [{ serverId: "host-a", label: "MacBook", status: "online" }];
  otherScreen.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
  ];
  otherScreen.render();
  await otherScreen.settle();
  assert.equal(otherCalls, 2);

  otherResolvers[0]!({
    projects: [{ projectId: "p_old", projectRootPath: "/remote/b/other-stale", projectDisplayName: "other-stale", projectKind: "git" }],
  });
  await otherScreen.settle();
  assert.equal(otherScreen.texts().some(t => t.includes("other-stale")), false);

  otherResolvers[1]!({
    projects: [{ projectId: "p_new", projectRootPath: "/remote/b/other-fresh", projectDisplayName: "other-fresh", projectKind: "git" }],
  });
  await otherScreen.settle();
  assert.ok(otherScreen.texts().some(t => t.includes("other-fresh")));
  otherScreen.unmount();
});

test("Quick Popover host removal without offline transition refreshes cache, drops stale reply, and clears queued Enter", async () => {
  // 3. Quick Popover: target host B removed without offline -> re-added online -> refreshes, drops stale reply, clears queued Enter.
  resetHarness();
  let popCallsB = 0;
  const popResolversB: ((v: unknown) => void)[] = [];
  const popOpenedB: string[] = [];
  remoteClients.set("host-b", {
    ...makeRemoteApi("host-b", { onOpen: cwd => popOpenedB.push(cwd) }),
    projects: {
      list: () => {
        popCallsB += 1;
        if (popCallsB === 1) {
          return Promise.resolve({
            projects: [{ projectId: "pp1", projectRootPath: "/remote/b/pop-v1", projectDisplayName: "pop-v1", projectKind: "git" }],
          });
        }
        return new Promise(resolve => { popResolversB.push(resolve); });
      },
    },
  });
  const popScreens: { screenId: string; params?: Record<string, string> }[] = [];
  const pop = mount(TryQuickPopover, {
    ...baseProps(),
    openScreen: (v: { screenId: string; params?: Record<string, string> }) => { popScreens.push(v); },
    close: () => {},
  });
  await pop.settle();
  openDevicePicker(pop, "Target: MacBook (Default)");
  (pop.find("Pressable", "Linux Box").onPress as () => void)();
  pop.render();
  await pop.settle();
  assert.equal(popCallsB, 1);
  assert.ok(pop.texts().some(t => t.includes("pop-v1")));

  // Remove B directly without offline, then re-add B online -> forces fresh call #2.
  currentHosts = [{ serverId: "host-a", label: "MacBook", status: "online" }];
  pop.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
  ];
  pop.render();
  await pop.settle();
  assert.equal(popCallsB, 2);
  assert.equal(pop.texts().some(t => t.includes("pop-v1")), false);

  // Queue Enter on popover while call #2 is loading, remove B, re-add B -> call #3 fires, stale call #2 dropped, Enter cleared.
  (pop.find("TextInput", "Search or create an experiment").onKeyPress as (e: Props) => void)({
    nativeEvent: { key: "Enter" },
    preventDefault() {},
  });
  pop.render();
  currentHosts = [{ serverId: "host-a", label: "MacBook", status: "online" }];
  pop.render();
  currentHosts = [
    { serverId: "host-a", label: "MacBook", status: "online" },
    { serverId: "host-b", label: "Linux Box", status: "online" },
  ];
  pop.render();
  await pop.settle();
  assert.equal(popCallsB, 3);

  popResolversB[0]!({
    projects: [{ projectId: "pp2", projectRootPath: "/remote/b/pop-v2-stale", projectDisplayName: "pop-v2-stale", projectKind: "git" }],
  });
  await pop.settle();
  assert.equal(pop.texts().some(t => t.includes("pop-v2-stale")), false);

  popResolversB[1]!({
    projects: [{ projectId: "pp3", projectRootPath: "/remote/b/pop-v3-fresh", projectDisplayName: "pop-v3-fresh", projectKind: "git" }],
  });
  await pop.settle();
  assert.ok(pop.texts().some(t => t.includes("pop-v3-fresh")));
  assert.deepEqual(popOpenedB, []);
  assert.equal(popScreens.length, 0);
  pop.unmount();
});

function makeDeferredLocalCatalog(options: {
  readonly status?: string | null;
  readonly intentId?: string;
  readonly targetName?: string;
  readonly pauseCode?: string | null;
  readonly aggregateState?: string;
} = {}) {
  const base = makeLocalCatalog("shared-app");
  const entry = base.entries[0]!;
  const deferred = options.status
    ? {
        id: options.intentId ?? "intent-1",
        sourcePath: "/local/shared-app",
        targetName: options.targetName ?? "grad-app",
        targetPath: `/code/${options.targetName ?? "grad-app"}`,
        status: options.status,
        blockingReasons: [],
        pauseReason: options.pauseCode ? "paused" : null,
        pauseCode: options.pauseCode ?? null,
        createdAtMs: 1_000,
        updatedAtMs: 1_500,
        quietSinceMs: options.status === "settling" ? 1_200 : null,
        settleMs: 15_000,
      }
    : null;
  return {
    ...base,
    entries: [{
      ...entry,
      item: {
        ...entry.item,
        aggregateState: options.aggregateState ?? "idle",
        deferredGraduate: deferred,
      },
    }],
  };
}

test("Integration Checklist Row 1 & Row 2: GraduateModal displays existing schedule, cancels preserving multi-selection, hides committing CTAs, and guards modal/device generations", async () => {
  resetHarness();
  let curStatus: string | null = "settling";
  let curIntentId = "intent-row1";
  rpcHandlers["try.catalog.query"] = () => makeDeferredLocalCatalog({ status: curStatus, intentId: curIntentId, targetName: "grad-app" });
  rpcHandlers["try.lifecycle.graduate.cancel"] = input => {
    assert.equal(input.expectedIntentId, curIntentId);
    curStatus = null;
    return { canceled: true, sourcePath: input.sourcePath };
  };
  let resolveSched1!: (v: unknown) => void;
  let schedCalls = 0;
  rpcHandlers["try.lifecycle.graduate.schedule"] = input => {
    schedCalls += 1;
    if (schedCalls === 1) {
      assert.equal(input.expectedIntentId, null);
      return new Promise(resolve => { resolveSched1 = resolve; });
    }
    curStatus = "armed";
    curIntentId = "intent-row2";
    return Promise.resolve(makeDeferredLocalCatalog({ status: "armed", intentId: curIntentId }).entries[0]!.item.deferredGraduate);
  };

  const screen = mount(TryScreen, baseProps());
  await screen.settle();

  // Select the local row, open GraduateModal -> sees scheduled targetName, status, and Cancel schedule CTA; cancel preserves selection!
  (screen.find("Pressable", "Select").onPress as () => void)();
  screen.render();
  assert.ok(screen.all("Pressable").some(p => p.accessibilityLabel === "Selected"));
  (screen.find("Pressable", "🎓 Graduate").onPress as () => void)();
  screen.render();
  assert.ok(screen.texts().some(t => t.includes("grad-app")));
  await (screen.all("Pressable").filter(p => p.accessibilityLabel === "Cancel schedule").pop()!.onPress as () => Promise<void>)();
  await screen.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.lifecycle.graduate.cancel").length, 1);
  assert.ok(screen.all("Pressable").some(p => p.accessibilityLabel === "Selected"), "Row 1: canceling deferred schedule must preserve multi-selection");

  // Committing state ('archiving') hides both replace and cancel CTAs inside GraduateModal!
  curStatus = "archiving";
  (screen.find("Modal").onOpenChange as (o: boolean) => void)(false);
  screen.render();
  rpcHandlers["try.catalog.query"] = () => makeDeferredLocalCatalog({ status: "archiving", intentId: "intent-arch", aggregateState: "archiving" });
  (screen.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)("sh");
  screen.render();
  await screen.settle();
  (screen.find("Pressable", "🎓 Graduate").onPress as () => void)();
  screen.render();
  await screen.settle();
  assert.equal(screen.all("Pressable").some(p => p.accessibilityLabel === "Cancel schedule"), false);
  assert.equal(screen.all("Pressable").some(p => p.accessibilityLabel === "⏳ Graduate when idle"), false);
  (screen.find("Modal").onOpenChange as (o: boolean) => void)(false);
  screen.render();

  // Row 2: busy local entry without schedule shows schedule CTA; stale request from closed modal 1 NEVER closes reopened modal 2!
  rpcHandlers["try.catalog.query"] = () => makeDeferredLocalCatalog({ status: null, aggregateState: "running" });
  (screen.find("TextInput", "Search or create an experiment").onChangeText as (v: string) => void)("shared");
  screen.render();
  await screen.settle();
  (screen.find("Pressable", "🎓 Graduate").onPress as () => void)();
  screen.render();
  await screen.settle();
  (screen.find("Pressable", "⏳ Graduate when idle").onPress as () => void)();
  // Force-replace modal 1 via new host graduate command (modal 2), then resolve modal 1's stale RPC!
  screen.unmount();
  const screen2 = mount(TryScreen, baseProps({ params: { graduatePath: "/local/shared-app", commandNonce: "m2" } }));
  await screen2.settle();
  resolveSched1(makeDeferredLocalCatalog({ status: "armed", intentId: "stale" }).entries[0]!.item.deferredGraduate);
  await screen2.settle();
  assert.equal(screen2.all("Modal").length, 1, "Row 2: stale schedule completion from old modal instance must NOT close newer modal");
  screen2.unmount();
});

test("Integration Checklist Row 3 & Row 4: CatalogRow cancel refreshes preserving selection, remoteOnly rows never expose local deferred RPCs, and 1.5s polling stops when local catalog disables", async () => {
  resetHarness();
  let curStatus: string | null = "paused";
  let queryCount = 0;
  rpcHandlers["try.catalog.query"] = () => {
    queryCount += 1;
    return makeDeferredLocalCatalog({ status: curStatus, intentId: "intent-row3", pauseCode: "ERR_MANUAL_CLEANUP_INCOMPLETE" });
  };
  rpcHandlers["try.lifecycle.graduate.cancel"] = input => {
    assert.equal(input.expectedIntentId, "intent-row3");
    curStatus = null;
    return { canceled: true, sourcePath: input.sourcePath };
  };

  const screen = mount(TryScreen, baseProps());
  await screen.settle();
  assert.ok(screen.texts().some(t => t.includes("Auto-graduate paused")));
  assert.ok(screen.texts().some(t => t.includes("Cleanup was interrupted before finishing")));
  (screen.find("Pressable", "Select").onPress as () => void)();
  screen.render();
  await (screen.find("Pressable", "Cancel schedule").onPress as () => Promise<void>)();
  await screen.settle();
  assert.equal(rpcCalls.filter(c => c.name === "try.lifecycle.graduate.cancel").length, 1);
  assert.ok(screen.all("Pressable").some(p => p.accessibilityLabel === "Selected"));

  // Switch active target to remote host-b while local entry has active schedule: remote target rows & OtherDevicesSection NEVER expose Cancel schedule!
  curStatus = "settling";
  openDevicePicker(screen, "Target: MacBook (Default)");
  (screen.find("Pressable", "Linux Box").onPress as () => void)();
  screen.render();
  await screen.settle();
  assert.equal(screen.all("Pressable").some(p => p.accessibilityLabel === "Cancel schedule"), false);
  assert.equal(screen.all("Pressable").some(p => p.accessibilityLabel === "🎓 Graduate"), false);

  // Row 4: unmounting while 1.5s active-schedule polling is armed stops polling immediately with zero further queries or post-unmount updates!
  const countBeforeUnmount = queryCount;
  screen.unmount();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(queryCount, countBeforeUnmount);
});

test("LA-11 & LB-02: mounted GraduateModal and CatalogRow drop stale schedule/cancel completions when live polling advances deferred.id to a third intent", async () => {
  resetHarness();
  let curIntentId: string | null = "one";
  let curTarget = "t-one";
  let pollCallback: (() => void) | null = null;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 1_500) {
      pollCallback = fn;
      return 999_001 as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms);
  }) as typeof setTimeout;
  (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    if ((id as unknown as number) === 999_001) { pollCallback = null; return; }
    origClearTimeout(id);
  }) as typeof clearTimeout;

  try {
    rpcHandlers["try.catalog.query"] = () =>
      makeDeferredLocalCatalog({ status: curIntentId ? "armed" : null, intentId: curIntentId ?? "none", targetName: curTarget });
    let resolveScheduleTwo!: (v: unknown) => void;
    rpcHandlers["try.lifecycle.graduate.schedule"] = input => {
      assert.equal(input.expectedIntentId, "one");
      return new Promise(r => { resolveScheduleTwo = r; });
    };
    let resolveCancelThree!: (v: unknown) => void;
    rpcHandlers["try.lifecycle.graduate.cancel"] = input => {
      assert.equal(input.expectedIntentId, "three");
      return new Promise(r => { resolveCancelThree = r; });
    };

    const screen = mount(TryScreen, baseProps());
    await screen.settle();
    (screen.find("Pressable", "🎓 Graduate").onPress as () => void)();
    screen.render();
    (screen.find("Pressable", "⏳ Graduate when idle").onPress as () => void)();

    // Live 1.5s poll fires while modal is STILL mounted and advances deferred.id from "one" -> "three"!
    curIntentId = "three";
    curTarget = "t-three";
    assert.ok(pollCallback, "expected 1.5s polling timer");
    (pollCallback as () => void)();
    await screen.settle();
    assert.ok(screen.texts().some(t => t.includes("t-three")));

    toastLog.length = 0;
    resolveScheduleTwo(makeDeferredLocalCatalog({ status: "armed", intentId: "two", targetName: "t-two" }).entries[0]!.item.deferredGraduate);
    await screen.settle();
    assert.equal(screen.all("Modal").length, 1, "LA-11/LB-02: stale response for 'two' must NOT close mounted modal displaying 'three'");
    assert.equal(toastLog.length, 0, "LA-11/LB-02: stale response for 'two' must NOT emit toast");

    // Close modal and test mounted CatalogRow cancel("three") superseded by poll advancing to "four"!
    (screen.find("Modal").onOpenChange as (o: boolean) => void)(false);
    screen.render();
    (screen.find("Pressable", "Cancel schedule").onPress as () => void)();
    curIntentId = "four";
    curTarget = "t-four";
    assert.ok(pollCallback);
    (pollCallback as () => void)();
    await screen.settle();
    toastLog.length = 0;
    resolveCancelThree({ canceled: true, sourcePath: "/local/shared-app" });
    await screen.settle();
    assert.equal(toastLog.length, 0, "LA-11/LB-02: stale row cancel for 'three' must NOT emit toast after poll moved to 'four'");
    screen.unmount();
  } finally {
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
    (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = origClearTimeout;
  }
});

test("LB-10: Integration Checklist Row 4 genuinely schedules 1500ms active-deferred setTimeout and drops active timer count to 0 on host switch and unmount", async () => {
  resetHarness();
  const active1500 = new Set<number>();
  let nextFakeId = 800_000;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 1_500) {
      const id = ++nextFakeId;
      active1500.add(id);
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms);
  }) as typeof setTimeout;
  (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    if (active1500.delete(id as unknown as number)) return;
    origClearTimeout(id);
  }) as typeof clearTimeout;

  try {
    rpcHandlers["try.catalog.query"] = () => makeDeferredLocalCatalog({ status: "armed", intentId: "poll-live" });
    const screen = mount(TryScreen, baseProps());
    await screen.settle();
    assert.ok(active1500.size >= 1, "LB-10: active local deferredGraduate must register a 1500ms polling timer");

    // Switch away to remote host-b -> active 1500ms timer count immediately drops to 0!
    openDevicePicker(screen, "Target: MacBook (Default)");
    (screen.find("Pressable", "Linux Box").onPress as () => void)();
    screen.render();
    await screen.settle();
    assert.equal(active1500.size, 0, "LB-10: switching away from local host must clear 1500ms polling timer to 0");

    // Switch back to local host -> re-arms 1500ms timer; unmount -> immediately clears to 0!
    openDevicePicker(screen, "Target: Linux Box");
    (screen.find("Pressable", "MacBook · Default").onPress as () => void)();
    screen.render();
    await screen.settle();
    assert.ok(active1500.size >= 1, "LB-10: returning to local host re-arms 1500ms polling timer");
    screen.unmount();
    assert.equal(active1500.size, 0, "LB-10: unmounting must clear active 1500ms polling timers to 0");
  } finally {
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
    (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = origClearTimeout;
  }
});

function installManual1500PollHook() {
  let pollFn: (() => void) | null = null;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 1_500) {
      pollFn = fn;
      return 999_101 as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms);
  }) as typeof setTimeout;
  (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    if ((id as unknown as number) === 999_101) {
      pollFn = null;
      return;
    }
    origClearTimeout(id);
  }) as typeof clearTimeout;
  return {
    firePoll() {
      assert.ok(pollFn, "expected active 1500ms poll timer");
      pollFn();
    },
    restore() {
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = origClearTimeout;
    },
  };
}

test("R2-08(a) & (b): GraduateModal and CatalogRow suppress stale schedule/cancel rejections and stale modal cancel resolutions after 1.5s polling switches intent ID", async () => {
  resetHarness();
  let curIntentId: string | null = "intent-a";
  let curTarget = "target-a";
  const poll = installManual1500PollHook();
  try {
    rpcHandlers["try.catalog.query"] = () =>
      makeDeferredLocalCatalog({ status: curIntentId ? "armed" : null, intentId: curIntentId ?? "none", targetName: curTarget });
    let rejectStaleSchedule!: (e: Error) => void;
    rpcHandlers["try.lifecycle.graduate.schedule"] = () => new Promise((_, rej) => { rejectStaleSchedule = rej; });
    const cancelDeferreds: Array<{ id: string; resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
    rpcHandlers["try.lifecycle.graduate.cancel"] = input =>
      new Promise((resolve, reject) => {
        cancelDeferreds.push({ id: String(input.expectedIntentId), resolve, reject });
      });

    const screen = mount(TryScreen, baseProps());
    await screen.settle();
    (screen.find("Pressable", "🎓 Graduate").onPress as () => void)();
    screen.render();
    (screen.find("Pressable", "⏳ Graduate when idle").onPress as () => void)();

    curIntentId = "intent-c";
    curTarget = "target-c";
    poll.firePoll();
    await screen.settle();
    toastLog.length = 0;
    rejectStaleSchedule(new Error("[ERR_CONCURRENT_HOST_CHANGE] stale schedule A"));
    await screen.settle();
    assert.equal(toastLog.length, 0, "R2-08(a): stale schedule rejection must NOT emit error toast on intent-c");

    // Modal cancel (strictly inside GraduateModal subtree!) in-flight while polling switches intent-c -> intent-d (stale resolution) and intent-d -> intent-e (stale rejection)!
    const modalCancelC = screen.findInModal("Pressable", "Cancel schedule");
    const rowCancelC = screen.find("Pressable", "Cancel schedule");
    assert.notEqual(modalCancelC, rowCancelC, "F-10: must target GraduateModal's own Cancel schedule button, not background CatalogRow");
    (modalCancelC.onPress as () => void)();
    assert.equal(cancelDeferreds.length, 1);
    assert.equal(cancelDeferreds[0]?.id, "intent-c");
    curIntentId = "intent-d";
    curTarget = "target-d";
    poll.firePoll();
    await screen.settle();
    toastLog.length = 0;
    cancelDeferreds.shift()!.resolve({ canceled: true, sourcePath: "/local/shared-app" });
    await screen.settle();
    assert.equal(toastLog.length, 0, "R2-08(b) & F-10: stale modal cancel resolution must NOT emit toast");

    (screen.findInModal("Pressable", "Cancel schedule").onPress as () => void)();
    assert.equal(cancelDeferreds[0]?.id, "intent-d");
    curIntentId = "intent-e";
    curTarget = "target-e";
    poll.firePoll();
    await screen.settle();
    toastLog.length = 0;
    cancelDeferreds.shift()!.reject(new Error("[ERR_CONCURRENT_HOST_CHANGE] stale modal cancel D"));
    await screen.settle();
    assert.equal(toastLog.length, 0, "R2-08(a) & F-10: stale modal cancel rejection must NOT emit error toast");

    // CatalogRow cancel rejection superseded by polling intent-e -> intent-f!
    (screen.find("Modal").onOpenChange as (o: boolean) => void)(false);
    screen.render();
    (screen.find("Pressable", "Cancel schedule").onPress as () => void)();
    curIntentId = "intent-f";
    curTarget = "target-f";
    poll.firePoll();
    await screen.settle();
    toastLog.length = 0;
    cancelDeferreds.shift()!.reject(new Error("[ERR_CONCURRENT_HOST_CHANGE] stale row cancel E"));
    await screen.settle();
    assert.equal(toastLog.length, 0, "R2-08(a): stale CatalogRow cancel rejection must NOT emit error toast");
    screen.unmount();
  } finally {
    poll.restore();
  }
});

test("R2-08(c): in-flight 1.5s polling catalog query resolving after device switch or unmount is ignored", async () => {
  resetHarness();
  const poll = installManual1500PollHook();
  try {
    let interceptNextLocalPoll = false;
    let resolveStaleLocalPoll!: (v: unknown) => void;
    rpcHandlers["try.catalog.query"] = () => {
      if (interceptNextLocalPoll) {
        interceptNextLocalPoll = false;
        return new Promise(r => { resolveStaleLocalPoll = r; });
      }
      return makeDeferredLocalCatalog({ status: "armed", intentId: "poll-c", targetName: "local-only-target" });
    };

    const screen = mount(TryScreen, baseProps());
    await screen.settle();
    interceptNextLocalPoll = true;
    poll.firePoll();

    // Switch target to remote Linux Box BEFORE the in-flight 1.5s local poll query resolves!
    openDevicePicker(screen, "Target: MacBook (Default)");
    (screen.find("Pressable", "Linux Box").onPress as () => void)();
    screen.render();
    await screen.settle();

    resolveStaleLocalPoll(makeDeferredLocalCatalog({ status: "paused", intentId: "stale-poll", targetName: "STALE_LOCAL_POLL_PAYLOAD" }));
    await screen.settle();
    assert.equal(
      screen.texts().some(t => t.includes("STALE_LOCAL_POLL_PAYLOAD")),
      false,
      "R2-08(c): stale local 1.5s poll resolving after device switch must NOT overwrite remote view",
    );

    // Switch back to local, start another in-flight 1.5s poll, unmount BEFORE it resolves!
    openDevicePicker(screen, "Target: Linux Box");
    (screen.find("Pressable", "MacBook · Default").onPress as () => void)();
    screen.render();
    await screen.settle();
    interceptNextLocalPoll = true;
    poll.firePoll();
    screen.unmount();
    resolveStaleLocalPoll(makeDeferredLocalCatalog({ status: "armed", intentId: "post-unmount" }));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(screen.postUnmountUpdates, 0, "F-10: stale polling catalog query resolving after unmount must produce 0 post-unmount state updates");
    assert.equal(toastLog.length, 0);
  } finally {
    poll.restore();
  }
});
