import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, cp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createContext, runInContext, type Context } from "node:vm";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runtimeApp } from "./setup.ts";

const app = runtimeApp;
const compiler = join(app, "node_modules/@getpaseo/server/dist/server/server/plugins");
const entry = join(compiler, "compiler.js");

function readInstalledHostVersions(): { readonly cliVersion: string; readonly serverVersion: string } {
  const cliPkg = JSON.parse(readFileSync(join(app, "node_modules/@getpaseo/cli/package.json"), "utf8")) as { version?: unknown };
  const srvPkg = JSON.parse(readFileSync(join(app, "node_modules/@getpaseo/server/package.json"), "utf8")) as { version?: unknown };
  assert.equal(typeof cliPkg.version, "string", "missing @getpaseo/cli version");
  assert.equal(typeof srvPkg.version, "string", "missing @getpaseo/server version");
  const cliVersion = (cliPkg.version as string).trim();
  const serverVersion = (srvPkg.version as string).trim();
  assert.ok(cliVersion.length > 0 && serverVersion.length > 0);
  assert.equal(cliVersion, serverVersion, "CLI and server package versions must match");
  const expected = process.env.EXPECTED_PASEO_HOST_VERSION;
  if (expected !== undefined && expected.length > 0) {
    assert.equal(cliVersion, expected, `expected CLI version ${expected}, got ${cliVersion}`);
    assert.equal(serverVersion, expected, `expected server version ${expected}, got ${serverVersion}`);
  }
  return { cliVersion, serverVersion };
}

async function verifyClientBundle(bundle: string) {
  const runtimeRequire = createRequire(join(app, "package.json"));
  const translations = await import(join(app, "node_modules", "@getpaseo/plugin/dist/client/translations.js"));
  const runtime = new translations.PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} });
  const added: string[] = [], removed: string[] = [];
  const legacySidebarItems = new Set<string>();
  function registry(method: string, ids = new Set<string>()) {
    return (slot: {id?: string; name?: string; context?: string; title?: unknown; description?: unknown; argumentHint?: unknown}) => {
      const slash = method === "addSlashCommand";
      const id = slash ? slot.name : slot.id;
      assert.ok(id && /^[a-z][a-z0-9-]*$/.test(id));
      if (ids.has(id)) throw new Error(slash ? "Duplicate client slash command: " + id : "Duplicate " + method + ": " + id);
      runtime.resolve(translations.requirePluginText(slash ? slot.description : slot.title));
      if (slot.argumentHint !== undefined) runtime.resolve(translations.requirePluginText(slot.argumentHint));
      ids.add(id);
      const key = method + "/" + id;
      added.push(key);
      return () => { assert.ok(ids.delete(id)); removed.push(key); };
    };
  }
  const client = {
    i18n: runtime,
    addScreen: registry("addScreen"), addSettingsScreen: registry("addSettingsScreen"),
    addSidebarItem: registry("addSidebarItem", legacySidebarItems),
    addSidebarHeaderItem: registry("addSidebarHeaderItem", legacySidebarItems),
    addSidebarFooterItem: registry("addSidebarFooterItem"), addCommandCenterItem: registry("addCommandCenterItem"),
    addSlashCommand: registry("addSlashCommand"),
  };
  try {
    const example = {name: "try", description: "Try", context: "workspace"};
    const remove = client.addSlashCommand(example);
    assert.throws(() => client.addSlashCommand({...example, context: "agent"}), /Duplicate client slash command: try/);
    remove();
    added.length = removed.length = 0;
    const factory = globalThis.eval(bundle);
    const {default: contribute} = factory((name: string) => {
      if (name === "@getpaseo/plugin/client") return translations;
      if (name === "react-native" || name === "@getpaseo/plugin/client/ui") return {};
      return runtimeRequire(name);
    });
    const dispose = contribute(client);
    assert.deepEqual(added, ["addScreen/try", "addSidebarHeaderItem/launcher", "addSettingsScreen/settings",
      "addCommandCenterItem/open", "addCommandCenterItem/graduate", "addCommandCenterItem/stow", "addSlashCommand/try"]);
    await dispose();
    assert.deepEqual(removed, added.slice().reverse());
  } finally { runtime.dispose(); }
}

type Compiled = { manifest: { id: string }; clientBundle: string; serverBundle: string };
let compiled: Promise<Compiled> | undefined;
function compile() {
  return compiled ??= (async () => {
    const { serverVersion } = readInstalledHostVersions();
    const copy = await mkdtemp(join(tmpdir(), "paseo-try-test-compiler-"));
    try {
      await cp(process.cwd(), copy, {recursive: true, filter: path => ![".git", "node_modules"].includes(basename(path))});
      assert.ok(!existsSync(join(copy, "node_modules")));
      const { compileDirectoryPlugin } = await import(entry);
      return await compileDirectoryPlugin(copy, serverVersion) as Compiled;
    } finally { await rm(copy, { recursive: true, force: true }); }
  })();
}
const skip = process.env.REQUIRE_PASEO_COMPILER !== "1" && !existsSync(entry) && "Paseo compiler unavailable";

test("Paseo host compiles both surfaces from a dependency-free checkout with exact CLI/server version parity", { skip }, async () => {
  const { cliVersion, serverVersion } = readInstalledHostVersions();
  assert.equal(cliVersion, serverVersion);
  const result = await compile();
  assert.equal(result.manifest.id, "paseo-try");
  assert.ok(result.clientBundle?.length > 0);
  await verifyClientBundle(result.clientBundle);
  assert.ok(result.serverBundle?.length > 0);
  const { evaluateBundle } = await import(join(compiler, "bundle-evaluator.js"));
  assert.equal(typeof evaluateBundle(result.serverBundle), "function");
});

// Hermes may ship without Intl, or with a partial one. Each variant runs the real client bundle in its own
// realm; the defineTranslations stub consults that realm's Intl exactly like the SDK's locale validation.
const intlVariants = [
  { name: "intact Intl", setup: "", sdk: true },
  { name: "deleted Intl", setup: "delete globalThis.Intl;", sdk: false },
  { name: "frozen empty Intl", setup: "Object.defineProperty(globalThis, 'Intl', { value: Object.freeze({}), writable: false, configurable: false });", sdk: false },
  { name: "frozen Intl without getCanonicalLocales", sdk: false,
    setup: "Object.defineProperty(globalThis, 'Intl', { value: Object.freeze({ getCanonicalLocales: undefined }), writable: false, configurable: false });" },
  { name: "Intl that only canonicalizes en", sdk: false,
    setup: "Object.defineProperty(globalThis, 'Intl', { value: Object.freeze({ getCanonicalLocales: l => l === 'en' ? ['en'] : [] }), writable: false, configurable: false });" },
];
type Slot = { id?: string; name?: string; title?: unknown; description?: unknown; argumentHint?: unknown;
  Component?: (props: object) => { props: { children?: unknown } };
  onSelect?(ctx: object): Promise<void> };
const globalSnapshot = (context: Context) => runInContext(`(() => {
  const out = new Map();
  for (const key of Reflect.ownKeys(globalThis)) {
    const d = Object.getOwnPropertyDescriptor(globalThis, key);
    out.set(key, [d.value, d.get, d.set, d.writable, d.configurable, d.enumerable]);
  }
  if (typeof Intl === "object" && Intl) for (const key of Reflect.ownKeys(Intl)) out.set("Intl." + String(key), [Intl[key]]);
  return out;
})()`, context) as Map<unknown, unknown[]>;

for (const variant of intlVariants) test("client bundle runs with " + variant.name + " and writes no globals", { skip }, async () => {
  const { clientBundle } = await compile();
  assert.doesNotMatch(clientBundle, /\bIntl\b/, "the client bundle itself never references Intl");
  const runtimeRequire = createRequire(join(app, "package.json"));
  const translations = await import(join(app, "node_modules", "@getpaseo/plugin/dist/client/translations.js"));
  const context = createContext({});
  runInContext(variant.setup, context);
  const before = globalSnapshot(context);
  const realmDefine = (runInContext(`(real) => (definition) => {
    for (const locale of Object.keys(definition.resources)) {
      if (Intl.getCanonicalLocales(locale)[0] !== locale) throw new Error("Translation locale must be canonical: " + locale);
    }
    return real(definition);
  }`, context) as (real: unknown) => unknown)(translations.defineTranslations);
  let locale = "en";
  const runtime = new translations.PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
  const react = { useState: (value: unknown) => [value, () => {}], useRef: (current: unknown) => ({ current }),
    useEffect() {}, useLayoutEffect() {}, useCallback: (fn: unknown) => fn };
  const jsx = (type: unknown, props: object) => ({ type, props });
  const sdk = { ...translations, defineTranslations: realmDefine,
    useTranslation: (messages: { message(key: string): unknown }) => ({ locale, t: (key: string) => runtime.resolve(messages.message(key), locale) }),
    useSettings: () => ({ status: "loading", saving: false, saveError: null, save: async () => false }),
    useRpc: () => async () => { throw new Error("offline"); } };
  const factory = runInContext(clientBundle, context) as (require: (name: string) => unknown) => { default(client: object): () => Promise<void> };
  const { default: contribute } = factory(name => name === "@getpaseo/plugin/client" ? sdk : name === "react" ? react
    : name === "react/jsx-runtime" ? { jsx, jsxs: jsx, Fragment: "Fragment" }
    : name === "react-native" || name === "@getpaseo/plugin/client/ui" ? {} : runtimeRequire(name));
  try {
    for (const round of [1, 2]) {
      const slots = new Map<string, Slot>();
      const register = (method: string) => (slot: Slot) => {
        const text = method === "addSlashCommand" ? slot.description : slot.title;
        assert.equal(typeof runtime.resolve(translations.requirePluginText(text)), "string");
        if (slot.argumentHint !== undefined) runtime.resolve(translations.requirePluginText(slot.argumentHint));
        assert.equal(variant.sdk ? translations.isPluginMessage(text) : typeof text === "string", true, method + " label mode");
        slots.set(method + "/" + (slot.id ?? slot.name), slot);
        return () => { slots.delete(method + "/" + (slot.id ?? slot.name)); };
      };
      const client = { i18n: runtime, ...Object.fromEntries(["addScreen", "addSidebarHeaderItem", "addSettingsScreen",
        "addCommandCenterItem", "addSlashCommand"].map(method => [method, register(method)])) };
      const dispose = contribute(client);
      assert.equal(runtime.resolve(slots.get("addScreen/try")!.title), "Paseo Try");
      const settings = slots.get("addSettingsScreen/settings")!.Component!, stow = slots.get("addCommandCenterItem/stow")!;
      const locales: [string, string, string][] = [["en", "Loading…", "Finish active sessions first."], ["zh-CN", "正在加载…", "请先结束活跃会话。"]];
      if (!variant.sdk) locales.push(["zh_CN", "正在加载…", "请先结束活跃会话。"]);
      for (const [next, loading, blocked] of locales) {
        locale = next;
        assert.equal(settings({ theme: { colors: {} } }).props.children, loading, "useText() in " + next + " (round " + round + ")");
        const error = await stow.onSelect!({ workspace: { directory: "/fixture/x" }, openScreen() {},
          rpc: async () => ({ processed: [], blocked: [{ path: "/fixture/x", code: "ERR_ACTIVE_SESSION", reason: "busy" }] }) })
          .then(() => null, (e: Error) => e.message);
        assert.equal(error, blocked, "resolveMessage in " + next);
      }
      await dispose();
      assert.equal(slots.size, 0);
      locale = "zh-CN";
      if (!variant.sdk) assert.equal(settings({ theme: { colors: {} } }).props.children, "Loading…", "disposal unbinds the locale");
      locale = "en";
    }
  } finally { runtime.dispose(); }
  const after = globalSnapshot(context);
  assert.deepEqual([...after.keys()], [...before.keys()], "no global or Intl keys added or removed");
  for (const [key, value] of before) assert.ok(value.every((v, i) => Object.is(v, after.get(key)![i])), "global changed: " + String(key));
});

function answerSdkSession(params: {
  readonly msg: Record<string, unknown>;
  readonly subId: string;
  readonly holdSubscribe: boolean;
  readonly emitMsg: (envelope: Record<string, unknown>) => void;
  readonly onSubscribeSeen: (deliver?: () => void) => void;
  readonly onRelease: (subId: string) => void;
}): void {
  const { msg, subId, holdSubscribe, emitMsg, onSubscribeSeen, onRelease } = params;
  const type = String(msg.type ?? "");
  const requestId = msg.requestId;
  if (type === "fetch_workspaces_request") {
    const deliver = () => emitMsg({
      type: "session",
      message: {
        type: "fetch_workspaces_response",
        payload: {
          requestId,
          ...(msg.subscribe !== undefined ? { subscriptionId: subId } : {}),
          entries: [], emptyProjects: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        },
      },
    });
    if (msg.subscribe !== undefined) {
      if (holdSubscribe) { onSubscribeSeen(deliver); return; }
      onSubscribeSeen();
    }
    deliver();
    return;
  }
  if (type === "fetch_agents_request") {
    emitMsg({ type: "session", message: { type: "fetch_agents_response", payload: { requestId, entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } } } });
    return;
  }
  if (type === "project.list.request" || type === "list_projects_request") {
    const respType = type === "project.list.request" ? "project.list.response" : "list_projects_response";
    emitMsg({ type: "session", message: { type: respType, payload: { requestId, projects: [] } } });
    return;
  }
  if (type === "hosts.list.request") {
    emitMsg({ type: "session", message: { type: "hosts.list.response", payload: { requestId, directory: { self: { serverId: "srv-sdk-test", hostname: "localhost" }, hosts: [] } } } });
    return;
  }
  if (type === "list_terminals_request") {
    emitMsg({ type: "session", message: { type: "list_terminals_response", payload: { requestId, entries: [] } } });
    return;
  }
  if (type === "subscription.release.request") {
    onRelease(String(msg.subscriptionId ?? ""));
    emitMsg({ type: "session", message: { type: "subscription.release.response", payload: { requestId, subscriptionId: msg.subscriptionId } } });
  }
}

function createSdkMockTransport(params: {
  readonly serverVersion: string;
  readonly subscriptionId?: string;
  readonly holdSubscribe?: boolean;
  readonly onRelease: (subId: string) => void;
  readonly onSubscribeSeen: (deliver?: () => void) => void;
}) {
  const subId = params.subscriptionId ?? "sub-ws-1";
  const openFns = new Set<() => void>();
  const msgFns = new Set<(frame: string) => void>();
  const closeFns = new Set<(ev: { code: number; reason: string }) => void>();
  const errFns = new Set<(err: unknown) => void>();
  const emitMsg = (envelope: Record<string, unknown>) => {
    const raw = JSON.stringify(envelope);
    for (const fn of msgFns) fn(raw);
  };
  const transport = {
    supportsDrain: false,
    onOpen: (fn: () => void) => { openFns.add(fn); queueMicrotask(fn); return () => { openFns.delete(fn); }; },
    onMessage: (fn: (frame: string) => void) => { msgFns.add(fn); return () => { msgFns.delete(fn); }; },
    onClose: (fn: (ev: { code: number; reason: string }) => void) => { closeFns.add(fn); return () => { closeFns.delete(fn); }; },
    onError: (fn: (err: unknown) => void) => { errFns.add(fn); return () => { errFns.delete(fn); }; },
    send: (frame: string) => {
      const parsed = JSON.parse(frame) as Record<string, unknown>;
      if (parsed.type === "hello") {
        queueMicrotask(() => {
          emitMsg({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info", serverId: "srv-sdk-test", hostname: "localhost",
                version: params.serverVersion, features: { backgroundWorkspaces: true, ownedSubscriptions: true },
              },
            },
          });
        });
        return;
      }
      if (parsed.type === "session" && parsed.message && typeof parsed.message === "object") {
        queueMicrotask(() => answerSdkSession({
          msg: parsed.message as Record<string, unknown>,
          subId, holdSubscribe: params.holdSubscribe === true, emitMsg,
          onSubscribeSeen: params.onSubscribeSeen, onRelease: params.onRelease,
        }));
      }
    },
    close: (code = 1000, reason = "closed") => { for (const fn of closeFns) fn({ code, reason }); },
  };
  return { transport, emitMsg };
}

function wrapApiReleaseTracker(
  api: Record<string, unknown>,
  onClientReleaseFulfilled: () => void,
): void {
  const ws = api.workspaces as { list: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>> };
  const origList = ws.list.bind(ws);
  ws.list = async (opts?: Record<string, unknown>) => {
    const res = await origList(opts);
    const sub = res.subscription as { release?: () => Promise<void> } | undefined;
    if (sub && typeof sub.release === "function") {
      const origRelease = sub.release.bind(sub);
      sub.release = () => origRelease().then(() => { onClientReleaseFulfilled(); });
    }
    return res;
  };
}

test("real @getpaseo/client DaemonClient + createPaseoApi delivers workspace_update and fulfills client OwnedSubscription.release() before dispose", { skip }, async () => {
  const { serverVersion } = readInstalledHostVersions();
  const { default: contribute } = await import("../index.server.ts");
  const { tryScheduleGraduateRpc } = await import("../shared/contracts.ts");
  const { trySettings } = await import("../shared/settings.ts");
  const { DaemonClient } = await import(join(app, "node_modules/@getpaseo/client/dist/daemon-client.js")) as {
    DaemonClient: new (cfg: Record<string, unknown>) => { connect(): Promise<void>; close(): void };
  };
  const { createPaseoApi } = await import(join(app, "node_modules/@getpaseo/client/dist/index.js")) as {
    createPaseoApi: (client: unknown) => Record<string, unknown> & { dispose?: () => void };
  };
  const root = await mkdtemp(join(tmpdir(), "paseo-try-sdk-ws-"));
  const triesRoot = join(root, "tries");
  const codeRoot = join(root, "code");
  const src1 = join(triesRoot, "2026-12-15-sdk-stream");
  const statePath = join(root, "deferred-graduates.json");
  await mkdir(src1, { recursive: true });
  await mkdir(codeRoot, { recursive: true });
  await writeFile(join(root, "server-id"), "srv-sdk-test\n");

  let releaseCalls = 0;
  let clientReleaseFulfilled = false;
  let subscribeReady!: () => void;
  const subscribeReadyPromise = new Promise<void>((resolve) => { subscribeReady = resolve; });
  const mock = createSdkMockTransport({
    serverVersion,
    onSubscribeSeen: () => subscribeReady(),
    onRelease: (subId) => {
      assert.equal(subId, "sub-ws-1");
      releaseCalls += 1;
    },
  });
  const daemonClient = new DaemonClient({
    url: "ws://127.0.0.1:0",
    clientId: "paseo-try-sdk-test",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  await daemonClient.connect();
  const api = createPaseoApi(daemonClient);
  wrapApiReleaseTracker(api, () => { clientReleaseFulfilled = true; });
  const handlers = new Map<string, (value: unknown) => Promise<unknown>>();
  const serverCtx: PluginServerContext = {
    registerSettings(def) {
      const vals = trySettings.schema.parse({ triesRoot, codeRoot, trashRoot: join(root, "trash"), extraCodeRoots: [], autoGitInit: false });
      return { read: async () => ({ status: "ready", values: def.schema.parse(vals) }) };
    },
    addHook() { return () => {}; },
    handle(contract, fn) {
      handlers.set(contract.name, async (v) => contract.output.parse(await fn(contract.input.parse(v), { paseo: api } as never)));
    },
  };
  const closePlugin = contribute(serverCtx, {
    home: root, paseoHome: root, deferredStatePath: statePath, deferredPollIntervalMs: 60_000, deferredSettleMs: 60_000,
  });
  try {
    const scheduleHandler = handlers.get(tryScheduleGraduateRpc.name);
    assert.ok(scheduleHandler);
    await scheduleHandler({ sourcePath: src1, targetName: "sdk-stream", expectedIntentId: null });
    await subscribeReadyPromise;
    await new Promise((r) => setTimeout(r, 20));
    mock.emitMsg({
      type: "session",
      message: {
        type: "workspace_update",
        payload: {
          subscriptionId: "sub-ws-1", kind: "upsert",
          workspace: {
            id: "W_restored", projectId: "P1", projectDisplayName: "P1", projectCustomName: null,
            projectRootPath: src1, workspaceDirectory: src1, projectKind: "directory", workspaceKind: "directory",
            name: "src1", title: null, archivingAt: null, status: "running", statusEnteredAt: null,
            activityAt: "2026-12-15T00:00:00.000Z", diffStat: null, scripts: [], gitRuntime: null, githubRuntime: null,
          },
        },
      },
    });
    const deadline = Date.now() + 2_000;
    let sawRestored = false;
    while (Date.now() < deadline) {
      if (existsSync(statePath)) {
        const persisted = JSON.parse(readFileSync(statePath, "utf8")) as { persistedKnownWorkspaces?: Record<string, { cwd: string }> };
        if (persisted.persistedKnownWorkspaces?.W_restored?.cwd === src1) { sawRestored = true; break; }
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(sawRestored, true, "contribute api.workspaces.subscribe must ingest W_restored before any disk check");
    closePlugin();
    const relDeadline = Date.now() + 2_000;
    while (Date.now() < relDeadline && !clientReleaseFulfilled) await new Promise((r) => setTimeout(r, 15));
    assert.equal(releaseCalls, 1, "OwnedSubscription.release() must fire exactly once on closePlugin() before api.dispose()");
    assert.equal(clientReleaseFulfilled, true, "client-side OwnedSubscription.release() promise must fulfill before api.dispose()");
  } finally {
    api.dispose?.();
    daemonClient.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("real @getpaseo/client closePlugin() while fetch_workspaces subscribe is pending releases sub-ws-pending once response arrives before dispose", { skip }, async () => {
  const { serverVersion } = readInstalledHostVersions();
  const { default: contribute } = await import("../index.server.ts");
  const { tryScheduleGraduateRpc } = await import("../shared/contracts.ts");
  const { trySettings } = await import("../shared/settings.ts");
  const { DaemonClient } = await import(join(app, "node_modules/@getpaseo/client/dist/daemon-client.js")) as {
    DaemonClient: new (cfg: Record<string, unknown>) => { connect(): Promise<void>; close(): void };
  };
  const { createPaseoApi } = await import(join(app, "node_modules/@getpaseo/client/dist/index.js")) as {
    createPaseoApi: (client: unknown) => Record<string, unknown> & { dispose?: () => void };
  };
  const root = await mkdtemp(join(tmpdir(), "paseo-try-sdk-pending-"));
  const triesRoot = join(root, "tries");
  const codeRoot = join(root, "code");
  const src1 = join(triesRoot, "2026-12-15-sdk-pending");
  const statePath = join(root, "deferred-graduates.json");
  await mkdir(src1, { recursive: true });
  await mkdir(codeRoot, { recursive: true });
  await writeFile(join(root, "server-id"), "srv-sdk-test\n");

  let releaseCalls = 0;
  let clientReleaseFulfilled = false;
  let deliverPendingSubscribe: (() => void) | undefined;
  let subscribeSeen!: () => void;
  const subscribeSeenPromise = new Promise<void>((resolve) => { subscribeSeen = resolve; });
  const mock = createSdkMockTransport({
    serverVersion,
    subscriptionId: "sub-ws-pending",
    holdSubscribe: true,
    onSubscribeSeen: (deliver) => {
      deliverPendingSubscribe = deliver;
      subscribeSeen();
    },
    onRelease: (subId) => {
      assert.equal(subId, "sub-ws-pending");
      releaseCalls += 1;
    },
  });
  const daemonClient = new DaemonClient({
    url: "ws://127.0.0.1:0",
    clientId: "paseo-try-sdk-pending",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  await daemonClient.connect();
  const api = createPaseoApi(daemonClient);
  wrapApiReleaseTracker(api, () => { clientReleaseFulfilled = true; });
  const handlers = new Map<string, (value: unknown) => Promise<unknown>>();
  const serverCtx: PluginServerContext = {
    registerSettings(def) {
      const vals = trySettings.schema.parse({ triesRoot, codeRoot, trashRoot: join(root, "trash"), extraCodeRoots: [], autoGitInit: false });
      return { read: async () => ({ status: "ready", values: def.schema.parse(vals) }) };
    },
    addHook() { return () => {}; },
    handle(contract, fn) {
      handlers.set(contract.name, async (v) => contract.output.parse(await fn(contract.input.parse(v), { paseo: api } as never)));
    },
  };
  const closePlugin = contribute(serverCtx, {
    home: root, paseoHome: root, deferredStatePath: statePath, deferredPollIntervalMs: 60_000, deferredSettleMs: 60_000,
  });
  try {
    const scheduleHandler = handlers.get(tryScheduleGraduateRpc.name);
    assert.ok(scheduleHandler);
    await scheduleHandler({ sourcePath: src1, targetName: "sdk-pending", expectedIntentId: null });
    await subscribeSeenPromise;
    assert.ok(deliverPendingSubscribe, "fetch_workspaces subscribe must be held pending");
    assert.equal(releaseCalls, 0);
    closePlugin();
    deliverPendingSubscribe();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !clientReleaseFulfilled) await new Promise((r) => setTimeout(r, 15));
    assert.equal(releaseCalls, 1, "pending subscribe closed pre-resolve must release sub-ws-pending once");
    assert.equal(clientReleaseFulfilled, true, "client-side release() promise must fulfill before api.dispose()");
  } finally {
    api.dispose?.();
    daemonClient.close();
    await rm(root, { recursive: true, force: true });
  }
});
