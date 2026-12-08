import type { PluginClientContext } from "@getpaseo/plugin/client";
import { messages, errorText } from "./client/i18n.ts";
import { SettingsScreen } from "./client/settings-screen.tsx";
import { SidebarHeader } from "./client/sidebar-header.tsx";
import { TryScreen } from "./client/try-screen.tsx";
import { tryCleanupRpc } from "./shared/contracts.ts";

export default function contribute(client: PluginClientContext) {
  const m = messages.message;
  const cleanups = [
    client.addScreen({ id: "try", title: m("title"), Component: TryScreen }),
    client.addSidebarHeaderItem({ id: "launcher", title: m("title"), Component: SidebarHeader }),
    client.addSettingsScreen({ id: "settings", title: m("settings"), icon: "Settings", Component: SettingsScreen }),
    client.addCommandCenterItem({ id: "open", context: "global", title: m("search"), icon: "Zap",
      onSelect: ctx => ctx.openScreen({screenId: "try"}) }),
    client.addCommandCenterItem({ id: "graduate", context: "workspace", title: m("graduate"), icon: "GraduationCap",
      onSelect: ctx => ctx.openScreen({ screenId: "try", params: { graduatePath: ctx.workspace.directory, commandNonce: String(Date.now()) } }) }),
    client.addCommandCenterItem({ id: "stow", context: "workspace", title: m("stow"), icon: "Archive",
      onSelect: async ctx => {
        const res = await ctx.rpc(tryCleanupRpc, { targetPaths: [ctx.workspace.directory], mode: "stow" });
        if (res.blocked.length) throw new Error(res.blocked.map(b => errorText(b.code, k => client.i18n.t(messages, k))).join("\n"));
      } }),
  ];
  for (const context of ["workspace", "agent"] as const) {
    cleanups.push(client.addSlashCommand({ name: "try", context, description: m("search"), argumentHint: m("search"),
      onSubmit: (ctx: Pick<PluginClientContext, "openScreen"> & { args: string }) => ctx.openScreen({screenId: "try", params: {q: ctx.args, queryNonce: String(Date.now())}}) }));
  }
  return async () => { for (const remove of cleanups.slice().reverse()) await remove(); };
}
