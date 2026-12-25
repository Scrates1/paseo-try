import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeApp } from "./setup.ts";
const { trySettings } = await import("../shared/settings.ts");
import type { Catalog } from "../client/use-try-rpc.ts";

// Load production TSX directly. Host controls are leaves, while plugin components,
// state, callback closures, effect dependencies and refs survive each rerender.
type Props = Record<string, any>;
type Element = { type: string | ((props: any) => unknown); props: Props; key?: string };
type Cell = { value?: any; deps?: readonly unknown[]; cleanup?: () => void; layout?: boolean };
type Root = { dirty: boolean; layoutEffects: (() => void)[]; effects: (() => void)[]; postUnmountUpdates: number };
type Slot = { cells: Cell[]; cursor: number; mounted: boolean; root: Root };
let active: Slot | undefined;
// React keeps a skipped low-priority update in the hook's base queue together with every later update and
// replays them in dispatch order. `startTransition` defers updates; later sync updates apply immediately and
// are also queued; `replayTransition` rebases each touched cell from its base value. Render-phase updates are
// applied but never queued, like React 19's rerenderReducer, so a replay drops them.
type LaneQueue = { cell: Cell; root: Root; base: unknown; updates: ((value: unknown) => unknown)[] };
let lane: { deferred: boolean; queues: Map<Cell, LaneQueue> } | null = null;
function startTransition(work: () => void) {
  lane ??= { deferred: false, queues: new Map() };
  lane.deferred = true;
  try { work(); } finally { lane.deferred = false; }
}
function replayTransition() {
  const queues = lane?.queues ?? new Map<Cell, LaneQueue>();
  lane = null;
  for (const queue of queues.values()) {
    const value = queue.updates.reduce((v, update) => update(v), queue.base);
    queue.root.dirty ||= !Object.is(queue.cell.value, value);
    queue.cell.value = value;
  }
}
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
      const update = typeof next === "function" ? next as (value: unknown) => unknown : () => next;
      if (lane && !active) {
        const queue: LaneQueue = lane.queues.get(c) ?? { cell: c, root: owner.root, base: c.value, updates: [] };
        lane.queues.set(c, queue); queue.updates.push(update);
        if (lane.deferred) return;
      }
      const value = update(c.value);
      owner.root.dirty ||= !Object.is(c.value, value);
      c.value = value;
    }];
  },
  useRef(value: unknown) { const c = cell(); return c.value ??= {current: value}; },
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
const toast = { show: (message: string) => toastLog.push(message) };
const calls: {name: string; input: Props}[] = [];
const handlers: Record<string, (input: Props) => unknown> = {};
const bindings = new Map<string, (input: Props) => Promise<unknown>>();
const state = {status: "ready", values: trySettings.schema.parse({}), revision: "r7", saving: false, saveError: null,
  save: async (values: Props, revision: string) => { calls.push({name: "save", input: {values, revision}}); return true; }};
let activeLocale = "en";
const sdk = {
  useSettings: () => state,
  useRpc(contract: {name: string; input: {parse(value: unknown): Props}}) {
    if (!bindings.has(contract.name)) bindings.set(contract.name, async input => {
      const parsed = contract.input.parse(input);
      calls.push({name: contract.name, input: parsed});
      return handlers[contract.name](parsed);
    });
    return bindings.get(contract.name);
  },
  defineTranslations: (value: Props) => ({ ...value, message: (key: string) => value.resources.en[key] }),
  useTranslation: (value: Props) => ({locale: activeLocale, t: (key: string) => (value.resources[activeLocale] ?? value.resources.en)[key]}),
};
const jsx = (type: Element["type"], props: Props, key?: string): Element => ({type, props, key});
const Modal = Object.assign((props: Props) => jsx("Modal", props), {Content: "Modal.Content"});
const ui = Object.assign(Object.fromEntries(["SidebarRow", "TextInput", "ScrollView", "SettingsSection", "SettingsCard",
  "SettingsRow", "SettingsInput", "SettingsSwitch", "SettingsSelect", "SettingsAction"].map(name => [name, name])), {Modal, useToast: () => toast});
const modules: Record<string, Props> = {react: hooks, "react/jsx-runtime": {jsx, jsxs: jsx},
  "react-native": {View: "View", Text: "Text", Pressable: "Pressable"}, "@getpaseo/plugin/client": sdk, "@getpaseo/plugin/client/ui": ui};
Object.assign(globalThis, { tryTestModules: modules });
const { loadEsbuild } = await import(join(runtimeApp, "node_modules/@getpaseo/server/dist/server/server/plugins/compiler-esbuild.js"));
const esbuild = loadEsbuild();
registerHooks({
  resolve(specifier, context, next) {
    if (modules[specifier]) {
      const source = Object.keys(modules[specifier]).map(k => "export const " + k + "=globalThis.tryTestModules[" + JSON.stringify(specifier) + "]." + k).join("\n");
      return {url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true};
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith(".tsx")) return next(url, context);
    const result = esbuild.transformSync(readFileSync(fileURLToPath(url), "utf8"), {loader: "tsx", jsx: "automatic", format: "esm"});
    return {format: "module", source: result.code, shortCircuit: true};
  },
});
const {default: contribute} = await import("../index.client.tsx");
const {TryScreen} = await import("../client/try-screen.tsx");
const {SettingsScreen} = await import("../client/settings-screen.tsx");
const {SidebarHeader, TryQuickPopover} = await import("../client/sidebar-header.tsx");
const {formatRelativeAge} = await import("../client/catalog-row.tsx");
const {decodeWireError, errorText, messages} = await import("../client/i18n.ts");

function mount(component: Element["type"], props: Props) {
  const root: Root = {dirty: false, layoutEffects: [], effects: [], postUnmountUpdates: 0};
  const slots = new Map<string, Slot>();
  const visited = new Set<string>();
  let mounted = true;
  function dispose(slot: Slot, layoutOnly?: boolean) {
    slot.mounted = false;
    for (const cell of slot.cells) {
      if (layoutOnly !== undefined && Boolean(cell.layout) !== layoutOnly) continue;
      const cleanup = cell.cleanup;
      cell.cleanup = undefined;
      cleanup?.();
    }
  }
  function assertNoLateUpdates() {
    assert.equal(root.postUnmountUpdates, 0, "setState called after component unmount");
  }
  let nodes: Element[] = [];
  function visit(child: any, path: string) {
    if (Array.isArray(child)) { child.forEach((v, i) => visit(v, path + "/" + (v?.key ?? i))); return; }
    if (!child || typeof child !== "object") return;
    if (typeof child.type === "function") {
      const id = path + "/" + child.type.name + "/" + (child.key ?? "");
      visited.add(id);
      if (!slots.has(id)) slots.set(id, { cells: [], cursor: 0, mounted: true, root });
      active = slots.get(id)!;
      active.cursor = 0;
      const element = child.type(child.props);
      active = undefined;
      visit(element, id);
    } else {
      nodes.push(child);
      visit(child.props.children, path + "/body");
      visit(child.props.trailing, path + "/trailing");
    }
  }
  function render() {
    assert.ok(mounted);
    assertNoLateUpdates();
    root.dirty = false; nodes = []; visited.clear(); root.layoutEffects = []; root.effects = [];
    visit(jsx(component, props), "root");
    const unmounted: Slot[] = [];
    for (const [id, slot] of slots) if (!visited.has(id)) {
      slots.delete(id);
      slot.mounted = false;
      unmounted.push(slot);
    }
    // React's 4-phase commit order: layout cleanups -> layout effects -> passive cleanups -> passive effects.
    for (const slot of unmounted) dispose(slot, true);
    for (const effect of root.layoutEffects) effect();
    for (const slot of unmounted) dispose(slot, false);
    for (const effect of root.effects) effect();
  }
  render();
  return {
    async settle() {
      for (let i = 0; i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
        assertNoLateUpdates();
        if (!mounted || !root.dirty) return;
        render();
      }
      throw Error("Unstable component");
    },
    render, assertNoLateUpdates,
    unmount() {
      mounted = false; nodes = [];
      const remaining = [...slots.values()];
      slots.clear();
      for (const slot of remaining) slot.mounted = false;
      for (const slot of remaining) dispose(slot, true);
      for (const slot of remaining) dispose(slot, false);
      assertNoLateUpdates();
    },
    all(type: string) { return nodes.filter(n => n.type === type).map(n => n.props); },
    buttons() { return nodes.filter(n => n.type === "Pressable").map(n => n.props); },
    find(type: string, label?: string) {
      const node = nodes.find(n => n.type === type && (label === undefined || (n.props.accessibilityLabel ?? n.props.actionLabel ?? n.props.label) === label));
      assert.ok(node, type + " " + label); return node.props;
    },
    has(type: string, label: string) { return nodes.some(n => n.type === type && n.props.accessibilityLabel === label); },
  };
}

const catalogRPC = "try.catalog.query", exec = "try.intent.execute", cleanup = "try.lifecycle.cleanup", sweep = "try.sweeper.run";
const item = {id: "try:demo", entryPath: "/fixture/demo", realPath: "/fixture/demo", basename: "demo", displayName: "demo",
  isGitRepo: true, isSymlink: false, tier: "try", workspaces: [], aggregateState: "unregistered", effectiveActivityMs: 1};
const entry = {item, matchedField: null, highlightPositions: [], score: 4};
const base = {entries: [entry], synthesizedAction: null, idleCandidateCount: 2, observationComplete: true, rootErrors: [], stats: {totalTries: 1, totalCode: 0, activeTryWorkspaces: 0}};
function setup(data: Props = base) {
  calls.length = 0; toastLog.length = 0;
  handlers[catalogRPC] = () => data;
  handlers[exec] = () => ({workspaceId: "w", agentId: null});
  handlers[sweep] = () => ({observationComplete: true, candidates: [], execution: {stowedProjectIds: [], skipped: []}});
  return {params: {} as Record<string,string>, host: {id: "host"}, layout: {compact: false, platform: "web"}, theme: {colors: {}}};
}
function key(screen: ReturnType<typeof mount>, key: string, flags: Props = {}) {
  screen.find("TextInput").onKeyPress({nativeEvent: {key, ...flags}, preventDefault() {}});
}
const sent = (name: string) => calls.filter(c => c.name === name).map(c => c.input);

test("client registers every slot and disposes in reverse order", async () => {
  const added: string[] = [], removed: string[] = [], slots: Props[] = [];
  const context = new Proxy({}, {get: (_, method: string) => (slot: Props) => {
    if (method === "addSlashCommand") assert.ok(!slots.some(other => other.name === slot.name));
    const id = [method, slot.id ?? slot.name, slot.context ?? ""].join("/");
    added.push(id); slots.push(slot); return () => { removed.push(id); };
  }});
  const stop = contribute(context as Parameters<typeof contribute>[0]);
  assert.deepEqual(added, ["addScreen/try/", "addSidebarHeaderItem/launcher/", "addSettingsScreen/settings/",
    "addCommandCenterItem/open/global", "addCommandCenterItem/graduate/workspace", "addCommandCenterItem/stow/workspace",
    "addSlashCommand/try/workspace"]);
  const screens: Props[] = [];
  const ctx = {args: "needle", workspace: {directory: "/fixture"}, openScreen: (s: Props) => screens.push(s)};
  slots.at(-1)!.onSubmit(ctx);
  slots[4].onSelect(ctx);
  assert.deepEqual([screens[0].screenId, screens[0].params.q], ["try", "needle"]);
  assert.equal(screens[1].params.graduatePath, "/fixture");
  await stop(); assert.deepEqual(removed, added.reverse());
});

for (const flag of ["isComposing", "repeat"]) test(flag + " suppresses Enter and Alt+N", async () => {
  const screen = mount(TryScreen, setup()); await screen.settle();
  key(screen, "Enter", {[flag]: true}); key(screen, "n", {altKey: true, [flag]: true});
  assert.deepEqual(sent(exec), []);
  key(screen, "Enter"); assert.equal(sent(exec).length, 1);
});
test("submittingRef blocks Enter and clicks while execute is pending", async () => {
  const screen = mount(TryScreen, setup()); await screen.settle();
  let finish!: (value: unknown) => void;
  handlers[exec] = () => new Promise(resolve => { finish = resolve; });
  key(screen, "Enter"); key(screen, "Enter"); screen.find("Pressable", "Open").onPress();
  assert.equal(sent(exec).length, 1);
  finish({workspaceId: "w"}); await screen.settle();
  key(screen, "Enter"); assert.equal(sent(exec).length, 2);
  finish({workspaceId: "w"}); await screen.settle();
});
test("old host handles a jump using toast", async () => {
  const props = setup(); props.params.jumpWorkspaceId = "w";
  const screen = mount(TryScreen, props); await screen.settle();
  assert.equal(toastLog.length, 1); assert.match(toastLog[0], /sidebar/);
});
test("jump parameters are consumed once across rerenders", async () => {
  const opened: Props[] = [], props = {...setup(), navigation: {openWorkspace: (v: Props) => opened.push(v)}};
  props.params = {jumpWorkspaceId: "w", jumpNonce: "1"};
  const screen = mount(TryScreen, props); await screen.settle();
  props.params = {...props.params}; screen.render(); screen.render();
  assert.deepEqual(opened, [{workspaceId: "w", serverId: "host"}]);
  props.params.jumpNonce = "2"; screen.render(); assert.equal(opened.length, 2);
});
test("row touch actions, mark, rename, graduation and worktree prefill", async () => {
  const screen = mount(TryScreen, setup()); await screen.settle();
  for (const label of ["Open", "+ Agent", "🌿 Worktree", "🎓 Graduate", "✏️ Rename", "🗑️ Clean up", "Select"]) screen.find("Pressable", label);
  await screen.find("Pressable", "+ Agent").onPress(); await screen.settle(); assert.equal(sent(exec)[0].spawnAgent, true);
  screen.find("Pressable", "Select").onPress(); screen.render(); screen.find("Pressable", "Clean up selected · 1");
  screen.find("Pressable", "✏️ Rename").onPress(); screen.render();
  screen.find("TextInput", "Target project name").onChangeText("renamed"); screen.render();
  handlers["try.lifecycle.rename"] = () => ({});
  await screen.find("Pressable", "Save").onPress(); await screen.settle();
  assert.deepEqual(sent("try.lifecycle.rename"), [{targetPath: item.entryPath, newBasename: "renamed"}]);
  screen.find("Pressable", "🎓 Graduate").onPress(); screen.render(); screen.find("Modal").onOpenChange(false); screen.render();
  screen.find("Pressable", "🌿 Worktree").onPress(); screen.render(); assert.equal(screen.find("TextInput").value, "wt demo ");
});

const actions: NonNullable<Catalog["synthesizedAction"]>[] = [
  {action: "create", query: "demo", basename: "dated-demo", targetPath: "/fixture/dated-demo"},
  {action: "clone", remoteUrl: "https://github.com/a/b.git", slug: "a-b", basename: "dated-b", targetPath: "/fixture/dated-b"},
  {action: "checkout_pr", remoteUrl: "https://github.com/a/b.git", slug: "pr", prNumber: 3, basename: "pr-3", targetPath: "/fixture/pr-3"},
  {action: "cut_worktree", sourceRepo: "demo", sourceRepoPath: "/fixture/demo", topic: "topic", branchName: "topic", basename: "dated-topic", targetPath: "/fixture/topic"},
];
for (const action of actions) test(action.action + " predicted action supports touch and Shift+Enter", async () => {
  const screen = mount(TryScreen, setup({...base, synthesizedAction: action})); await screen.settle();
  key(screen, "ArrowDown"); screen.render(); key(screen, "Enter", {shiftKey: true}); await screen.settle();
  assert.equal(sent(exec)[0].action, action.action); assert.equal(sent(exec)[0].spawnAgent, true);
  const primary = screen.buttons().find(p => p.accessibilityLabel.endsWith(action.basename));
  assert.ok(primary); await primary.onPress(); await screen.settle();
  assert.equal(sent(exec)[1].spawnAgent, false);
  await screen.find("Pressable", "Create and start Agent").onPress(); await screen.settle();
  assert.equal(sent(exec)[2].action, action.action);
});

test("dirty cleanup retries only blocked entries after explicit confirmation", async () => {
  const other = {...item, id: "other", basename: "other", entryPath: "/fixture/other"};
  const screen = mount(TryScreen, setup({...base, entries: [entry, {...entry, item: other}]})); await screen.settle();
  screen.find("Pressable", "Select").onPress(); screen.render();
  screen.find("Pressable", "Select").onPress(); screen.render();
  screen.find("Pressable", "Clean up selected · 2").onPress(); screen.render();
  handlers[cleanup] = input => input.forceDirty ? {processed: [{path: item.entryPath}], blocked: []}
    : {processed: [{path: other.entryPath}], blocked: [{path: item.entryPath, code: "ERR_DIRTY_WORKTREE", reason: "dirty"}]};
  await screen.find("Pressable", "Apply").onPress(); await screen.settle();
  assert.deepEqual(sent(cleanup), [{mode: "trash", targetPaths: [item.entryPath, other.entryPath], forceDirty: false}]);
  await screen.find("Pressable", "Confirm moving uncommitted changes to trash").onPress();
  assert.deepEqual(sent(cleanup)[1], {mode: "trash", targetPaths: [item.entryPath], forceDirty: true});
});
test("idle banner executes an explicit sweep", async () => {
  const screen = mount(TryScreen, setup()); await screen.settle();
  assert.deepEqual(sent(sweep), []);
  await screen.find("Pressable", "🧹 Stow idle experiments · 2").onPress(); assert.deepEqual(sent(sweep), [{dryRun: false}]);
});
test("settings saves the full document against the displayed revision and previews candidates", async () => {
  const screen = mount(SettingsScreen, setup());
  screen.find("SettingsInput", "Experiments directory").onChangeText("/fixture/tries");
  screen.find("SettingsSwitch", "Initialize Git for new experiments").onValueChange(false); screen.render();
  await screen.find("SettingsAction", "Save").onPress();
  assert.deepEqual(sent("save"), [{revision: "r7", values: {...state.values, triesRoot: "/fixture/tries", autoGitInit: false}}]);
  await screen.find("SettingsAction", "Preview idle candidates").onPress();
  assert.deepEqual(sent(sweep), [{dryRun: true}]);
});
test("sidebar trailing control opens popover and forwards workspace and agent through screen params", async () => {
  const screens: Props[] = [], order: string[] = [];
  const props = {...setup(), currentScreen: {screenId: "try"}, openScreen(s: Props) { screens.push(s); order.push("screen"); },
    openPopover(c: unknown) { assert.equal(c, TryQuickPopover); order.push("popover"); }, close() {order.push("close");}};
  const header = mount(SidebarHeader, props); await header.settle();
  assert.equal(header.find("SidebarRow").active, true);
  header.find("SidebarRow").onPress(); header.find("Pressable", "Quick search").onPress({stopPropagation: () => order.push("stop")});
  const pop = mount(TryQuickPopover, props); await pop.settle();
  handlers[exec] = () => ({workspaceId: "w", agentId: "a"});
  await pop.find("Pressable", "demo").onPress();
  assert.deepEqual(order, ["screen", "stop", "popover", "close", "screen"]);
  const params = screens[1].params;
  assert.equal(params.jumpWorkspaceId, "w"); assert.equal(params.jumpAgentId, "a"); assert.ok(params.jumpNonce);
});


test("browser keydown honors composition and repeat and consumes Alt+N once", async () => {
  const screen = mount(TryScreen, setup()); await screen.settle();
  const target = new EventTarget();
  screen.find("TextInput").ref.current = target; screen.render();
  function dispatch(flags: Props) {
    const event = Object.assign(new Event("keydown", {cancelable: true}), {key: "Enter"}, flags);
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  dispatch({isComposing: true}); dispatch({repeat: true});
  assert.deepEqual(sent(exec), []);
  assert.ok(dispatch({key: "ñ", code: "KeyN", altKey: true}));
  key(screen, "Enter");
  assert.deepEqual(sent(exec), [{action: "create", query: "", spawnAgent: false}]);
  await screen.settle();
});

test("alias row offers only alias removal and never submits its canonical target", async () => {
  const alias = {...item, entryPath: "/fixture/old-name", realPath: "/code/demo", isSymlink: true, tier: "code"};
  const screen = mount(TryScreen, setup({...base, entries: [{...entry, item: alias}]})); await screen.settle();
  assert.ok(!screen.has("Pressable", "✏️ Rename") && !screen.has("Pressable", "🎓 Graduate"));
  screen.find("Pressable", "🗑️ Clean up").onPress(); screen.render();
  for (const name of ["Move to recoverable trash", "Permanently delete files"]) assert.ok(!screen.has("Pressable", name));
  handlers[cleanup] = () => ({processed: [{path: alias.entryPath}], blocked: []});
  await screen.find("Pressable", "Apply").onPress();
  assert.deepEqual(sent(cleanup), [{mode: "unlink_alias", targetPaths: [alias.entryPath], forceDirty: false}]);
});

test("permanent deletion needs a second confirmation", async () => {
  const screen = mount(TryScreen, setup()); await screen.settle();
  key(screen, "d", {altKey: true}); screen.render();
  screen.find("Pressable", "Permanently delete files").onPress(); screen.render();
  const apply = screen.find("Pressable", "Apply");
  assert.ok(apply.disabled); apply.onPress(); assert.deepEqual(sent(cleanup), []);
  screen.find("Pressable", "☐ I confirm permanent deletion").onPress(); screen.render();
  handlers[cleanup] = () => ({processed: [{path: item.entryPath}], blocked: []});
  await screen.find("Pressable", "Apply").onPress();
  assert.equal(sent(cleanup)[0].mode, "hard_delete");
});

test("command preset previews a clean graduation name and reports both warnings before navigation", async () => {
  const opened: Props[] = [], props = {...setup(), navigation: {openWorkspace: (v: Props) => opened.push(v)}};
  props.params.graduatePath = "/fixture/2026-12-08-demo";
  const screen = mount(TryScreen, props); await screen.settle();
  const field = screen.find("TextInput", "Target project name");
  assert.equal(field.value, "demo"); field.onChangeText("library"); screen.render();
  handlers["try.lifecycle.graduate"] = () => ({symlinkWarning: "alias warning", openWarning: "open warning", workspaceId: "new"});
  const button = screen.buttons().filter(p => p.accessibilityLabel === "🎓 Graduate").pop();
  assert.ok(button); await button.onPress();
  assert.deepEqual(sent("try.lifecycle.graduate"), [{sourcePath: props.params.graduatePath, targetName: "library"}]);
  assert.deepEqual(toastLog, ["alias warning", "open warning"]);
  assert.deepEqual(opened, [{workspaceId: "new", serverId: "host"}]);
});

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

for (const [surface, label, component] of [
  ["screen", "Open", TryScreen], ["popover", "demo", TryQuickPopover],
] as const) test(surface + " ignores a late execute result and a detached press handler", async () => {
  const navigation: string[] = [];
  const props = {...setup(), navigation: {openWorkspace: () => navigation.push("workspace"), openAgent: () => navigation.push("agent")},
    close: () => navigation.push("close"), openScreen: () => navigation.push("screen")};
  const request = pending<Props>();
  handlers[exec] = () => request.promise;
  const ui = mount(component, props); await ui.settle();
  const press = ui.find("Pressable", label).onPress;
  const running = press();
  assert.equal(sent(exec).length, 1);
  ui.unmount();
  request.resolve({workspaceId: "w", warning: "late warning"});
  await running;
  await press();
  assert.equal(sent(exec).length, 1);
  assert.deepEqual(navigation, []);
  assert.deepEqual(toastLog, []);
  ui.assertNoLateUpdates();
});

test("unmounted submission suppresses a late RPC error", async () => {
  const ui = mount(TryScreen, setup()); await ui.settle();
  const request = pending<Props>();
  handlers[exec] = () => request.promise;
  const running = ui.find("Pressable", "Open").onPress();
  ui.unmount(); request.reject(Error("offline")); await running;
  assert.deepEqual(toastLog, []);
  ui.assertNoLateUpdates();
});

for (const leaveScreen of [false, true]) test("save resolves after " + (leaveScreen ? "settings closes" : "the form revision changes"), async () => {
  const props = setup(), request = pending<boolean>();
  const save = state.save, revision = state.revision;
  try {
    state.save = () => request.promise;
    const ui = mount(SettingsScreen, props);
    const saving = ui.find("SettingsAction", "Save").onPress();
    state.revision = "r8"; ui.render();
    if (leaveScreen) ui.unmount();
    request.resolve(true); await saving;
    assert.deepEqual(toastLog, leaveScreen ? [] : ["Settings saved"]);
    ui.assertNoLateUpdates();
  } finally { state.save = save; state.revision = revision; }
});

test("new graduation command replaces an in-flight cleanup modal", async () => {
  const props = setup(), ui = mount(TryScreen, props); await ui.settle();
  ui.find("Pressable", "🗑️ Clean up").onPress(); ui.render();
  const request = pending<Props>(); handlers[cleanup] = () => request.promise;
  const cleaning = ui.find("Pressable", "Apply").onPress();
  props.params.graduatePath = "/fixture/2026-12-08-library///"; ui.render(); await ui.settle();
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
  assert.equal(ui.find("TextInput", "Target project name").value, "library");
  request.resolve({processed: [{path: item.entryPath}], blocked: []}); await cleaning;
  assert.equal(sent(catalogRPC).length, 1);
  ui.assertNoLateUpdates();
});

test("command graduation replaces rename and prunes only the moved path, then rename clears the other mark", async () => {
  const other = {...item, id: "try:two", entryPath: "/fixture/two", realPath: "/fixture/two", basename: "two"};
  const props = setup({...base, entries: [entry, {...entry, item: other}]});
  const ui = mount(TryScreen, props); await ui.settle();
  for (const pressable of ui.buttons().filter(b => b.accessibilityLabel === "Select")) pressable.onPress();
  ui.render(); ui.find("Pressable", "Clean up selected · 2");
  ui.find("Pressable", "✏️ Rename").onPress(); ui.render();
  props.params.graduatePath = item.entryPath; ui.render(); await ui.settle();
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
  handlers["try.lifecycle.graduate"] = () => ({workspaceId: null});
  // Keep the catalog response stale to prove the successful mutation itself prunes the mark.
  const confirm = ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop();
  assert.ok(confirm); await confirm.onPress(); await ui.settle();
  ui.find("Pressable", "Clean up selected · 1");
  const renames = ui.buttons().filter(b => b.accessibilityLabel === "✏️ Rename");
  renames[1].onPress(); ui.render();
  ui.find("TextInput", "Target project name").onChangeText("renamed"); ui.render();
  handlers["try.lifecycle.rename"] = () => ({});
  await ui.find("Pressable", "Save").onPress(); await ui.settle();
  assert.deepEqual(sent("try.lifecycle.rename"), [{targetPath: other.entryPath, newBasename: "renamed"}]);
  assert.ok(!ui.has("Pressable", "Clear selection"));
});

test("catalog refresh replaces a marked directory with its live alias for batch cleanup", async () => {
  const ui = mount(TryScreen, setup()); await ui.settle();
  ui.find("Pressable", "Select").onPress(); ui.render();
  const alias = {...item, tier: "code", id: "code:demo", realPath: "/code/demo", isSymlink: true};
  handlers[catalogRPC] = () => ({...base, entries: [{...entry, item: alias}]});
  await ui.find("Pressable", "🧹 Stow idle experiments · 2").onPress(); await ui.settle();
  ui.find("Pressable", "Selected"); ui.find("Pressable", "Clean up selected · 1").onPress(); ui.render();
  ui.find("Pressable", "Remove alias only and keep project files");
  for (const label of ["Move to recoverable trash", "Permanently delete files", "Stow and keep files"]) {
    assert.ok(!ui.has("Pressable", label));
  }
  handlers[cleanup] = () => ({processed: [], blocked: []});
  await ui.find("Pressable", "Apply").onPress(); await ui.settle();
  assert.deepEqual(sent(cleanup), [{mode: "unlink_alias", targetPaths: [alias.entryPath], forceDirty: false}]);
  ui.find("Modal").onOpenChange(false); ui.render();
  ui.find("Pressable", "Clear selection").onPress(); ui.render();
  assert.ok(!ui.has("Pressable", "Clean up selected · 1"));
  ui.find("Pressable", "Select");
});

test("hidden selections survive filtered or truncated results and expire on a complete catalog", async () => {
  const ui = mount(TryScreen, setup()); await ui.settle();
  ui.find("Pressable", "Select").onPress(); ui.render();
  handlers[catalogRPC] = () => ({...base, entries: []});
  ui.find("TextInput").onChangeText("hidden"); ui.render(); await ui.settle();
  ui.find("Pressable", "Clear selection");
  ui.find("Pressable", "Projects").onPress(); ui.render();
  ui.find("TextInput").onChangeText(""); ui.render(); await ui.settle();
  ui.find("Pressable", "Clear selection");
  const page = Array.from({length: 80}, (_, n) => ({...entry, item: {...item, id: String(n), entryPath: "/fixture/" + n}}));
  handlers[catalogRPC] = () => ({...base, entries: page});
  ui.find("Pressable", "All").onPress(); ui.render(); await ui.settle();
  ui.find("Pressable", "Clear selection");
  handlers[catalogRPC] = () => ({...base, entries: []});
  await ui.find("Pressable", "🧹 Stow idle experiments · 2").onPress(); await ui.settle();
  assert.ok(!ui.has("Pressable", "Clear selection"));
});

test("a late catalog response cannot replace newer search results", async () => {
  const ui = mount(TryQuickPopover, setup()); await ui.settle();
  const first = pending<Props>(), second = pending<Props>();
  handlers[catalogRPC] = input => input.query === "a" ? first.promise : second.promise;
  ui.find("TextInput").onChangeText("a"); ui.render();
  ui.find("TextInput").onChangeText("ab"); ui.render();
  assert.deepEqual(sent(catalogRPC).map(r => r.query), ["", "a", "ab"]);
  second.resolve({...base, entries: [{...entry, item: {...item, basename: "ab match"}}]}); await ui.settle();
  ui.find("Pressable", "ab match");
  first.resolve({...base, entries: [{...entry, item: {...item, basename: "stale match"}}]}); await ui.settle();
  ui.find("Pressable", "ab match");
  assert.ok(!ui.has("Pressable", "stale match"));
});

for (const field of ["graduatedFromTryName", "basename"]) test("highlights only the matching " + field, async () => {
  const project = {...item, basename: "current", graduatedFromTryName: "2026-12-08-former"};
  const start = field === "basename" ? 0 : 11;
  const props = setup({...base, entries: [{...entry, item: project, matchedField: field, highlightPositions: [start, start + 1]}]});
  props.theme.colors = {accent: "blue", foregroundMuted: "gray"};
  const ui = mount(TryScreen, props); await ui.settle();
  const spans = ui.all("Text"), hits = spans.filter(p => p.style?.fontWeight === "bold");
  assert.deepEqual(hits.map(p => [p.children, p.style.color]), [[field === "basename" ? "cu" : "fo", "blue"]]);
  assert.ok(spans.some(p => p.children === "2026-12-08-" && p.style.color === "gray"));
});

// ---- Mobile client v2 counterexamples ----

type ScrollProps = Parameters<typeof import("@getpaseo/plugin/client/ui").ScrollView>[0];
type InputProps = Parameters<typeof import("@getpaseo/plugin/client/ui").TextInput>[0];
// Compile-time contracts for the UI shims, checked by tsc --noEmit and never executed.
export function uiTypeContracts(): unknown[] {
  return [
    {style: {flexGrow: 0, flexShrink: 1}, keyboardShouldPersistTaps: "handled", contentContainerStyle: [{gap: 6}, false]} satisfies ScrollProps,
    // @ts-expect-error ScrollView style is a view style; text color belongs on Text.
    {style: {color: "red"}} satisfies ScrollProps,
    // @ts-expect-error flex must be numeric.
    {style: {flex: "1"}} satisfies ScrollProps,
    // @ts-expect-error keyboardShouldPersistTaps is a closed union.
    {keyboardShouldPersistTaps: "sometimes"} satisfies ScrollProps,
    {value: "", onChangeText() {}, blurOnSubmit: false, submitBehavior: "submit", returnKeyType: "go",
      onSubmitEditing: (e: {nativeEvent: {text: string}}) => void e.nativeEvent.text} satisfies InputProps,
    // @ts-expect-error submitBehavior is a closed union.
    {value: "", onChangeText() {}, submitBehavior: "enter"} satisfies InputProps,
    // @ts-expect-error onSubmitEditing receives {nativeEvent: {text}}.
    {value: "", onChangeText() {}, onSubmitEditing: (e: {text: number}) => void e} satisfies InputProps,
  ];
}

const searchLabel = "Search or create an experiment";
const named = (basename: string) => ({...base, entries: [{...entry, item: {...item, id: "try:" + basename, basename,
  entryPath: "/fixture/" + basename, realPath: "/fixture/" + basename}}]});
function popoverProps(data: Props = base, layout: Props = {compact: false, platform: "web"}) {
  return {...setup(data), layout, close() {}, openScreen() {}};
}
function keydown(target: EventTarget, flags: Props = {}) {
  const event = Object.assign(new Event("keydown", {cancelable: true}), {key: "Enter"}, flags);
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

test("relative age is Intl-free with exact minute, hour and day boundaries in en, zh-CN and zh_CN", () => {
  const m = 60000, h = 60 * m, d = 24 * h;
  const cases: [number, string, string][] = [
    [-5000, "now", "刚刚"], [0, "now", "刚刚"], [m - 1, "now", "刚刚"], [m, "1 minute ago", "1 分钟前"],
    [2 * m, "2 minutes ago", "2 分钟前"], [h - 1, "59 minutes ago", "59 分钟前"], [h, "1 hour ago", "1 小时前"],
    [2 * h, "2 hours ago", "2 小时前"], [d - 1, "23 hours ago", "23 小时前"], [d, "yesterday", "昨天"],
    [2 * d - 1, "yesterday", "昨天"], [2 * d, "2 days ago", "2 天前"], [NaN, "now", "刚刚"],
  ];
  for (const [age, en, zh] of cases) {
    for (const locale of ["en", "en-US", "fr", "zhx"]) assert.equal(formatRelativeAge(age, locale), en, locale + " " + age);
    for (const locale of ["zh", "zh-CN", "zh_CN", "ZH-Hans"]) assert.equal(formatRelativeAge(age, locale), zh, locale + " " + age);
  }
});

test("catalog rows render when the host has no Intl.RelativeTimeFormat", async () => {
  const original = Object.getOwnPropertyDescriptor(Intl, "RelativeTimeFormat")!;
  Object.defineProperty(Intl, "RelativeTimeFormat", {value: undefined, configurable: true, writable: true});
  try {
    const ui = mount(TryScreen, setup()); await ui.settle();
    const since = formatRelativeAge(Date.now() - item.effectiveActivityMs, "en");
    assert.ok(ui.all("Text").some(p => [p.children].flat().includes(since)), since);
  } finally { Object.defineProperty(Intl, "RelativeTimeFormat", original); }
});

test("catalog replies belong to one request instance: demo -> demox -> demo waits for the new demo reply", async () => {
  const replies = new Map<string, ReturnType<typeof pending<Props>>[]>();
  const ui = mount(TryQuickPopover, popoverProps()); await ui.settle();
  handlers[catalogRPC] = input => {
    const reply = pending<Props>();
    replies.set(input.query, [...(replies.get(input.query) ?? []), reply]);
    return reply.promise;
  };
  ui.find("TextInput").onChangeText("demo"); ui.render();
  replies.get("demo")![0].resolve(named("demo-old")); await ui.settle();
  ui.find("Pressable", "demo-old");
  ui.find("TextInput").onChangeText("demox"); ui.render();
  ui.find("TextInput").onChangeText("demo"); ui.render(); await ui.settle();
  assert.ok(!ui.has("Pressable", "demo-old"), "an earlier identical request is not the current request");
  ui.find("Pressable", "Go").onPress(); await ui.settle();
  replies.get("demox")![0].resolve(named("demox")); await ui.settle();
  assert.deepEqual(sent(exec), []);
  replies.get("demo")![1].resolve(named("demo-new")); await ui.settle();
  assert.deepEqual(sent(exec).map(i => i.targetPath), ["/fixture/demo-new"]);
  ui.render(); await ui.settle();
  assert.equal(sent(exec).length, 1, "a pending submit is consumed once");
});

test("a swapped host RPC binding re-requests and never shows the old binding's reply as current", async () => {
  const ui = mount(TryQuickPopover, popoverProps()); await ui.settle();
  ui.find("Pressable", "demo");
  const late = pending<Props>();
  handlers[catalogRPC] = () => late.promise;
  bindings.delete(catalogRPC); ui.render();
  assert.equal(sent(catalogRPC).length, 2);
  assert.ok(!ui.has("Pressable", "demo"));
  late.resolve(named("fresh")); await ui.settle();
  ui.find("Pressable", "fresh");
});

test("same-commit query and graduation commands show in the first render; a repeated query nonce re-requests", async () => {
  const props = setup(), ui = mount(TryScreen, props); await ui.settle();
  props.params = {q: "lib", queryNonce: "1", graduatePath: "/fixture/2026-12-08-lib", commandNonce: "1"}; ui.render();
  assert.equal(ui.find("TextInput", searchLabel).value, "lib");
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
  assert.deepEqual(sent(catalogRPC).map(r => r.query), ["", "lib"]);
  await ui.settle();
  ui.find("Modal").onOpenChange(false); ui.render();
  ui.find("TextInput", searchLabel).onChangeText("edited"); ui.render(); await ui.settle();
  props.params = {...props.params, queryNonce: "2"}; ui.render(); await ui.settle();
  assert.equal(ui.find("TextInput", searchLabel).value, "lib");
  assert.deepEqual(sent(catalogRPC).map(r => r.query), ["", "lib", "edited", "lib"]);
  assert.deepEqual(ui.all("Modal"), [], "an unchanged graduation token does not reopen the modal");
  props.params = {...props.params, queryNonce: "3"}; ui.render(); await ui.settle();
  assert.deepEqual(sent(catalogRPC).map(r => r.query), ["", "lib", "edited", "lib", "lib"], "identical q with a new nonce refreshes");
});

test("cancelling a host graduation keeps unrelated rename and cleanup overlays", async () => {
  const props = setup(); props.params = {graduatePath: "/fixture/demo", commandNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  ui.find("Modal").onOpenChange(false); ui.render();
  ui.find("Pressable", "✏️ Rename").onPress(); ui.render();
  props.params = {graduatePath: "", commandNonce: "2"}; ui.render(); await ui.settle();
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["✏️ Rename"]);
  ui.find("Modal").onOpenChange(false); ui.render();
  ui.find("Pressable", "🗑️ Clean up").onPress(); ui.render();
  props.params = {commandNonce: "3"}; ui.render(); await ui.settle();
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["Clean up"]);
  props.params = {graduatePath: "/fixture/demo", commandNonce: "4"}; ui.render(); await ui.settle();
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"], "a real graduation command still replaces overlays");
});

test("a replayed transition edit cannot undo A -> B -> A host commands", async () => {
  const props = setup(); props.params = {q: "demo", queryNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  startTransition(() => ui.find("TextInput", searchLabel).onChangeText("demox"));
  props.params = {q: "other", queryNonce: "2"}; ui.render();
  props.params = {q: "demo", queryNonce: "1"}; ui.render();
  assert.equal(ui.find("TextInput", searchLabel).value, "demo");
  replayTransition(); ui.render(); await ui.settle();
  assert.equal(ui.find("TextInput", searchLabel).value, "demo");
  assert.deepEqual(sent(catalogRPC).map(r => r.query), ["demo", "other", "demo"]);
});

test("consecutive host nonces each get their own catalog request despite a pending transition edit", async () => {
  const props = setup(); props.params = {q: "demo", queryNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  startTransition(() => ui.find("TextInput", searchLabel).onChangeText("demox"));
  props.params = {q: "demo", queryNonce: "2"}; ui.render();
  props.params = {q: "demo", queryNonce: "3"}; ui.render();
  assert.deepEqual(sent(catalogRPC).map(r => r.query), ["demo", "demo", "demo"]);
  replayTransition(); ui.render(); await ui.settle();
  assert.equal(ui.find("TextInput", searchLabel).value, "demo");
  assert.deepEqual(sent(catalogRPC).map(r => r.query), ["demo", "demo", "demo"]);
});

test("interactions rendered before a host command cannot overwrite it", async () => {
  const props = setup(); props.params = {q: "demo", queryNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  const staleEdit = ui.find("TextInput", searchLabel).onChangeText, staleTier = ui.find("Pressable", "Projects").onPress;
  props.params = {q: "host", queryNonce: "2"}; ui.render(); await ui.settle();
  staleEdit("stale"); staleTier(); ui.render(); await ui.settle();
  assert.equal(ui.find("TextInput", searchLabel).value, "host");
  assert.equal(ui.find("Pressable", "All").accessibilityState.selected, true);
  ui.find("TextInput", searchLabel).onChangeText("fresh"); ui.render();
  assert.equal(ui.find("TextInput", searchLabel).value, "fresh");
});

test("a keydown dispatched right after a host query commit acts on the new query's results", async () => {
  const other = {...item, id: "try:other", basename: "other", entryPath: "/fixture/other", realPath: "/fixture/other"};
  const props = setup(); props.params = {q: "demo", queryNonce: "1"};
  handlers[catalogRPC] = input => input.query === "other" ? {...base, entries: [{...entry, item: other}]} : base;
  const ui = mount(TryScreen, props); await ui.settle();
  const target = new EventTarget();
  ui.find("TextInput").ref.current = target; ui.render();
  props.params = {q: "other", queryNonce: "2"}; ui.render();
  assert.ok(keydown(target));
  await ui.settle();
  assert.deepEqual(sent(exec), [{action: "open", targetPath: other.realPath, spawnAgent: false}]);
});

for (const [label, partial] of [
  ["root errors", {rootErrors: [{rootPath: "/fixture", message: "EACCES"}]}], ["incomplete observation", {observationComplete: false}],
] as const) test("popover Go never auto-creates over a partial scan: " + label, async () => {
  const ui = mount(TryQuickPopover, popoverProps({...base, entries: [], ...partial})); await ui.settle();
  ui.find("TextInput").onChangeText("fresh idea"); ui.render(); await ui.settle();
  await ui.find("Pressable", "Go").onPress(); await ui.settle();
  assert.deepEqual(sent(exec), []);
  await ui.find("Pressable", "＋ 📂 Create experiment").onPress();
  assert.deepEqual(sent(exec).map(i => [i.action, i.query]), [["create", "fresh idea"]], "explicit create still works");
});

test("popover Go opens the top match, and creates only after a complete empty scan of a non-blank query", async () => {
  const props = popoverProps(), ui = mount(TryQuickPopover, props); await ui.settle();
  await ui.find("Pressable", "Go").onPress(); await ui.settle();
  assert.deepEqual(sent(exec).map(i => [i.action, i.targetPath]), [["open", item.realPath]]);
  const empty = mount(TryQuickPopover, popoverProps({...base, entries: []})); await empty.settle();
  await empty.find("Pressable", "Go").onPress(); await empty.settle();
  assert.deepEqual(sent(exec), [], "blank query never creates");
  empty.find("TextInput").onChangeText("fresh idea"); empty.render(); await empty.settle();
  await empty.find("Pressable", "Go").onPress(); await empty.settle();
  assert.deepEqual(sent(exec).map(i => [i.action, i.query]), [["create", "fresh idea"]]);
});

test("web: Shift+Enter or the Start with Agent toggle spawns an Agent, with one submit source", async () => {
  const ui = mount(TryScreen, setup()); await ui.settle();
  const target = new EventTarget();
  ui.find("TextInput").ref.current = target; ui.render();
  const input = ui.find("TextInput", searchLabel);
  assert.deepEqual([input.onSubmitEditing, input.blurOnSubmit, input.submitBehavior], [undefined, false, "submit"]);
  assert.ok(keydown(target, {shiftKey: true})); await ui.settle();
  key(ui, "Enter"); await ui.settle();
  assert.equal(sent(exec).length, 1, "onKeyPress is inert once the keydown listener is bound");
  const toggles = () => ui.buttons().filter(b => b.accessibilityLabel === "Start with Agent");
  assert.equal(toggles().length, 1); assert.equal(toggles()[0].accessibilityState.selected, false);
  toggles()[0].onPress(); ui.render();
  assert.equal(toggles()[0].accessibilityState.selected, true);
  keydown(target); await ui.settle();
  toggles()[0].onPress(); ui.render();
  keydown(target); await ui.settle();
  assert.deepEqual(sent(exec).map(i => i.spawnAgent), [true, true, false]);
});

test("iOS: the return key submits through onSubmitEditing, waits for a pending search, and ignores Enter key presses", async () => {
  const props = {...setup(), layout: {compact: false, platform: "ios"}};
  const ui = mount(TryScreen, props); await ui.settle();
  key(ui, "Enter"); await ui.settle();
  assert.deepEqual(sent(exec), []);
  const reply = pending<Props>();
  handlers[catalogRPC] = () => reply.promise;
  ui.find("TextInput", searchLabel).onChangeText("demo"); ui.render();
  ui.find("TextInput", searchLabel).onSubmitEditing({nativeEvent: {text: "demo"}}); ui.render(); await ui.settle();
  assert.deepEqual(sent(exec), []);
  reply.resolve(base); await ui.settle();
  assert.deepEqual(sent(exec), [{action: "open", targetPath: item.realPath, spawnAgent: false}]);
  ui.find("Pressable", "✏️ Rename").onPress(); ui.render();
  handlers["try.lifecycle.rename"] = () => ({});
  ui.find("TextInput", "Target project name").onChangeText("renamed"); ui.render();
  await ui.find("TextInput", "Target project name").onSubmitEditing({nativeEvent: {text: "renamed"}}); await ui.settle();
  assert.deepEqual(sent("try.lifecycle.rename"), [{targetPath: item.entryPath, newBasename: "renamed"}]);
  ui.find("Pressable", "🎓 Graduate").onPress(); ui.render();
  handlers["try.lifecycle.graduate"] = () => ({workspaceId: null});
  await ui.find("TextInput", "Target project name").onSubmitEditing({nativeEvent: {text: "demo"}}); await ui.settle();
  assert.deepEqual(sent("try.lifecycle.graduate"), [{sourcePath: item.entryPath, targetName: "demo"}]);
  const pop = mount(TryQuickPopover, popoverProps(base, props.layout)); await pop.settle(); // resets the call log
  pop.find("TextInput").onSubmitEditing({nativeEvent: {text: ""}}); await pop.settle();
  assert.deepEqual(sent(exec).map(i => i.targetPath), [item.realPath]);
});

test("Android: no onSubmitEditing anywhere; Go, Save and Graduate buttons submit, including repeated Go", async () => {
  const layout = {compact: true, platform: "android"}, props = {...setup(), layout};
  const ui = mount(TryScreen, props); await ui.settle();
  const go = () => ui.find("Pressable", "Go");
  let finish!: (value: unknown) => void;
  handlers[exec] = () => new Promise(resolve => { finish = resolve; });
  go().onPress(); go().onPress();
  assert.equal(sent(exec).length, 1, "same-tick double tap is guarded before busy re-renders");
  finish({workspaceId: "w"}); await ui.settle();
  go().onPress(); assert.equal(sent(exec).length, 2);
  finish({workspaceId: "w"}); await ui.settle();
  key(ui, "Enter"); await ui.settle();
  assert.equal(sent(exec).length, 2);
  ui.find("Pressable", "✏️ Rename").onPress(); ui.render();
  for (const input of ui.all("TextInput")) assert.equal(input.onSubmitEditing, undefined);
  handlers["try.lifecycle.rename"] = () => ({});
  await ui.find("Pressable", "Save").onPress(); await ui.settle();
  assert.equal(sent("try.lifecycle.rename").length, 1);
  ui.find("Pressable", "🎓 Graduate").onPress(); ui.render();
  for (const input of ui.all("TextInput")) assert.equal(input.onSubmitEditing, undefined);
  handlers["try.lifecycle.graduate"] = () => ({workspaceId: null});
  await ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop()!.onPress(); await ui.settle();
  assert.equal(sent("try.lifecycle.graduate").length, 1);
  const pop = mount(TryQuickPopover, popoverProps(base, layout)); await pop.settle(); // resets the call log
  assert.equal(pop.find("TextInput").onSubmitEditing, undefined);
  await pop.find("Pressable", "Go").onPress();
  assert.deepEqual(sent(exec).map(i => i.targetPath), [item.realPath]);
});

for (const compact of [true, false]) test("search inputs autofocus only on wide layouts (compact=" + compact + ")", async () => {
  const props = popoverProps(base, {compact, platform: "ios"});
  const screen = mount(TryScreen, props); await screen.settle();
  assert.equal(screen.find("TextInput", searchLabel).autoFocus, !compact);
  const pop = mount(TryQuickPopover, props); await pop.settle();
  assert.equal(pop.find("TextInput", searchLabel).autoFocus, !compact);
});

test("bounded layouts: the screen list flexes and the popover scrolls results under a fixed search header", async () => {
  const screen = mount(TryScreen, setup()); await screen.settle();
  assert.deepEqual(screen.find("ScrollView").style, {flex: 1});
  assert.equal(screen.find("TextInput", searchLabel).style.flex, 1);
  const pop = mount(TryQuickPopover, popoverProps()); await pop.settle();
  const [root, header] = pop.all("View");
  assert.deepEqual(root.style, {flexShrink: 1, maxHeight: 400, padding: 12, gap: 8});
  assert.ok(!("flex" in root.style), "flex: 1 collapses inside the 0.15.x scrollable popover surface");
  const scroll = pop.find("ScrollView");
  assert.deepEqual([scroll.style, scroll.keyboardShouldPersistTaps, scroll.contentContainerStyle], [{flexGrow: 0, flexShrink: 1}, "handled", {gap: 6}]);
  const headerChildren = [header.children].flat().map((child: Element) => child.props.accessibilityLabel ?? child.props.label);
  assert.deepEqual(headerChildren, [searchLabel, "Go"]);
  assert.equal(pop.find("TextInput", searchLabel).style.flex, 1);
});

test("a same-tick shortcut after Enter is blocked before the busy state re-renders", async () => {
  const ui = mount(TryScreen, setup()); await ui.settle();
  let finish!: (value: unknown) => void;
  handlers[exec] = () => new Promise(resolve => { finish = resolve; });
  key(ui, "Enter"); key(ui, "g", {altKey: true}); ui.render();
  assert.deepEqual(ui.all("Modal"), []);
  finish({workspaceId: "w"}); await ui.settle();
  key(ui, "g", {altKey: true}); ui.render();
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
});

test("an earlier graduation submit cannot close a newer graduation command for the same path", async () => {
  const props = setup(); props.params = {graduatePath: "/fixture/demo", commandNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  const request = pending<Props>();
  handlers["try.lifecycle.graduate"] = () => request.promise;
  const running = ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop()!.onPress();
  props.params = {graduatePath: "/fixture/demo", commandNonce: "2"}; ui.render(); await ui.settle();
  request.resolve({workspaceId: null}); await running; await ui.settle();
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
  ui.assertNoLateUpdates();
});

test("a graduation submit still closes its modal across a query-only host command", async () => {
  const props = setup(); props.params = {graduatePath: "/fixture/demo", commandNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  const request = pending<Props>();
  handlers["try.lifecycle.graduate"] = () => request.promise;
  const running = ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop()!.onPress();
  props.params = {...props.params, q: "other", queryNonce: "1"}; ui.render(); await ui.settle();
  request.resolve({workspaceId: null}); await running; await ui.settle();
  assert.deepEqual(ui.all("Modal"), []);
  assert.equal(sent("try.lifecycle.graduate").length, 1);
});

test("callbacks captured before a newer host command dispatch nothing", async () => {
  const props = setup(); props.params = {q: "demo", queryNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  ui.find("Pressable", "✏️ Rename").onPress(); ui.render();
  ui.find("TextInput", "Target project name").onChangeText("renamed"); ui.render();
  const stale = ["＋ 📂 Create experiment", "Go", "Open", "+ Agent", "Save"].map(label => ui.find("Pressable", label).onPress);
  const staleSubmit = ui.find("TextInput", searchLabel).onSubmitEditing;
  props.params = {q: "other", queryNonce: "2"}; ui.render(); await ui.settle();
  handlers["try.lifecycle.rename"] = () => ({});
  for (const press of stale) await press();
  staleSubmit?.({nativeEvent: {text: "demo"}});
  await ui.settle();
  assert.deepEqual(sent(exec), []);
  assert.deepEqual(sent("try.lifecycle.rename"), []);
  await ui.find("Pressable", "Save").onPress(); await ui.settle();
  assert.deepEqual(sent("try.lifecycle.rename"), [{targetPath: item.entryPath, newBasename: "renamed"}]);
  await ui.find("Pressable", "＋ 📂 Create experiment").onPress(); await ui.settle();
  assert.deepEqual(sent(exec).map(i => [i.action, i.query]), [["create", "other"]]);
});

for (const shortcut of ["g", "r", "d"]) test("Alt+" + shortcut.toUpperCase() + " with no eligible row cancels an Enter waiting for results", async () => {
  const ui = mount(TryScreen, setup()); await ui.settle();
  const target = new EventTarget();
  ui.find("TextInput").ref.current = target; ui.render();
  const reply = pending<Props>();
  handlers[catalogRPC] = () => reply.promise;
  ui.find("TextInput", searchLabel).onChangeText("demo"); ui.render();
  assert.ok(keydown(target)); ui.render();
  assert.ok(keydown(target, {key: shortcut, code: "Key" + shortcut.toUpperCase(), altKey: true}));
  ui.render();
  reply.resolve(base); await ui.settle();
  assert.deepEqual(sent(exec), []);
  assert.deepEqual(ui.all("Modal"), []);
  keydown(target); await ui.settle();
  assert.equal(sent(exec).length, 1, "Enter on loaded results still works");
});

// ---- Mobile client v3 counterexamples ----

test("partial route params preserve unrelated modal draft or search query", async () => {
  const props = setup();
  props.params = {graduatePath: "/fixture/2026-12-08-demo", commandNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  ui.find("TextInput", "Target project name").onChangeText("library"); ui.render();
  // /try other omits graduatePath/commandNonce: modal and its draft stay intact.
  props.params = {q: "other", queryNonce: "2"}; ui.render(); await ui.settle();
  assert.equal(ui.find("TextInput", searchLabel).value, "other");
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
  assert.equal(ui.find("TextInput", "Target project name").value, "library");
  handlers["try.lifecycle.graduate"] = () => ({workspaceId: null});
  await ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop()!.onPress(); await ui.settle();
  assert.deepEqual(sent("try.lifecycle.graduate"), [{sourcePath: "/fixture/2026-12-08-demo", targetName: "library"}]);
  assert.deepEqual(ui.all("Modal"), []);
  // graduate-only command omits q/queryNonce: edited search query stays intact.
  ui.find("TextInput", searchLabel).onChangeText("kept-query"); ui.render(); await ui.settle();
  props.params = {graduatePath: "/fixture/demo", commandNonce: "3"}; ui.render(); await ui.settle();
  assert.equal(ui.find("TextInput", searchLabel).value, "kept-query");
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
});

test("retained Web onKeyPress fallback after a newer host cmdSeq dispatches nothing and does not preventDefault", async () => {
  const props = setup(); props.params = {q: "demo", queryNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  const staleKeyPress = ui.find("TextInput", searchLabel).onKeyPress;
  props.params = {q: "other", queryNonce: "2"}; ui.render(); await ui.settle();
  let prevented = 0;
  const preventDefault = () => { prevented++; };
  for (const nativeEvent of [
    {key: "Enter"}, {key: "n", code: "KeyN", altKey: true}, {key: "g", code: "KeyG", altKey: true},
    {key: "r", code: "KeyR", altKey: true}, {key: "d", code: "KeyD", altKey: true}, {key: "Escape"}, {key: "ArrowDown"},
  ]) staleKeyPress({nativeEvent, preventDefault});
  await ui.settle();
  assert.equal(prevented, 0);
  assert.deepEqual(sent(exec), []);
  assert.deepEqual(ui.all("Modal"), []);
  assert.equal(ui.find("TextInput", searchLabel).value, "other");
  // Live fallback callback still prevents default and dispatches.
  ui.find("TextInput", searchLabel).onKeyPress({nativeEvent: {key: "Enter"}, preventDefault});
  await ui.settle();
  assert.equal(prevented, 1);
  assert.equal(sent(exec).length, 1);
});

test("retained Modal.onOpenChange across demo/1 -> other/2 -> demo/1 ABA token reuse cannot close the latest modal", async () => {
  const props = setup(); props.params = {graduatePath: "/fixture/demo", commandNonce: "1"};
  const ui = mount(TryScreen, props); await ui.settle();
  const staleDismiss = ui.find("Modal").onOpenChange;
  props.params = {graduatePath: "/fixture/other", commandNonce: "2"}; ui.render(); await ui.settle();
  props.params = {graduatePath: "/fixture/demo", commandNonce: "1"}; ui.render(); await ui.settle();
  ui.find("TextInput", "Target project name").onChangeText("kept"); ui.render();
  staleDismiss(false); ui.render(); await ui.settle();
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
  assert.equal(ui.find("TextInput", "Target project name").value, "kept");
  ui.find("Modal").onOpenChange(false); ui.render();
  assert.deepEqual(ui.all("Modal"), []);
});

test("deferred openGraduate replayed after sync host demo/1 and /try other preserves draft and respects dismissal", async () => {
  // Case A: modal draft survives replayTransition and submits cleanly.
  const propsA = setup(), uiA = mount(TryScreen, propsA); await uiA.settle();
  startTransition(() => uiA.find("Pressable", "🎓 Graduate").onPress());
  propsA.params = {graduatePath: "/fixture/2026-12-08-demo", commandNonce: "1"}; uiA.render();
  uiA.find("TextInput", "Target project name").onChangeText("library"); uiA.render();
  propsA.params = {q: "other", queryNonce: "2"}; uiA.render();
  replayTransition(); uiA.render(); await uiA.settle();
  assert.equal(uiA.find("TextInput", searchLabel).value, "other");
  assert.deepEqual(uiA.all("Modal").map(m => m.title), ["🎓 Graduate"]);
  assert.equal(uiA.find("TextInput", "Target project name").value, "library");
  handlers["try.lifecycle.graduate"] = () => ({workspaceId: null});
  await uiA.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop()!.onPress(); await uiA.settle();
  assert.deepEqual(sent("try.lifecycle.graduate"), [{sourcePath: "/fixture/2026-12-08-demo", targetName: "library"}]);
  assert.deepEqual(uiA.all("Modal"), []);

  // Case B: dismissed host modal stays closed after replayTransition.
  const propsB = setup(), uiB = mount(TryScreen, propsB); await uiB.settle();
  startTransition(() => uiB.find("Pressable", "🎓 Graduate").onPress());
  propsB.params = {graduatePath: "/fixture/2026-12-08-demo", commandNonce: "1"}; uiB.render();
  uiB.find("Modal").onOpenChange(false); uiB.render();
  propsB.params = {q: "other", queryNonce: "2"}; uiB.render();
  replayTransition(); uiB.render(); await uiB.settle();
  assert.equal(uiB.find("TextInput", searchLabel).value, "other");
  assert.deepEqual(uiB.all("Modal"), []);
});

test("retained modal submit and edit callbacks are blocked across reopen and same-batch dismiss", async () => {
  const other = {...item, id: "try:other", entryPath: "/fixture/other", realPath: "/fixture/other", basename: "other", displayName: "other"};
  const props = {...setup({...base, entries: [entry, {...entry, item: other}]}), layout: {compact: false, platform: "ios"}};
  const ui = mount(TryScreen, props); await ui.settle();
  handlers["try.lifecycle.rename"] = () => ({});
  handlers["try.lifecycle.graduate"] = () => ({workspaceId: null});
  handlers[cleanup] = () => ({processed: [{path: item.entryPath}], blocked: []});

  // (a) Rename A -> dismiss -> Rename B
  ui.buttons().filter(b => b.accessibilityLabel === "✏️ Rename")[0].onPress(); ui.render();
  ui.find("TextInput", "Target project name").onChangeText("renameA"); ui.render();
  const staleSaveA = ui.find("Pressable", "Save").onPress;
  const staleSubmitA = ui.find("TextInput", "Target project name").onSubmitEditing;
  const staleEditA = ui.find("TextInput", "Target project name").onChangeText;
  ui.find("Modal").onOpenChange(false); ui.render();
  ui.buttons().filter(b => b.accessibilityLabel === "✏️ Rename")[1].onPress(); ui.render();
  staleEditA("hijack"); await staleSaveA(); await staleSubmitA({nativeEvent: {text: "renameA"}});
  ui.render(); await ui.settle();
  assert.deepEqual(sent("try.lifecycle.rename"), []);
  assert.equal(ui.find("TextInput", "Target project name").value, "other");
  ui.find("Modal").onOpenChange(false); ui.render();

  // (b) Same-item Rename A -> dismiss -> reopen Rename A
  ui.buttons().filter(b => b.accessibilityLabel === "✏️ Rename")[0].onPress(); ui.render();
  ui.find("TextInput", "Target project name").onChangeText("renameA1"); ui.render();
  const staleSaveA1 = ui.find("Pressable", "Save").onPress;
  const staleSubmitA1 = ui.find("TextInput", "Target project name").onSubmitEditing;
  const staleEditA1 = ui.find("TextInput", "Target project name").onChangeText;
  ui.find("Modal").onOpenChange(false); ui.render();
  ui.buttons().filter(b => b.accessibilityLabel === "✏️ Rename")[0].onPress(); ui.render();
  staleEditA1("hijack"); await staleSaveA1(); await staleSubmitA1({nativeEvent: {text: "renameA1"}});
  ui.render(); await ui.settle();
  assert.deepEqual(sent("try.lifecycle.rename"), []);
  assert.equal(ui.find("TextInput", "Target project name").value, "demo");
  ui.find("Modal").onOpenChange(false); ui.render();

  // (c) Same-batch pre-commit onOpenChange(false) followed immediately by submit/edit before render()
  ui.buttons().filter(b => b.accessibilityLabel === "✏️ Rename")[0].onPress(); ui.render();
  ui.find("TextInput", "Target project name").onChangeText("batch-rename"); ui.render();
  const renameModal = ui.find("Modal"), renameInput = ui.find("TextInput", "Target project name"), renameSave = ui.find("Pressable", "Save");
  renameModal.onOpenChange(false);
  renameInput.onChangeText("after-close");
  await renameInput.onSubmitEditing({nativeEvent: {text: "batch-rename"}});
  await renameSave.onPress();
  assert.deepEqual(sent("try.lifecycle.rename"), []);
  ui.render(); assert.deepEqual(ui.all("Modal"), []);

  // Reverse same-batch: in-flight Rename submit blocks same-batch onOpenChange(false)
  ui.buttons().filter(b => b.accessibilityLabel === "✏️ Rename")[0].onPress(); ui.render();
  const inflightRename = pending<Props>();
  handlers["try.lifecycle.rename"] = () => inflightRename.promise;
  const runningRename = ui.find("Pressable", "Save").onPress();
  ui.find("Modal").onOpenChange(false);
  ui.render();
  assert.deepEqual(ui.all("Modal").map(m => m.title), ["✏️ Rename"]);
  inflightRename.resolve({}); await runningRename; await ui.settle();
  assert.deepEqual(ui.all("Modal"), []);
  assert.equal(sent("try.lifecycle.rename").length, 1);

  // Same-batch pre-commit onOpenChange(false) on GraduateModal & CleanupModal
  ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate")[0].onPress(); ui.render();
  const gradModal = ui.find("Modal"), gradInput = ui.find("TextInput", "Target project name");
  const gradBtn = ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop()!;
  gradModal.onOpenChange(false);
  await gradInput.onSubmitEditing({nativeEvent: {text: "demo"}});
  await gradBtn.onPress();
  assert.deepEqual(sent("try.lifecycle.graduate"), []);
  ui.render(); assert.deepEqual(ui.all("Modal"), []);

  ui.buttons().filter(b => b.accessibilityLabel === "🗑️ Clean up")[0].onPress(); ui.render();
  const cleanModal = ui.find("Modal"), applyBtn = ui.find("Pressable", "Apply");
  cleanModal.onOpenChange(false);
  await applyBtn.onPress();
  assert.deepEqual(sent(cleanup), []);
  ui.render(); assert.deepEqual(ui.all("Modal"), []);
});

test("retained modal submit callbacks are blocked across post-RPC pre-commit windows", async () => {
  const other = {...item, id: "try:other", entryPath: "/fixture/other", realPath: "/fixture/other", basename: "other", displayName: "other"};
  const props = {...setup({...base, entries: [entry, {...entry, item: other}]}), layout: {compact: false, platform: "ios"}};
  const ui = mount(TryScreen, props); await ui.settle();
  handlers["try.lifecycle.rename"] = () => ({});
  handlers["try.lifecycle.graduate"] = () => ({workspaceId: null});
  handlers[cleanup] = () => ({processed: [{path: item.entryPath}], blocked: []});

  // (d) Post-RPC pre-commit retained Graduate / Apply / Save before render() unmounts the modal
  ui.buttons().filter(b => b.accessibilityLabel === "✏️ Rename")[0].onPress(); ui.render();
  ui.find("TextInput", "Target project name").onChangeText("post-rpc-rename"); ui.render();
  const saveBeforeUnmount = ui.find("Pressable", "Save").onPress;
  const submitRenameBeforeUnmount = ui.find("TextInput", "Target project name").onSubmitEditing;
  await saveBeforeUnmount();
  await saveBeforeUnmount();
  await submitRenameBeforeUnmount({nativeEvent: {text: "post-rpc-rename"}});
  assert.equal(sent("try.lifecycle.rename").length, 1);
  ui.render(); await ui.settle(); assert.deepEqual(ui.all("Modal"), []);

  ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate")[0].onPress(); ui.render();
  const gradBeforeUnmount = ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop()!.onPress;
  const submitGradBeforeUnmount = ui.find("TextInput", "Target project name").onSubmitEditing;
  await gradBeforeUnmount();
  await gradBeforeUnmount();
  await submitGradBeforeUnmount({nativeEvent: {text: "demo"}});
  assert.equal(sent("try.lifecycle.graduate").length, 1);
  ui.render(); await ui.settle(); assert.deepEqual(ui.all("Modal"), []);

  ui.buttons().filter(b => b.accessibilityLabel === "🗑️ Clean up")[0].onPress(); ui.render();
  const applyBeforeUnmount = ui.find("Pressable", "Apply").onPress;
  await applyBeforeUnmount();
  await applyBeforeUnmount();
  assert.equal(sent(cleanup).length, 1);
  ui.render(); await ui.settle(); assert.deepEqual(ui.all("Modal"), []);

  // Live Save on a newly opened Rename modal still works cleanly.
  ui.buttons().filter(b => b.accessibilityLabel === "✏️ Rename")[0].onPress(); ui.render();
  ui.find("TextInput", "Target project name").onChangeText("final-live"); ui.render();
  await ui.find("Pressable", "Save").onPress(); await ui.settle();
  assert.deepEqual(sent("try.lifecycle.rename").at(-1), {targetPath: item.entryPath, newBasename: "final-live"});
  assert.deepEqual(ui.all("Modal"), []);
});

test("frozen Date.now consecutive /try, graduate, and popover jumpNonce emit distinct nonces and re-trigger host commands", async () => {
  const realNow = Date.now;
  Date.now = () => 1700000000000;
  try {
    const slots: Props[] = [], screens: Props[] = [];
    const context = new Proxy({}, {get: () => (slot: Props) => { slots.push(slot); return () => {}; }});
    const stop = contribute(context as Parameters<typeof contribute>[0]);
    const ctx = {args: "demo", workspace: {directory: "/fixture/demo"}, openScreen: (s: Props) => screens.push(s)};
    const slashTry = slots.at(-1)!, cmdGraduate = slots[4];
    slashTry.onSubmit(ctx);
    slashTry.onSubmit(ctx);
    cmdGraduate.onSelect(ctx);
    cmdGraduate.onSelect(ctx);
    assert.notEqual(screens[0].params.queryNonce, screens[1].params.queryNonce);
    assert.notEqual(screens[2].params.commandNonce, screens[3].params.commandNonce);
    assert.match(screens[0].params.queryNonce, /^1700000000000:/);
    assert.match(screens[2].params.commandNonce, /^1700000000000:/);

    // Feed consecutive /try and graduate params into TryScreen and prove both re-trigger.
    const opened: Props[] = [];
    const props = {...setup(), navigation: {openWorkspace: (v: Props) => opened.push(v)}};
    const ui = mount(TryScreen, props); await ui.settle();
    props.params = screens[0].params; ui.render(); await ui.settle();
    props.params = screens[1].params; ui.render(); await ui.settle();
    assert.deepEqual(sent(catalogRPC).map(r => r.query), ["", "demo", "demo"]);
    props.params = screens[2].params; ui.render(); await ui.settle();
    assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
    ui.find("Modal").onOpenChange(false); ui.render();
    assert.deepEqual(ui.all("Modal"), []);
    props.params = screens[3].params; ui.render(); await ui.settle();
    assert.deepEqual(ui.all("Modal").map(m => m.title), ["🎓 Graduate"]);
    ui.find("Modal").onOpenChange(false); ui.render();

    // Quick Popover consecutive jumpNonce values under frozen Date.now are distinct and re-trigger navigation.
    const jumpScreens: Props[] = [];
    const popProps = {...setup(), close() {}, openScreen: (s: Props) => jumpScreens.push(s)};
    const pop = mount(TryQuickPopover, popProps); await pop.settle();
    await pop.find("Pressable", "demo").onPress(); await pop.settle();
    await pop.find("Pressable", "demo").onPress(); await pop.settle();
    assert.equal(jumpScreens.length, 2);
    assert.notEqual(jumpScreens[0].params.jumpNonce, jumpScreens[1].params.jumpNonce);
    assert.match(jumpScreens[0].params.jumpNonce, /^1700000000000:/);
    props.params = jumpScreens[0].params; ui.render(); await ui.settle();
    props.params = jumpScreens[1].params; ui.render(); await ui.settle();
    assert.equal(opened.length, 2);
    await stop();
  } finally {
    Date.now = realNow;
  }
});

test("useSubmission marks unmounted synchronously in layout cleanup before surviving useLayoutEffect callbacks run", async () => {
  const screenProps = setup();
  screenProps.params = {graduatePath: "/fixture/demo", commandNonce: "1"};
  let onLayoutCommit: (() => void) | null = null;
  function Parent(props: Props) {
    hooks.useLayoutEffect(() => { onLayoutCommit?.(); });
    return jsx(TryScreen, props);
  }
  const ui = mount(Parent, screenProps); await ui.settle();
  const staleGraduate = ui.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop()!.onPress;
  handlers["try.lifecycle.graduate"] = () => ({workspaceId: null});
  let layoutRan = 0;
  onLayoutCommit = () => {
    layoutRan++;
    void staleGraduate();
  };
  // Cancelling the host graduation unmounts GraduateModal in this commit; its layout cleanup must clear
  // mountedRef before Parent's useLayoutEffect invokes the retained submit callback.
  screenProps.params = {graduatePath: "", commandNonce: "2"};
  ui.render();
  onLayoutCommit = null;
  await ui.settle();
  assert.equal(layoutRan, 1);
  assert.deepEqual(sent("try.lifecycle.graduate"), []);
  assert.deepEqual(ui.all("Modal"), []);
  ui.assertNoLateUpdates();
});

test("web TryQuickPopover submits on Enter and Shift+Enter via capture keydown or fallback, while native ignores Enter onKeyPress", async () => {
  const pop = mount(TryQuickPopover, popoverProps()); await pop.settle();
  const initialInput = pop.find("TextInput", searchLabel);
  assert.deepEqual([initialInput.blurOnSubmit, initialInput.submitBehavior, initialInput.onSubmitEditing], [false, "submit", undefined]);

  // Fallback onKeyPress works when no DOM EventTarget is attached.
  let fallbackPrevented = 0;
  initialInput.onKeyPress({nativeEvent: {key: "Enter"}, preventDefault() { fallbackPrevented++; }});
  await pop.settle();
  assert.equal(fallbackPrevented, 1);
  assert.deepEqual(sent(exec), [{action: "open", targetPath: item.realPath}]);

  // Bind DOM capture keydown listener.
  const target = new EventTarget();
  pop.find("TextInput", searchLabel).ref.current = target; pop.render();

  // Composition and repeat are suppressed.
  assert.equal(keydown(target, {isComposing: true}), false);
  assert.equal(keydown(target, {repeat: true}), false);
  assert.equal(sent(exec).length, 1);

  // onKeyPress is inert once the DOM keydown listener is bound.
  let inertPrevented = 0;
  pop.find("TextInput", searchLabel).onKeyPress({nativeEvent: {key: "Enter"}, preventDefault() { inertPrevented++; }});
  await pop.settle();
  assert.equal(inertPrevented, 0);
  assert.equal(sent(exec).length, 1);

  // Capture keydown Enter opens top match; Shift+Enter sets spawnAgent: true.
  assert.equal(keydown(target), true); await pop.settle();
  assert.deepEqual(sent(exec).at(-1), {action: "open", targetPath: item.realPath});
  assert.equal(keydown(target, {shiftKey: true}), true); await pop.settle();
  assert.deepEqual(sent(exec).at(-1), {action: "open", targetPath: item.realPath, spawnAgent: true});

  // Pending search waits for its reply and preserves Shift+Enter spawnAgent: true.
  const reply = pending<Props>();
  handlers[catalogRPC] = () => reply.promise;
  pop.find("TextInput", searchLabel).onChangeText("fresh idea"); pop.render();
  assert.equal(keydown(target, {shiftKey: true}), true); pop.render();
  assert.equal(sent(exec).length, 3);
  reply.resolve({...base, entries: []}); await pop.settle();
  assert.deepEqual(sent(exec).at(-1), {action: "create", query: "fresh idea", spawnAgent: true});

  // Complete empty scan with Enter creates without spawnAgent.
  assert.equal(keydown(target), true); await pop.settle();
  assert.deepEqual(sent(exec).at(-1), {action: "create", query: "fresh idea"});

  // Native iOS and Android ignore Enter in onKeyPress.
  for (const platform of ["ios", "android"] as const) {
    const nativePop = mount(TryQuickPopover, popoverProps(base, {compact: true, platform})); await nativePop.settle();
    let nativePrevented = 0;
    nativePop.find("TextInput", searchLabel).onKeyPress({nativeEvent: {key: "Enter"}, preventDefault() { nativePrevented++; }});
    await nativePop.settle();
    assert.equal(nativePrevented, 0, platform + " must not preventDefault Enter onKeyPress");
    assert.deepEqual(sent(exec), [], platform + " must not submit on Enter onKeyPress");
  }
});

// ---- Mobile client v4 (v9 closure guards) ----

test("TryQuickPopover retained onKeyPress fallback, Go, and Create are inert after query edit or same-query RPC binding swap", async () => {
  // (a) Complete empty scan for "old" -> edit to "new" whose scan is incomplete.
  const completeEmpty = {...base, entries: [], observationComplete: true, rootErrors: []};
  const incompleteEmpty = {...base, entries: [], observationComplete: false, rootErrors: []};
  const popA = mount(TryQuickPopover, popoverProps(completeEmpty)); await popA.settle();
  popA.find("TextInput", searchLabel).onChangeText("old"); popA.render(); await popA.settle();
  const staleKeyPressA = popA.find("TextInput", searchLabel).onKeyPress;
  const staleGoA = popA.find("Pressable", "Go").onPress;
  const staleCreateA = popA.find("Pressable", "＋ 📂 Create experiment").onPress;

  handlers[catalogRPC] = () => incompleteEmpty;
  popA.find("TextInput", searchLabel).onChangeText("new"); popA.render(); await popA.settle();
  let preventedA = 0;
  staleKeyPressA({nativeEvent: {key: "Enter", shiftKey: true}, preventDefault() { preventedA++; }});
  await staleGoA();
  await staleCreateA();
  await popA.settle();
  assert.equal(preventedA, 0);
  assert.deepEqual(sent(exec), []);
  // Live Create still works for "new".
  await popA.find("Pressable", "＋ 📂 Create experiment").onPress(); await popA.settle();
  assert.deepEqual(sent(exec), [{action: "create", query: "new"}]);

  // (b) Fresh popover with unchanged query "same" -> RPC binding swap commits an incomplete scan (requestId changed, epoch unchanged).
  const popB = mount(TryQuickPopover, popoverProps(completeEmpty)); await popB.settle();
  popB.find("TextInput", searchLabel).onChangeText("same"); popB.render(); await popB.settle();
  const staleKeyPressB = popB.find("TextInput", searchLabel).onKeyPress;
  const staleGoB = popB.find("Pressable", "Go").onPress;
  const staleCreateB = popB.find("Pressable", "＋ 📂 Create experiment").onPress;

  handlers[catalogRPC] = () => incompleteEmpty;
  bindings.delete(catalogRPC);
  popB.render(); await popB.settle();
  let preventedB = 0;
  staleKeyPressB({nativeEvent: {key: "Enter", shiftKey: true}, preventDefault() { preventedB++; }});
  await staleGoB();
  await staleCreateB();
  await popB.settle();
  assert.equal(preventedB, 0);
  assert.deepEqual(sent(exec), []);
  // Live Create still works for "same".
  await popB.find("Pressable", "＋ 📂 Create experiment").onPress(); await popB.settle();
  assert.deepEqual(sent(exec), [{action: "create", query: "same"}]);

  // (c) iOS retained onSubmitEditing is inert after RPC binding swap.
  const popIos = mount(TryQuickPopover, popoverProps(completeEmpty, {compact: true, platform: "ios"})); await popIos.settle();
  popIos.find("TextInput", searchLabel).onChangeText("same"); popIos.render(); await popIos.settle();
  const staleIosSubmit = popIos.find("TextInput", searchLabel).onSubmitEditing;
  handlers[catalogRPC] = () => incompleteEmpty;
  bindings.delete(catalogRPC);
  popIos.render(); await popIos.settle();
  staleIosSubmit({nativeEvent: {text: "same"}});
  await popIos.settle();
  assert.deepEqual(sent(exec), []);
});

test("TryScreen retained onKeyPress fallback, Go, Create, and Open are inert after local query edit, RPC-binding swap, or catalog refresh", async () => {
  const incompleteEmpty = {...base, entries: [], observationComplete: false, rootErrors: []};

  // (a) Local query edit ("old" -> "new"): cmdSeq unchanged, epoch and requestId change.
  const uiA = mount(TryScreen, setup(base)); await uiA.settle();
  uiA.find("TextInput", searchLabel).onChangeText("old"); uiA.render(); await uiA.settle();
  const staleKeyPressA = uiA.find("TextInput", searchLabel).onKeyPress;
  const staleGoA = uiA.find("Pressable", "Go").onPress;
  const staleCreateA = uiA.find("Pressable", "＋ 📂 Create experiment").onPress;
  const staleOpenA = uiA.find("Pressable", "Open").onPress;

  handlers[catalogRPC] = () => incompleteEmpty;
  uiA.find("TextInput", searchLabel).onChangeText("new"); uiA.render(); await uiA.settle();
  let preventedA = 0;
  const preventA = () => { preventedA++; };
  for (const nativeEvent of [{key: "Enter"}, {key: "Enter", shiftKey: true}, {key: "n", code: "KeyN", altKey: true}]) {
    staleKeyPressA({nativeEvent, preventDefault: preventA});
  }
  await staleGoA();
  await staleCreateA();
  await staleOpenA();
  await uiA.settle();
  assert.equal(preventedA, 0);
  assert.deepEqual(sent(exec), []);
  // Live Create still works.
  await uiA.find("Pressable", "＋ 📂 Create experiment").onPress(); await uiA.settle();
  assert.deepEqual(sent(exec), [{action: "create", query: "new", spawnAgent: false}]);

  // (b) Catalog RPC-binding swap: cmdSeq and epoch unchanged, requestId changes.
  const uiB = mount(TryScreen, setup(base)); await uiB.settle();
  const staleKeyPressB = uiB.find("TextInput", searchLabel).onKeyPress;
  const staleGoB = uiB.find("Pressable", "Go").onPress;
  const staleCreateB = uiB.find("Pressable", "＋ 📂 Create experiment").onPress;
  const staleOpenB = uiB.find("Pressable", "Open").onPress;

  handlers[catalogRPC] = () => incompleteEmpty;
  bindings.delete(catalogRPC);
  uiB.render(); await uiB.settle();
  let preventedB = 0;
  const preventB = () => { preventedB++; };
  for (const nativeEvent of [{key: "Enter"}, {key: "Enter", shiftKey: true}, {key: "n", code: "KeyN", altKey: true}]) {
    staleKeyPressB({nativeEvent, preventDefault: preventB});
  }
  await staleGoB();
  await staleCreateB();
  await staleOpenB();
  await uiB.settle();
  assert.equal(preventedB, 0);
  assert.deepEqual(sent(exec), []);

  // (c) Catalog refresh() via sweep button: cmdSeq and epoch unchanged, revision/requestId changes.
  const uiC = mount(TryScreen, setup(base)); await uiC.settle();
  const staleKeyPressC = uiC.find("TextInput", searchLabel).onKeyPress;
  const staleGoC = uiC.find("Pressable", "Go").onPress;
  const staleCreateC = uiC.find("Pressable", "＋ 📂 Create experiment").onPress;

  await uiC.find("Pressable", "🧹 Stow idle experiments · 2").onPress(); await uiC.settle();
  let preventedC = 0;
  const preventC = () => { preventedC++; };
  for (const nativeEvent of [{key: "Enter"}, {key: "Enter", shiftKey: true}, {key: "n", code: "KeyN", altKey: true}]) {
    staleKeyPressC({nativeEvent, preventDefault: preventC});
  }
  await staleGoC();
  await staleCreateC();
  await uiC.settle();
  assert.equal(preventedC, 0);
  assert.deepEqual(sent(exec), []);
  // Live Go still works after refresh.
  await uiC.find("Pressable", "Go").onPress(); await uiC.settle();
  assert.deepEqual(sent(exec), [{action: "open", targetPath: item.realPath, spawnAgent: false}]);

  // (d) iOS retained onSubmitEditing is inert after local query edit and RPC-binding swap.
  const uiIos = mount(TryScreen, {...setup(base), layout: {compact: true, platform: "ios"}}); await uiIos.settle();
  const staleIosSubmit1 = uiIos.find("TextInput", searchLabel).onSubmitEditing;
  handlers[catalogRPC] = () => incompleteEmpty;
  uiIos.find("TextInput", searchLabel).onChangeText("new"); uiIos.render(); await uiIos.settle();
  staleIosSubmit1({nativeEvent: {text: ""}});
  await uiIos.settle();
  assert.deepEqual(sent(exec), []);
  handlers[catalogRPC] = () => base;
  bindings.delete(catalogRPC); uiIos.render(); await uiIos.settle();
  const staleIosSubmit2 = uiIos.find("TextInput", searchLabel).onSubmitEditing;
  handlers[catalogRPC] = () => incompleteEmpty;
  bindings.delete(catalogRPC); uiIos.render(); await uiIos.settle();
  staleIosSubmit2({nativeEvent: {text: "new"}});
  await uiIos.settle();
  assert.deepEqual(sent(exec), []);
});

test("suspended transition explicit Create or Alt+N tombstones pending submit on both TryQuickPopover and TryScreen even when its RPC rejects", async () => {
  // (a) TryQuickPopover: retain Create while loading (pending: null), commit pending Shift+Enter,
  // then invoke retained Create inside startTransition whose RPC rejects before transition replay.
  const popProps = popoverProps(base);
  const pop = mount(TryQuickPopover, popProps); await pop.settle();
  const popFreshReply = pending<Props>();
  handlers[catalogRPC] = () => popFreshReply.promise;
  pop.find("TextInput", searchLabel).onChangeText("fresh"); pop.render();
  const retainedPopCreate = pop.find("Pressable", "＋ 📂 Create experiment").onPress;

  // Commit pending submit via Shift+Enter fallback (epoch, requestId, status: "loading" unchanged).
  let popShiftPrevented = 0;
  pop.find("TextInput", searchLabel).onKeyPress({nativeEvent: {key: "Enter", shiftKey: true}, preventDefault() { popShiftPrevented++; }});
  pop.render();
  assert.equal(popShiftPrevented, 1);

  handlers[exec] = () => Promise.reject(new Error("offline"));
  let popCreateRun: Promise<void> | undefined;
  startTransition(() => { popCreateRun = retainedPopCreate(); });
  await popCreateRun;
  assert.deepEqual(sent(exec), [{action: "create", query: "fresh"}]);

  // Resolve the loading catalog request while the transition remains un-replayed.
  popFreshReply.resolve({...base, entries: []});
  await pop.settle();
  assert.deepEqual(sent(exec), [{action: "create", query: "fresh"}], "tombstoned popover pending submit must never fire a second RPC");
  replayTransition(); pop.render(); await pop.settle();

  // (b) TryScreen with retained Create + Go pending submit.
  const screenReply1 = pending<Props>();
  const screenProps1 = setup(base);
  screenProps1.params = {q: "screen-fresh", queryNonce: "1"};
  handlers[catalogRPC] = () => screenReply1.promise;
  const ui1 = mount(TryScreen, screenProps1);
  const retainedScreenCreate = ui1.find("Pressable", "＋ 📂 Create experiment").onPress;

  // Commit pending submit via Go (epoch, requestId, status: "loading" unchanged).
  ui1.find("Pressable", "Go").onPress();
  ui1.render();

  handlers[exec] = () => Promise.reject(new Error("offline"));
  let screenCreateRun: Promise<void> | undefined;
  startTransition(() => { screenCreateRun = retainedScreenCreate(); });
  await screenCreateRun;
  assert.deepEqual(sent(exec), [{action: "create", query: "screen-fresh", spawnAgent: false}]);

  screenReply1.resolve(base);
  await ui1.settle();
  assert.deepEqual(sent(exec), [{action: "create", query: "screen-fresh", spawnAgent: false}], "tombstoned TryScreen Go pending submit must never fire a second RPC");
  replayTransition(); ui1.render(); await ui1.settle();

  // (c) TryScreen with retained Alt+N fallback + Shift+Enter pending submit.
  const screenReply2 = pending<Props>();
  const screenProps2 = setup(base);
  screenProps2.params = {q: "screen-alt", queryNonce: "1"};
  handlers[catalogRPC] = () => screenReply2.promise;
  const ui2 = mount(TryScreen, screenProps2);
  const retainedScreenKeyPress = ui2.find("TextInput", searchLabel).onKeyPress;

  // Commit pending submit via Shift+Enter fallback (epoch, requestId, status: "loading" unchanged).
  let screenShiftPrevented = 0;
  ui2.find("TextInput", searchLabel).onKeyPress({nativeEvent: {key: "Enter", shiftKey: true}, preventDefault() { screenShiftPrevented++; }});
  ui2.render();
  assert.equal(screenShiftPrevented, 1);

  handlers[exec] = () => Promise.reject(new Error("offline"));
  let altPrevented = 0;
  startTransition(() => {
    retainedScreenKeyPress({nativeEvent: {key: "n", code: "KeyN", altKey: true}, preventDefault() { altPrevented++; }});
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(altPrevented, 1);
  assert.deepEqual(sent(exec), [{action: "create", query: "screen-alt", spawnAgent: false}]);

  screenReply2.resolve(base);
  await ui2.settle();
  assert.deepEqual(sent(exec), [{action: "create", query: "screen-alt", spawnAgent: false}], "tombstoned TryScreen Shift+Enter pending submit must never fire a second RPC");
  replayTransition(); ui2.render(); await ui2.settle();
});

test("unmounted GraduateModal and CleanupModal onOpenChange and local callbacks cannot dismiss or mutate across settings ready -> loading -> ready", async () => {
  const cases = [
    {
      name: "GraduateModal",
      title: "🎓 Graduate",
      open(ui: ReturnType<typeof mount>) { ui.find("Pressable", "🎓 Graduate").onPress(); ui.render(); },
      captureLocal(ui: ReturnType<typeof mount>) {
        const edit = ui.find("TextInput", "Target project name").onChangeText;
        return () => edit("stale-draft");
      },
    },
    {
      name: "CleanupModal",
      title: "Clean up",
      open(ui: ReturnType<typeof mount>) { ui.find("Pressable", "🗑️ Clean up").onPress(); ui.render(); },
      captureLocal(ui: ReturnType<typeof mount>) {
        const hardDelete = ui.find("Pressable", "Permanently delete files").onPress;
        hardDelete(); ui.render();
        const confirmToggle = ui.find("Pressable", "☐ I confirm permanent deletion").onPress;
        const stowMode = ui.find("Pressable", "Stow and keep files").onPress;
        return () => { stowMode(); confirmToggle(); };
      },
    },
  ] as const;

  try {
    for (const modalCase of cases) {
      // Case 1: settings "ready" -> "loading" with surviving parent useLayoutEffect invoking retained onOpenChange(false) during unmount commit.
      state.status = "ready";
      let onLayoutCommit: (() => void) | null = null;
      function Parent(props: Props) {
        hooks.useLayoutEffect(() => { onLayoutCommit?.(); });
        return jsx(TryScreen, props);
      }
      const ui1 = mount(Parent, setup()); await ui1.settle();
      modalCase.open(ui1);
      assert.deepEqual(ui1.all("Modal").map(m => m.title), [modalCase.title]);
      const staleDismiss1 = ui1.find("Modal").onOpenChange;
      const invokeStaleLocal1 = modalCase.captureLocal(ui1);

      let layoutRan = 0;
      onLayoutCommit = () => {
        layoutRan++;
        staleDismiss1(false);
        invokeStaleLocal1();
      };
      state.status = "loading";
      ui1.render();
      onLayoutCommit = null;
      await ui1.settle();
      assert.equal(layoutRan, 1, modalCase.name + ": parent layout effect ran during ready -> loading unmount");
      assert.deepEqual(ui1.all("Modal"), []);
      assert.ok(ui1.has("Pressable", "Cancel"), modalCase.name + ": settings-loading fallback row must remain visible");
      ui1.assertNoLateUpdates();

      // Restoring settings.status to "ready" remounts the modal cleanly.
      state.status = "ready";
      ui1.render(); await ui1.settle();
      assert.deepEqual(ui1.all("Modal").map(m => m.title), [modalCase.title]);

      // Case 2: settings "ready" -> "loading" -> "ready" remount with same gradId/overlayId; first instance's retained onOpenChange(false) is inert.
      state.status = "ready";
      const ui2 = mount(TryScreen, setup()); await ui2.settle();
      modalCase.open(ui2);
      const firstDismiss = ui2.find("Modal").onOpenChange;
      const firstLocal = modalCase.captureLocal(ui2);

      state.status = "loading"; ui2.render();
      assert.ok(ui2.has("Pressable", "Cancel"));
      state.status = "ready"; ui2.render(); await ui2.settle();
      assert.deepEqual(ui2.all("Modal").map(m => m.title), [modalCase.title]);

      firstDismiss(false);
      firstLocal();
      ui2.render(); await ui2.settle();
      assert.deepEqual(ui2.all("Modal").map(m => m.title), [modalCase.title], modalCase.name + ": first instance dismiss must not close remounted modal");
      ui2.assertNoLateUpdates();

      // Only the live remounted modal's onOpenChange(false) closes it.
      ui2.find("Modal").onOpenChange(false); ui2.render(); await ui2.settle();
      assert.deepEqual(ui2.all("Modal"), []);
    }
  } finally {
    state.status = "ready";
  }
});

// ---- RPC Wire Error Bijection & Direct-Read Regressions (rpc-error-wire-v2) ----

function daemonRpcError(serverMessage: string, options: {code?: string; requestType?: string} = {}) {
  const code = options.code ?? "handler_error";
  const requestType = options.requestType ?? "plugin.rpc.invoke.request";
  const err = new Error(`Request failed: ${serverMessage} requestType=${requestType} code=${code}`);
  return Object.assign(err, {code, requestType});
}

function makeTranslator(locale: "en" | "zh-CN") {
  const resources = messages.resources as Record<string, Record<string, string>>;
  const table = resources[locale];
  return (key: string) => table[key];
}

test("decodeWireError preserves total bijection across tagged, untagged, escaped RAW, and double-prefixed wire payloads", () => {
  const suffix = " requestType=plugin.rpc.invoke.request code=handler_error";
  const taggedFuture = decodeWireError(daemonRpcError("[paseo-try:ERR_FUTURE_1] notes"));
  const untaggedBracket = decodeWireError(daemonRpcError("[ERR_FUTURE_1] notes"));
  const escapedRaw = decodeWireError(daemonRpcError("[paseo-try:RAW] [paseo-try:ERR_ACTIVE_SESSION] notes"));
  const doubleRequestFailed = decodeWireError(daemonRpcError("Request failed: [paseo-try:ERR_ACTIVE_SESSION] notes"));

  assert.deepEqual(taggedFuture, {code: "ERR_FUTURE_1", message: `Request failed: notes${suffix}`});
  assert.deepEqual(untaggedBracket, {code: null, message: `Request failed: [ERR_FUTURE_1] notes${suffix}`});
  assert.deepEqual(escapedRaw, {code: null, message: `Request failed: [paseo-try:ERR_ACTIVE_SESSION] notes${suffix}`});
  assert.deepEqual(doubleRequestFailed, {code: null, message: `Request failed: Request failed: [paseo-try:ERR_ACTIVE_SESSION] notes${suffix}`});

  // All 4 decoded tuples are pairwise distinct.
  const serialized = new Set([taggedFuture, untaggedBracket, escapedRaw, doubleRequestFailed].map(v => JSON.stringify(v)));
  assert.equal(serialized.size, 4);
});

test("decodeWireError enforces direct-read getter counts on Error instances, plain objects, non-string messages, and self-returning message with Symbol.toStringTag", () => {
  // 1. Stateful Error instance: each getter read at most once.
  let errCodeReads = 0, errMsgReads = 0, errReqReads = 0;
  const statefulErr = new Error("placeholder");
  Object.defineProperties(statefulErr, {
    code: {configurable: true, enumerable: true, get() { return ++errCodeReads === 1 ? "handler_error" : "other_error"; }},
    message: {configurable: true, enumerable: false, get() { return ++errMsgReads === 1 ? "Request failed: [paseo-try:ERR_ACTIVE_SESSION] busy" : "second-read"; }},
    requestType: {configurable: true, enumerable: true, get() { return ++errReqReads === 1 ? "plugin.rpc.invoke.request" : "other.request"; }},
  });
  assert.deepEqual(decodeWireError(statefulErr), {code: "ERR_ACTIVE_SESSION", message: "Request failed: busy"});
  assert.deepEqual([errCodeReads, errMsgReads, errReqReads], [1, 1, 1]);

  // 2. Stateful plain object: each getter read at most once.
  let objCodeReads = 0, objMsgReads = 0, objReqReads = 0;
  const statefulObj = {
    get code() { return ++objCodeReads === 1 ? "handler_error" : "other_error"; },
    get message() { return ++objMsgReads === 1 ? "Request failed: [paseo-try:ERR_TARGET_EXISTS] exists" : "second-read"; },
    get requestType() { return ++objReqReads === 1 ? "plugin.rpc.invoke.request" : "other.request"; },
  };
  assert.deepEqual(decodeWireError(statefulObj), {code: "ERR_TARGET_EXISTS", message: "Request failed: exists"});
  assert.deepEqual([objCodeReads, objMsgReads, objReqReads], [1, 1, 1]);

  // 3. Plain object whose .message getter returns 123 on read 1 and "second" on read 2, with toString() reading this.message.
  let numMsgReads = 0, numToStringCalls = 0;
  const numericMsgObj = {
    get message() { return ++numMsgReads === 1 ? 123 : "second"; },
    toString() { numToStringCalls++; return String(this.message); },
  };
  assert.deepEqual(decodeWireError(numericMsgObj), {code: null, message: "123"});
  assert.equal(numMsgReads, 1);
  assert.equal(numToStringCalls, 0);

  // 4. Combined self-returning .message getter + [Symbol.toStringTag] getter that re-reads this.message.
  let selfMsgReads = 0, toStringTagReads = 0;
  const combinedFixture = {
    get message() { selfMsgReads++; return this; },
    get [Symbol.toStringTag]() { toStringTagReads++; return String(this.message); },
  };
  assert.deepEqual(decodeWireError(combinedFixture), {code: null, message: "[object Object]"});
  assert.equal(selfMsgReads, 1);
  assert.equal(toStringTagReads, 0);

  // 5. Function-valued and null/undefined .message values never invoke toString.
  assert.deepEqual(decodeWireError({message: () => "ignored"}), {code: null, message: "[Function]"});
  assert.deepEqual(decodeWireError({message: null}), {code: null, message: ""});
  assert.deepEqual(decodeWireError({message: undefined}), {code: null, message: ""});
});

test("decodeWireError and errorText cover path disambiguation, whitespace, future codes, non-plugin/prefixless/transport errors, and local/string inputs", () => {
  const tEn = makeTranslator("en");
  const tZh = makeTranslator("zh-CN");

  // Path-substring disambiguation: misleading directory name must not override the framed ERR_* code, and untagged paths stay raw.
  const disambig = daemonRpcError("[paseo-try:ERR_TARGET_EXISTS] /code/ERR_ACTIVE_SESSION-ERR_TARGET_EXISTS already exists");
  assert.equal(decodeWireError(disambig).code, "ERR_TARGET_EXISTS");
  assert.equal(errorText(disambig, tEn), "A directory entry already uses that name.");
  assert.equal(errorText(disambig, tZh), "目标名称已被占用。");
  const untaggedPath = daemonRpcError("Cannot open /code/ERR_ACTIVE_SESSION");
  assert.equal(decodeWireError(untaggedPath).code, null);
  assert.equal(errorText(untaggedPath, tEn), untaggedPath.message);

  // Leading-whitespace and newline preservation.
  const wsTagged = daemonRpcError("[paseo-try:ERR_FUTURE_1]   \nleading");
  assert.equal(decodeWireError(wsTagged).message, "Request failed:   \nleading requestType=plugin.rpc.invoke.request code=handler_error");
  assert.equal(errorText(wsTagged, tEn), "Request failed: [ERR_FUTURE_1]   \nleading requestType=plugin.rpc.invoke.request code=handler_error");
  const wsRaw = daemonRpcError("[paseo-try:RAW] [paseo-try:ERR_ACTIVE_SESSION] \n  raw");
  assert.equal(decodeWireError(wsRaw).code, null);
  assert.equal(errorText(wsRaw, tEn), "Request failed: [paseo-try:ERR_ACTIVE_SESSION] \n  raw requestType=plugin.rpc.invoke.request code=handler_error");

  // Unknown future codes fall back with distinct [ERR_FUTURE_1] / [ERR_FUTURE_2] prefixes.
  const future1 = daemonRpcError("[paseo-try:ERR_FUTURE_1] details");
  const future2 = Object.assign(new Error("local future"), {code: "ERR_FUTURE_2"});
  assert.equal(errorText(future1, tEn), "Request failed: [ERR_FUTURE_1] details requestType=plugin.rpc.invoke.request code=handler_error");
  assert.equal(errorText(future2, tEn), "[ERR_FUTURE_2] local future");
  assert.notEqual(errorText(future1, tEn), errorText(future2, tEn));

  // Non-plugin requestType and prefixless handler_error are never decoded as plugin ERR_* codes.
  const nonPlugin = daemonRpcError("[paseo-try:ERR_ACTIVE_SESSION] spoof", {requestType: "workspace.create.request"});
  assert.equal(decodeWireError(nonPlugin).code, null);
  assert.equal(errorText(nonPlugin, tEn), nonPlugin.message);

  const prefixless = Object.assign(new Error("[paseo-try:ERR_ACTIVE_SESSION] missing prefix"), {
    code: "handler_error", requestType: "plugin.rpc.invoke.request",
  });
  assert.equal(decodeWireError(prefixless).code, null);
  assert.equal(errorText(prefixless, tEn), "[paseo-try:ERR_ACTIVE_SESSION] missing prefix");

  // Local client Error (tagged and plain).
  const localTagged = Object.assign(new Error("[paseo-try:ERR_TARGET_EXISTS] duplicate"), {code: "ERR_TARGET_EXISTS"});
  assert.deepEqual(decodeWireError(localTagged), {code: "ERR_TARGET_EXISTS", message: "duplicate"});
  assert.equal(errorText(localTagged, tEn), "A directory entry already uses that name.");
  const localPlain = new Error("local client error");
  assert.deepEqual(decodeWireError(localPlain), {code: null, message: "local client error"});
  assert.equal(errorText(localPlain, tEn), "local client error");

  // Transport error (code: "invalid_response").
  const transportErr = daemonRpcError("[paseo-try:ERR_ACTIVE_SESSION] bad frame", {code: "invalid_response"});
  assert.equal(decodeWireError(transportErr).code, null);
  assert.equal(errorText(transportErr, tEn), transportErr.message);

  // Plain warning string, bare ERR_ACTIVE_SESSION string, and { code, toString() } object.
  assert.equal(errorText("alias warning", tEn), "alias warning");
  assert.deepEqual(decodeWireError("ERR_ACTIVE_SESSION"), {code: "ERR_ACTIVE_SESSION", message: "ERR_ACTIVE_SESSION"});
  assert.equal(errorText("ERR_ACTIVE_SESSION", tEn), "Finish active sessions first.");
  assert.equal(errorText("ERR_ACTIVE_SESSION", tZh), "请先结束活跃会话。");
  const blockedObj = {code: "ERR_DIRTY_WORKTREE", toString: () => "dirty"};
  assert.deepEqual(decodeWireError(blockedObj), {code: "ERR_DIRTY_WORKTREE", message: "dirty"});
  assert.equal(errorText(blockedObj, tEn), "Git has uncommitted changes or its status could not be verified.");
  assert.equal(errorText(blockedObj, tZh), "Git 有未提交改动或无法验证状态。");
});

test("GraduateModal, TryScreen, and TryQuickPopover localize Paseo wire DaemonRpcError errors in en and zh-CN and unescape RAW losslessly", async () => {
  const locales = [
    {locale: "en" as const, graduateLabel: "🎓 Graduate", activeText: "Finish active sessions first.", targetText: "A directory entry already uses that name."},
    {locale: "zh-CN" as const, graduateLabel: "🎓 转正", activeText: "请先结束活跃会话。", targetText: "目标名称已被占用。"},
  ];
  try {
    for (const cfg of locales) {
      activeLocale = cfg.locale;

      // 1. GraduateModal (try.lifecycle.graduate): localized tagged error + lossless RAW unescape.
      const gradProps = setup();
      gradProps.params = {graduatePath: "/fixture/demo", commandNonce: "1"};
      const gradUi = mount(TryScreen, gradProps); await gradUi.settle();
      handlers["try.lifecycle.graduate"] = () => Promise.reject(daemonRpcError("[paseo-try:ERR_ACTIVE_SESSION] active workspace"));
      await gradUi.buttons().filter(b => b.accessibilityLabel === cfg.graduateLabel).pop()!.onPress();
      await gradUi.settle();
      assert.equal(toastLog.at(-1), cfg.activeText);

      handlers["try.lifecycle.graduate"] = () => Promise.reject(daemonRpcError("[paseo-try:RAW] [paseo-try:ERR_ACTIVE_SESSION] literal msg"));
      await gradUi.buttons().filter(b => b.accessibilityLabel === cfg.graduateLabel).pop()!.onPress();
      await gradUi.settle();
      assert.equal(toastLog.at(-1), "Request failed: [paseo-try:ERR_ACTIVE_SESSION] literal msg requestType=plugin.rpc.invoke.request code=handler_error");
      gradUi.unmount();

      // 2. TryScreen catalog error rendering (try.catalog.query via useCatalog): localized tagged error + lossless RAW unescape.
      const screenProps = setup();
      handlers[catalogRPC] = () => Promise.reject(daemonRpcError("[paseo-try:ERR_TARGET_EXISTS] /code/demo"));
      const screenUi = mount(TryScreen, screenProps); await screenUi.settle();
      assert.ok(screenUi.all("Text").some(p => p.children === cfg.targetText), `TryScreen (${cfg.locale}) must render localized catalog error`);

      handlers[catalogRPC] = () => Promise.reject(daemonRpcError("[paseo-try:RAW] [paseo-try:ERR_TARGET_EXISTS] raw catalog"));
      bindings.delete(catalogRPC); screenUi.render(); await screenUi.settle();
      const expectedRawCatalog = "Request failed: [paseo-try:ERR_TARGET_EXISTS] raw catalog requestType=plugin.rpc.invoke.request code=handler_error";
      assert.ok(screenUi.all("Text").some(p => p.children === expectedRawCatalog), `TryScreen (${cfg.locale}) must unescape RAW catalog error`);
      screenUi.unmount();

      // 3. TryQuickPopover catalog error rendering (try.catalog.query via useCatalog): localized tagged error + lossless RAW unescape.
      const popProps = popoverProps();
      handlers[catalogRPC] = () => Promise.reject(daemonRpcError("[paseo-try:ERR_ACTIVE_SESSION] busy"));
      const popUi = mount(TryQuickPopover, popProps); await popUi.settle();
      assert.ok(popUi.all("Text").some(p => p.children === cfg.activeText), `TryQuickPopover (${cfg.locale}) must render localized catalog error`);

      handlers[catalogRPC] = () => Promise.reject(daemonRpcError("[paseo-try:RAW] [paseo-try:ERR_ACTIVE_SESSION] raw pop"));
      bindings.delete(catalogRPC); popUi.render(); await popUi.settle();
      const expectedRawPop = "Request failed: [paseo-try:ERR_ACTIVE_SESSION] raw pop requestType=plugin.rpc.invoke.request code=handler_error";
      assert.ok(popUi.all("Text").some(p => p.children === expectedRawPop), `TryQuickPopover (${cfg.locale}) must unescape RAW catalog error`);
      popUi.unmount();
    }
  } finally {
    activeLocale = "en";
  }
});

test("GraduateModal supports reactive busy schedule CTA, latched ERR_ACTIVE_SESSION fallback, cancel, and iOS submit", async () => {
  const scheduleRpc = "try.lifecycle.graduate.schedule";
  const cancelRpc = "try.lifecycle.graduate.cancel";
  const deferredSummary = {
    id: "dg-1", sourcePath: "/fixture/demo", targetName: "demo", targetPath: "/code/demo",
    status: "armed" as const, blockingReasons: ["agent running"], pauseReason: null, pauseCode: null,
    createdAtMs: 1, updatedAtMs: 2, quietSinceMs: null, settleMs: 15_000,
  };

  // 1. Busy catalog entry immediately exposes schedule CTA and calls try.lifecycle.graduate.schedule.
  const busyEntry = { ...entry, item: { ...item, aggregateState: "running" as const } };
  const props1 = setup({ ...base, entries: [busyEntry] });
  props1.layout.platform = "ios";
  props1.params = { graduatePath: "/fixture/demo", commandNonce: "10" };
  handlers[scheduleRpc] = () => deferredSummary;
  const ui1 = mount(TryScreen, props1); await ui1.settle();
  const input1 = ui1.all("TextInput").find(n => n.accessibilityLabel === "Target project name");
  assert.equal(typeof input1?.onSubmitEditing, "function", "iOS onSubmitEditing must stay wired to immediate graduate");
  assert.equal(ui1.has("Pressable", "⏳ Graduate when idle"), true);
  await ui1.find("Pressable", "⏳ Graduate when idle").onPress();
  await ui1.settle();
  assert.deepEqual(sent(scheduleRpc), [{ sourcePath: "/fixture/demo", targetName: "demo", expectedIntentId: null }]);
  assert.equal(toastLog.at(-1), "Scheduled auto-graduate when idle.");
  ui1.unmount();

  // 2. Idle catalog entry hides schedule CTA initially; ERR_ACTIVE_SESSION keeps localized toast AND latches schedule CTA.
  const props2 = setup(base);
  props2.params = { graduatePath: "/fixture/demo", commandNonce: "11" };
  handlers["try.lifecycle.graduate"] = () => Promise.reject(daemonRpcError("[paseo-try:ERR_ACTIVE_SESSION] active"));
  const ui2 = mount(TryScreen, props2); await ui2.settle();
  assert.equal(ui2.has("Pressable", "⏳ Graduate when idle"), false);
  await ui2.buttons().filter(b => b.accessibilityLabel === "🎓 Graduate").pop()!.onPress();
  await ui2.settle();
  assert.equal(toastLog.at(-1), "Finish active sessions first.");
  assert.equal(ui2.has("Pressable", "⏳ Graduate when idle"), true);
  ui2.unmount();

  // 3. Existing armed deferred schedule shows status + Cancel schedule in GraduateModal and triggers refresh.
  const armedEntry = { ...entry, item: { ...item, aggregateState: "running" as const, deferredGraduate: deferredSummary } };
  const props3 = setup({ ...base, entries: [armedEntry] });
  props3.params = { graduatePath: "/fixture/demo", commandNonce: "12" };
  handlers[cancelRpc] = () => ({ canceled: true, sourcePath: "/fixture/demo" });
  const ui3 = mount(TryScreen, props3); await ui3.settle();
  const beforeCatalogCalls = sent(catalogRPC).length;
  await ui3.buttons().filter(b => b.accessibilityLabel === "Cancel schedule").pop()!.onPress();
  await ui3.settle();
  assert.deepEqual(sent(cancelRpc), [{ sourcePath: "/fixture/demo", expectedIntentId: "dg-1" }]);
  assert.equal(toastLog.at(-1), "Canceled scheduled auto-graduate.");
  assert.ok(sent(catalogRPC).length > beforeCatalogCalls, "cancel must trigger catalog refresh");
  ui3.unmount();
});

test("CatalogRow renders deferred status and cancels schedule with catalog refresh", async () => {
  const cancelRpc = "try.lifecycle.graduate.cancel";
  const pausedSummary = {
    id: "dg-2", sourcePath: "/fixture/demo", targetName: "demo-final", targetPath: "/code/demo-final",
    status: "paused" as const, blockingReasons: ["conflict"], pauseReason: "concurrent change",
    pauseCode: "ERR_CONCURRENT_HOST_CHANGE", createdAtMs: 1, updatedAtMs: 2, quietSinceMs: null, settleMs: 15_000,
  };
  const pausedEntry = { ...entry, item: { ...item, deferredGraduate: pausedSummary } };
  const props = setup({ ...base, entries: [pausedEntry] });
  handlers[cancelRpc] = () => ({ canceled: true, sourcePath: "/fixture/demo" });
  const ui = mount(TryScreen, props); await ui.settle();
  const texts = ui.all("Text").map(t => Array.isArray(t.children) ? t.children.join("") : String(t.children ?? ""));
  assert.ok(texts.some(s => s.includes("Auto-graduate paused") && s.includes("demo-final")));
  assert.ok(texts.some(s => s.includes("Workspace activity changed. Refresh and retry.")));
  const before = sent(catalogRPC).length;
  await ui.find("Pressable", "Cancel schedule").onPress();
  await ui.settle();
  assert.deepEqual(sent(cancelRpc), [{ sourcePath: "/fixture/demo", expectedIntentId: "dg-2" }]);
  assert.ok(sent(catalogRPC).length > before, "CatalogRow cancel must call refresh()");
  ui.unmount();
});

test("useCatalog polls every 1500ms while an active deferred intent exists, rearms after transient error, and stops once paused", async () => {
  const armedSummary = {
    id: "dg-poll", sourcePath: "/fixture/demo", targetName: "demo", targetPath: "/code/demo",
    status: "armed" as const, blockingReasons: [], pauseReason: null, pauseCode: null,
    createdAtMs: 1, updatedAtMs: 2, quietSinceMs: null, settleMs: 15_000,
  };
  const pausedSummary = { ...armedSummary, status: "paused" as const, pauseCode: "ERR_ATTENTION_REQUIRED" };
  const armedData = { ...base, entries: [{ ...entry, item: { ...item, deferredGraduate: armedSummary } }] };
  const pausedData = { ...base, entries: [{ ...entry, item: { ...item, deferredGraduate: pausedSummary } }] };

  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const scheduled: Array<{ id: number; delay: number; fn: () => void; cleared: boolean }> = [];
  let nextTimerId = 1;
  (globalThis as Record<string, unknown>).setTimeout = (fn: () => void, ms?: number) => {
    if (ms === 1_500) {
      const rec = { id: nextTimerId++, delay: ms, fn, cleared: false };
      scheduled.push(rec);
      return rec.id;
    }
    return realSetTimeout(fn, ms);
  };
  (globalThis as Record<string, unknown>).clearTimeout = (id: unknown) => {
    const rec = scheduled.find(s => s.id === id);
    if (rec) { rec.cleared = true; return; }
    realClearTimeout(id as ReturnType<typeof setTimeout>);
  };

  let attempt = 0;
  const props = setup(armedData);
  handlers[catalogRPC] = () => {
    attempt++;
    if (attempt === 1) return armedData;
    if (attempt === 2) return Promise.reject(new Error("transient network hiccup"));
    if (attempt === 3) return armedData;
    return pausedData;
  };
  const ui = mount(TryScreen, props);
  try {
    await ui.settle();
    assert.equal(attempt, 1);
    assert.equal(scheduled.length, 1, "active armed entry must schedule a 1500ms background poll");

    // Fire poll #1 -> transient rejection MUST keep ready UI intact AND rearm next 1500ms timer!
    scheduled[0]!.fn();
    await ui.settle();
    assert.equal(attempt, 2);
    assert.equal(ui.all("Text").some(t => String(t.children ?? "").includes("transient network hiccup")), false);
    assert.equal(scheduled.length, 2, "transient poll error must rearm 1500ms timer");

    // Fire poll #2 -> still armed -> rearms again.
    scheduled[1]!.fn();
    await ui.settle();
    assert.equal(attempt, 3);
    assert.equal(scheduled.length, 3);

    // Fire poll #3 -> transitions to paused -> polling stops (no 4th timer scheduled)!
    scheduled[2]!.fn();
    await ui.settle();
    assert.equal(attempt, 4);
    assert.equal(scheduled.length, 3, "polling must stop once no active deferred intent remains");
  } finally {
    ui.unmount();
    (globalThis as Record<string, unknown>).setTimeout = realSetTimeout;
    (globalThis as Record<string, unknown>).clearTimeout = realClearTimeout;
  }
});
