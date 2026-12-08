import { useState } from "react";
import { Text } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Button, navigate, useSubmission } from "./controls.tsx";
import { errorText, useText } from "./i18n.ts";
import { useTryRpc } from "./use-try-rpc.ts";

export function GraduateModal({ sourcePath, codeRoot, screen, close, refresh }: {
  sourcePath: string; codeRoot: string; screen: PluginScreenProps; close(): void; refresh(sourcePath: string): void;
}) {
  const { t } = useText(), toast = useToast(), { graduate } = useTryRpc();
  const entryPath = sourcePath.replace(/\/+$/, "");
  const [name, setName] = useState((entryPath.split("/").pop() ?? "").replace(/^\d{4}-\d\d-\d\d-/, ""));
  const { busy, submit } = useSubmission(), colors = screen.theme.colors;
  return <Modal open title={t("graduate")} onOpenChange={open => { if (!open && !busy) close(); }}>
    <Modal.Content>
      <TextInput accessibilityLabel={t("targetName")} autoFocus value={name} onChangeText={setName} style={{ color: colors.foreground }} />
      <Text selectable style={{ color: colors.foregroundMuted }}>{sourcePath} → {codeRoot.replace(/\/$/, "")}/{name}</Text>
      <Button colors={colors} disabled={busy || !name.trim()} label={t("graduate")} onPress={() => submit(async isMounted => {
        const res = await graduate({ sourcePath, targetName: name.trim() });
        if (!isMounted()) return;
        for (const warning of [res.symlinkWarning, res.openWarning]) if (warning) toast.show(errorText(warning, t), { variant: "warning" });
        refresh(entryPath); close();
        if (res.workspaceId) navigate(screen.navigation, screen.host.id, res.workspaceId, null, () => toast.show(t("noNav")));
      })} />
    </Modal.Content>
  </Modal>;
}
