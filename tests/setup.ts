import { registerHooks } from "node:module";
import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

export const runtimeApp = process.env.PASEO_RUNTIME_APP ?? join(homedir(), ".local/share/paseo-runtime/app");
const runtimeParent = pathToFileURL(join(runtimeApp, "package.json")).href;
const sharedPackages = new Set(["zod", "@getpaseo/plugin", "@getpaseo/plugin/server", "@getpaseo/plugin/client"]);
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier, sharedPackages.has(specifier) ? { ...context, parentURL: runtimeParent } : context);
} });
