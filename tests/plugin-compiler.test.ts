import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, cp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createContext, runInContext, type Context } from "node:vm";

const app = process.env.PASEO_RUNTIME_APP ?? join(homedir(), ".local/share/paseo-runtime/app");
const compiler = join(app, "node_modules/@getpaseo/server/dist/server/server/plugins");
const entry = join(compiler, "compiler.js");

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
    const copy = await mkdtemp(join(tmpdir(), "paseo-try-test-compiler-"));
    try {
      await cp(process.cwd(), copy, {recursive: true, filter: path => ![".git", "node_modules"].includes(basename(path))});
      assert.ok(!existsSync(join(copy, "node_modules")));
      const { compileDirectoryPlugin } = await import(entry);
      return await compileDirectoryPlugin(copy, "0.15.2") as Compiled;
    } finally { await rm(copy, { recursive: true, force: true }); }
  })();
}
const skip = process.env.REQUIRE_PASEO_COMPILER !== "1" && !existsSync(entry) && "Paseo compiler unavailable";

test("Paseo 0.15.2 compiles both surfaces from a dependency-free checkout", { skip }, async () => {
  {
    const result = await compile();
    assert.equal(result.manifest.id, "paseo-try");
    assert.ok(result.clientBundle?.length > 0);
    await verifyClientBundle(result.clientBundle);
    assert.ok(result.serverBundle?.length > 0);
    const { evaluateBundle } = await import(join(compiler, "bundle-evaluator.js"));
    assert.equal(typeof evaluateBundle(result.serverBundle), "function");
  }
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
