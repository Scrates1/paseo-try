import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, cp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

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

test("Paseo 0.15.2 compiles both surfaces from a dependency-free checkout", {
  skip: process.env.REQUIRE_PASEO_COMPILER !== "1" && !existsSync(entry) && "Paseo compiler unavailable",
}, async () => {
  const copy = await mkdtemp(join(tmpdir(), "paseo-try-test-compiler-"));
  try {
    await cp(process.cwd(), copy, {recursive: true, filter: path => ![".git", "node_modules"].includes(basename(path))});
    assert.ok(!existsSync(join(copy, "node_modules")));
    const { compileDirectoryPlugin } = await import(entry);
    const result = await compileDirectoryPlugin(copy, "0.15.2");
    assert.equal(result.manifest.id, "paseo-try");
    assert.ok(result.clientBundle?.length > 0);
    await verifyClientBundle(result.clientBundle);
    assert.ok(result.serverBundle?.length > 0);
    const { evaluateBundle } = await import(join(compiler, "bundle-evaluator.js"));
    assert.equal(typeof evaluateBundle(result.serverBundle), "function");
  } finally { await rm(copy, { recursive: true, force: true }); }
});
