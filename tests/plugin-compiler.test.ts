import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, cp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

const app = process.env.PASEO_RUNTIME_APP ?? join(homedir(), ".local/share/paseo-runtime/app");
const compiler = join(app, "node_modules/@getpaseo/server/dist/server/server/plugins");
const entry = join(compiler, "compiler.js");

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
    assert.match(result.clientBundle, /addSidebarHeaderItem/);
    assert.match(result.clientBundle, /addScreen/);
    assert.ok(result.serverBundle?.length > 0);
    const { evaluateBundle } = await import(join(compiler, "bundle-evaluator.js"));
    assert.equal(typeof evaluateBundle(result.serverBundle), "function");
  } finally { await rm(copy, { recursive: true, force: true }); }
});
