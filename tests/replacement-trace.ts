import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AsyncLockRegistry, LifecycleService } from "../shared/try-core/index.ts";
import { DeferredGraduateScheduler } from "../server/deferred-graduate-scheduler.ts";
import { readStateFile, writeStateFileAtomic } from "../server/deferred-graduate-store.ts";
import { FakeHost, MemoryFs, FakeGit } from "./fakes.ts";

const root = await mkdtemp(join(tmpdir(), "replacement-"));
const statePath = join(root, "state.json");
const sourcePath = "/tries/demo";
const fs = new MemoryFs();
fs.addDir(sourcePath);
fs.addDir("/code");
const git = new FakeGit(fs);
const host = new FakeHost();
const roots = { triesRoot: "/tries", codeRoot: "/code", trashRoot: "/trash" };
const lifecycle = new LifecycleService({ fs, git, host }, roots);
const lines: string[] = [];
let paused = false;
let retired = false;
let mode = "";
let scheduler = start();

async function record(phase: string, action?: string) {
  const memory = phase === "down" ? "none" : scheduler.getObservedStatus(sourcePath);
  const disk = (await readStateFile(statePath)).intents[0]?.status ?? "none";
  lines.push(JSON.stringify({ action, state: { phase, memory, disk, paused, retired } }));
}

function start(rawReader = false): DeferredGraduateScheduler {
  return new DeferredGraduateScheduler({
    readState: rawReader ? async path => JSON.parse(await readFile(path, "utf8")) : undefined,
    fs, statePath, pollIntervalMs: 0, locks: new AsyncLockRegistry(), stowFenceLocks: new AsyncLockRegistry(),
    getRuntime: async () => ({ fs, git, host, lifecycle, ...roots }),
    writeState: async (path, data) => {
      await writeStateFileAtomic(path, data);
      if (path !== statePath || !mode) return;
      const scenario = mode;
      mode = "";
      paused = retired = false;
      await record("pending", "Prepare");
      if (scenario === "pause" || scenario === "invalidate") {
        scheduler.onTerminalCreateBefore({ cwd: sourcePath });
        paused = true;
        await record("pending", "Pause");
      }
      if (scenario === "invalidate") {
        scheduler.onManualMutationCommitted({ kind: "hard_delete", sourcePath: "/code/original" });
        retired = true;
        await record("pending", "Invalidate");
      }
      if (scenario === "crash") scheduler.close();
    },
  });
}

async function restart() {
  scheduler.close();
  await scheduler.flushPersistence();
  await record("down", "Crash");
  scheduler = start(true);
  await scheduler.reconcileOnStartup();
  await record("idle", "Recover");
}

try {
  await scheduler.schedule({ sourcePath, targetName: "original" });
  await record("idle");
  mode = "invalidate";
  await assert.rejects(scheduler.schedule({ sourcePath, targetName: "second" }), { code: "ERR_CONCURRENT_HOST_CHANGE" });
  await record("rejected", "Reject");
  await restart();
  await scheduler.schedule({ sourcePath, targetName: "third" });
  retired = paused = false;
  await record("idle", "Schedule");
  mode = "pause";
  await scheduler.schedule({ sourcePath, targetName: "fourth" });
  await record("accepted", "Commit");
  await restart();
  mode = "accept";
  await scheduler.schedule({ sourcePath, targetName: "fifth" });
  await record("accepted", "Commit");
  await restart();
  mode = "crash";
  await assert.rejects(scheduler.schedule({ sourcePath, targetName: "sixth" }));
  await restart();
  await writeFile(process.env.SPEC_GUARD_TRACE_PATH!, lines.join("\n") + "\n");
} finally {
  scheduler.close();
  await scheduler.flushPersistence();
  await rm(root, { recursive: true, force: true });
}
