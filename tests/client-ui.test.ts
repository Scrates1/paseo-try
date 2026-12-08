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
let active: { cells: Cell[]; cursor: number } | undefined;
let dirty = false;
let effects: (() => void)[] = [];
function cell() {
  if (!active) throw Error("hook outside component");
  return active.cells[active.cursor++] ??= {};
}
const hooks = {
  useState(value: unknown) {
    const c = cell();
    if (!("value" in c)) c.value = value;
    return [c.value, (next: unknown) => { const value = typeof next === "function" ? next(c.value) : next; dirty ||= !Object.is(c.value, value); c.value = value; }];
  },
  useRef(value: unknown) { const c = cell(); return c.value ??= {current: value}; },
  useEffect(effect: () => void | (() => void), deps: unknown[]) {
    const c = cell();
    if (c.deps && deps?.every((v, i) => Object.is(c.deps![i], v))) return;
    c.deps = deps;
    effects.push(() => { c.cleanup?.(); c.cleanup = effect() || undefined; });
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
  const slots = new Map<string, Cell[]>();
  let nodes: Element[] = [];
  function visit(child: any, path: string) {
    if (Array.isArray(child)) { child.forEach((v, i) => visit(v, path + "/" + (v?.key ?? i))); return; }
    if (!child || typeof child !== "object") return;
    if (typeof child.type === "function") {
      const id = path + "/" + child.type.name + "/" + (child.key ?? "");
      if (!slots.has(id)) slots.set(id, []);
      active = { cells: slots.get(id)!, cursor: 0 };
      const element = child.type(child.props);
      active = undefined;
      visit(element, id);
    } else {
      nodes.push(child);
      visit(child.props.children, path + "/body");
      visit(child.props.trailing, path + "/trailing");
    }
  }
  function render() { dirty = false; nodes = []; effects = []; visit(jsx(component, props), "root"); effects.forEach(run => run()); }
  render();
  return {
    async settle() {
      for (let i = 0; i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
        if (!dirty) return;
        render();
      }
      throw Error("Unstable component");
    },
    render,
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
    const id = [method, slot.id ?? slot.name, slot.context ?? ""].join("/");
    added.push(id); slots.push(slot); return () => { removed.push(id); };
  }});
  const stop = contribute(context as Parameters<typeof contribute>[0]);
  assert.deepEqual(added, ["addScreen/try/", "addSidebarHeaderItem/launcher/", "addSettingsScreen/settings/",
    "addCommandCenterItem/open/global", "addCommandCenterItem/graduate/workspace", "addCommandCenterItem/stow/workspace",
    "addSlashCommand/try/workspace", "addSlashCommand/try/agent"]);
  const screens: Props[] = [];
  const ctx = {args: "needle", workspace: {directory: "/fixture"}, openScreen: (s: Props) => screens.push(s)};
  for (const slot of slots.slice(-2)) slot.onSubmit(ctx);
  slots[4].onSelect(ctx);
  assert.deepEqual(screens.slice(0,2).map(s => [s.screenId, s.params.q]), Array(2).fill(["try", "needle"]));
  assert.equal(screens[2].params.graduatePath, "/fixture");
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
  header.find("SidebarRow").onPress(); header.find("Pressable", "Quick search").onPress();
  const pop = mount(TryQuickPopover, props); await pop.settle();
  handlers[exec] = () => ({workspaceId: "w", agentId: "a"});
  await pop.find("Pressable", "demo").onPress();
  assert.deepEqual(order, ["screen", "popover", "close", "screen"]);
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
