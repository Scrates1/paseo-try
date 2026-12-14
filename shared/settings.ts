import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const trySettings = defineSettings({
  id: "try",
  scope: "host",
  version: 1,
  schema: z.object({
    triesRoot: z.string().min(1).default("~/src/tries"),
    codeRoot: z.string().min(1).default("~/documents/code"),
    extraCodeRoots: z.array(z.string().min(1)).default([]),
    trashRoot: z.string().default(""),
    autoGitInit: z.boolean().default(true),
    leaveSymlinkOnGraduate: z.boolean().default(true),
    shiftEnterAgentProfile: z.string().min(1).default("auto"),
    autoArchiveEnabled: z.boolean().default(true),
    autoArchiveIdleHours: z.number().int().min(1).max(720).default(12),
    cleanupDefaultMode: z.enum(["stow", "trash"]).default("trash"),
    defaultTargetHostId: z.string().default(""),
  }),
});
