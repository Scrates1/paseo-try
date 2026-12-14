import type { PluginClientContext } from "@getpaseo/plugin/client";
import { bindClientLocale, errorText, messages, resolveMessage } from "./client/i18n.ts";
import { SettingsScreen } from "./client/settings-screen.tsx";
import { SidebarHeader } from "./client/sidebar-header.tsx";
import { TryScreen } from "./client/try-screen.tsx";
import { tryCleanupRpc } from "./shared/contracts.ts";

let nonceSeq = 0;
const nextNonce = () => `${Date.now()}:${++nonceSeq}`;

export default function contribute(client: PluginClientContext) {
  const unbindLocale = bindClientLocale(client.i18n);
  const m = messages.message;
  let cleanups: (() => void | Promise<void>)[];
  try {
    cleanups = [
      client.addScreen({ id: "try", title: m("title"), Component: TryScreen }),
      client.addSidebarHeaderItem({ id: "launcher", title: m("title"), Component: SidebarHeader }),
      client.addSettingsScreen({ id: "settings", title: m("settings"), icon: "Settings", Component: SettingsScreen }),
      client.addCommandCenterItem({ id: "open", context: "global", title: m("search"), icon: "Zap",
        onSelect: ctx => ctx.openScreen({screenId: "try"}) }),
      client.addCommandCenterItem({ id: "graduate", context: "workspace", title: m("graduate"), icon: "GraduationCap",
        onSelect: ctx => ctx.openScreen({ screenId: "try", params: { graduatePath: ctx.workspace.directory, commandNonce: nextNonce() } }) }),
      client.addCommandCenterItem({ id: "stow", context: "workspace", title: m("stow"), icon: "Archive",
        onSelect: async ctx => {
          const res = await ctx.rpc(tryCleanupRpc, { targetPaths: [ctx.workspace.directory], mode: "stow" });
          if (res.blocked.length) throw new Error(res.blocked.map(b => errorText(b.code, k => resolveMessage(client.i18n, k))).join("\n"));
        } }),
      client.addSlashCommand({ name: "try", context: "workspace", description: m("search"), argumentHint: m("search"),
        onSubmit: (ctx: Pick<PluginClientContext, "openScreen"> & { args: string; workspace?: { hostId?: string; ref?: { hostId?: string } } }) => {
          const hostId = ctx.workspace?.hostId ?? ctx.workspace?.ref?.hostId ?? "";
          return ctx.openScreen({
            screenId: "try",
            params: { q: ctx.args, queryNonce: nextNonce(), hostId },
          });
        } }),
    ];
  } catch (error) {
    unbindLocale();
    throw error;
  }
  return async () => {
    try {
      for (const remove of cleanups.slice().reverse()) await remove();
    } finally {
      unbindLocale();
    }
  };
}
