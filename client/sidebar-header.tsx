import { useState } from "react";
import { View, Text } from "react-native";
import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Button, useSubmission } from "./controls.tsx";
import { useCatalog, useTryRpc, type Intent } from "./use-try-rpc.ts";
import { errorText, useText } from "./i18n.ts";

export function SidebarHeader(props: PluginSidebarItemProps) {
  const data = useCatalog("", "all", 6)?.data;
  const { t } = useText();
  const badge = data ? (data.idleCandidateCount ? "🧹 " + data.idleCandidateCount : t("active") + " " + data.stats.activeTryWorkspaces) : "";
  return <SidebarRow icon="Zap" label={["Try", badge].filter(Boolean).join(" · ")} active={props.currentScreen?.screenId === "try"}
    onPress={() => props.openScreen({ screenId: "try" })} trailing={<Button colors={props.theme.colors} label={t("quick")}
      onPress={event => { event?.stopPropagation?.(); props.openPopover(TryQuickPopover); }} />} />;
}

export function TryQuickPopover(props: PluginPopoverProps) {
  const [query, setQuery] = useState("");
  const { t } = useText(), toast = useToast();
  const reply = useCatalog(query, "all", 6);
  const { executeIntent } = useTryRpc(), { submit, busy } = useSubmission();
  const colors = props.theme.colors;
  const run = (intent: Intent) => submit(async isMounted => {
    const res = await executeIntent(intent);
    if (!isMounted()) return;
    if (res.warning) toast.show(errorText(res.warning, t));
    props.close();
    props.openScreen({ screenId: "try", params: { jumpWorkspaceId: res.workspaceId,
      ...(res.agentId ? { jumpAgentId: res.agentId } : {}), jumpNonce: String(Date.now()) } });
  });
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 6, padding: 12 }}>
    <TextInput autoFocus value={query} onChangeText={setQuery} style={{ color: colors.foreground }}
      accessibilityLabel={t("search")} placeholder={t("search")} />
    {!!reply?.error && <Text style={{color: colors.statusDanger}}>{errorText(reply.error, t)}</Text>}
    {reply?.data?.entries.map(({ item }) => <Button key={item.id} colors={colors} disabled={busy}
      label={item.basename} onPress={() => run({ action: "open", targetPath: item.realPath })} />)}
    <View><Button colors={colors} disabled={busy} label={t("create")} onPress={() => run({ action: "create", query })} /></View>
  </ScrollView>;
}
