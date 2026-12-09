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
type Cell = { value?: any; deps?: readonly unknown[]; cleanup?: () => void };
type Root = { dirty: boolean; effects: (() => void)[]; postUnmountUpdates: number };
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
      const value = typeof next === "function" ? next(c.value) : next;
      owner.root.dirty ||= !Object.is(c.value, value);
      c.value = value;
    }];
  },
  useRef(value: unknown) { const c = cell(); return c.value ??= {current: value}; },
  useEffect(effect: () => void | (() => void), deps: unknown[]) {
    const c = cell();
    if (c.deps && deps?.every((v, i) => Object.is(c.deps![i], v))) return;
    c.deps = deps;
    active!.root.effects.push(() => { c.cleanup?.(); c.cleanup = effect() || undefined; });
  },
};

const toastLog: string[] = [];
const toast = { show: (message: string) => toastLog.push(message) };
const calls: {name: string; input: Props}[] = [];
const handlers: Record<string, (input: Props) => unknown> = {};
const bindings = new Map<string, (input: Props) => Promise<unknown>>();
const state = {status: "ready", values: trySettings.schema.parse({}), revision: "r7", saving: false, saveError: null,
  save: async (values: Props, revision: string) => { calls.push({name: "save", input: {values, revision}}); return true; }};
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
  useTranslation: (value: Props) => ({locale: "en", t: (key: string) => value.resources.en[key]}),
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

function mount(component: Element["type"], props: Props) {
  const root: Root = {dirty: false, effects: [], postUnmountUpdates: 0};
  const slots = new Map<string, Slot>();
  const visited = new Set<string>();
  let mounted = true;
  function dispose(id: string, slot: Slot) {
    slot.mounted = false;
    slots.delete(id);
    for (const cell of slot.cells) cell.cleanup?.();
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
    root.dirty = false; nodes = []; visited.clear(); root.effects = [];
    visit(jsx(component, props), "root");
    for (const [id, slot] of slots) if (!visited.has(id)) dispose(id, slot);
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
      for (const [id, slot] of slots) dispose(id, slot);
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
const base = {entries: [entry], synthesizedAction: null, idleCandidateCount: 2, stats: {totalTries: 1, totalCode: 0, activeTryWorkspaces: 0}};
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
