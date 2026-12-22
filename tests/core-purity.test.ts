import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { builtinModules, isBuiltin } from "node:module";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const CORE_DIR = join(REPO_ROOT, "shared", "try-core");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const SPECIFIER_PATTERNS: readonly RegExp[] = [
  /\bimport\s+(?:type\s+)?[^'"`;]*?\sfrom\s*["'`]([^"'`]+)["'`]/g,
  /\bexport\s+(?:type\s+)?[^'"`;]*?\sfrom\s*["'`]([^"'`]+)["'`]/g,
  /\bimport\s*["'`]([^"'`]+)["'`]/g,
  /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
];

function extractSpecifiers(source: string): string[] {
  const out: string[] = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) if (match[1] !== undefined) out.push(match[1]);
  }
  return out;
}

const BUILTIN_SET = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));

function classifySpecifierViolation(spec: string, fileLabel: string): string | null {
  const bare = spec.replace(/^node:/, "").split("/")[0] ?? spec;
  if (spec.startsWith("node:") || isBuiltin(spec) || BUILTIN_SET.has(bare)) {
    return `${fileLabel}: builtin import ${spec}`;
  }
  if (spec.startsWith("@getpaseo")) return `${fileLabel}: Paseo SDK import ${spec}`;
  if (/^react(?:$|[-/])/.test(spec)) return `${fileLabel}: React import ${spec}`;
  if (!spec.startsWith("./")) return `${fileLabel}: non-local import ${spec}`;
  if (spec.split("/").includes("..")) return `${fileLabel}: parent traversal import ${spec}`;
  if (!spec.endsWith(".ts")) return `${fileLabel}: import without .ts extension ${spec}`;
  return null;
}

/** Returns every purity violation of one core source file. */
export function purityViolations(source: string, fileLabel: string): string[] {
  const violations: string[] = [];
  if (/\/\/\/\s*<reference/.test(source)) violations.push(`${fileLabel}: triple-slash reference`);
  if (/\brequire\s*\(/.test(source)) violations.push(`${fileLabel}: require() call`);
  for (const spec of extractSpecifiers(source)) {
    const issue = classifySpecifierViolation(spec, fileLabel);
    if (issue !== null) violations.push(issue);
  }
  return violations;
}

describe("core purity (shared/try-core)", () => {
  it("detector catches every forbidden pattern (negative control)", () => {
    const bad = [
      'import { readFile } from "node:fs";',
      'import path from "path";',
      'import * as os from "os";',
      'import { x } from "fs/promises";',
      'const cp = require("child_process");',
      '/// <reference types="node" />',
      'import { definePlugin } from "@getpaseo/plugin";',
      'import React from "react";',
      'import { View } from "react-native";',
      'export { a } from "../server/x.ts";',
      'import { a } from "./../contracts.ts";',
      'const m = await import("node:crypto");',
      'import "./side-effect";',
    ];
    for (const line of bad) {
      assert.ok(purityViolations(line, "fixture").length > 0, `expected violation for: ${line}`);
    }
    assert.deepEqual(purityViolations('import { a } from "./ok.ts";\nexport * from "./b.ts";', "fixture"), []);
  });

  it("every core file has zero builtin / node:* / @getpaseo / react / require / reference", () => {
    const files = walk(CORE_DIR).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
    assert.ok(files.length >= 10, `expected core files, found ${files.length}`);
    const expected = [
      "auto-stow.ts",
      "catalog-service.ts",
      "guards.ts",
      "index.ts",
      "intent-parser.ts",
      "lifecycle-service.ts",
      "naming.ts",
      "posix-path.ts",
      "scorer.ts",
      "types.ts",
    ];
    const names = files.map((f) => relative(CORE_DIR, f)).sort();
    for (const name of expected) assert.ok(names.includes(name), `missing core file ${name}`);
    const violations = files.flatMap((f) => purityViolations(readFileSync(f, "utf8"), relative(REPO_ROOT, f)));
    assert.deepEqual(violations, []);
  });

  it("tracked repository files contain zero personal absolute paths", () => {
    let files: string[];
    try {
      files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split("\n")
        .filter((f) => f.length > 0)
        .map((f) => join(REPO_ROOT, f));
    } catch {
      files = walk(REPO_ROOT).filter((f) => !f.includes(`${join(REPO_ROOT, ".git")}`) && !f.includes("node_modules"));
    }
    assert.ok(files.length > 0);
    const patterns: RegExp[] = [
      new RegExp(["", "home", "[A-Za-z0-9._-]+", ""].join("\\/")),
      new RegExp(["", "Users", "[A-Za-z0-9._-]+", ""].join("\\/")),
      /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/,
    ];
    const home = homedir();
    const offenders: string[] = [];
    for (const file of files) {
      if (!existsSync(file)) continue;
      const text = readFileSync(file, "utf8");
      if (patterns.some((p) => p.test(text)) || (home.length > 1 && text.includes(home))) {
        offenders.push(relative(REPO_ROOT, file));
      }
    }
    assert.deepEqual(offenders, []);
  });

  it("repository ships without node_modules or package-lock.json", () => {
    assert.equal(existsSync(join(REPO_ROOT, "node_modules")), false);
    assert.equal(existsSync(join(REPO_ROOT, "package-lock.json")), false);
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      type?: string;
      scripts?: Record<string, string>;
    };
    assert.equal(pkg.type, "module");
    assert.equal(pkg.scripts?.test, "node --experimental-strip-types --test tests/*.test.ts");
  });
});
