import { useRef, useState } from "react";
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
  const { busy, submit, isSubmitting, isMounted } = useSubmission(), colors = screen.theme.colors;
  const closedRef = useRef(false);
  const dismiss = () => { if (!isMounted() || closedRef.current) return; closedRef.current = true; close(); };
  function confirm() {
    if (!isMounted() || closedRef.current || busy || isSubmitting() || !name.trim()) return;
    return submit(async isMounted => {
      const res = await graduate({ sourcePath, targetName: name.trim() });
      if (!isMounted()) return;
      for (const warning of [res.symlinkWarning, res.openWarning]) if (warning) toast.show(errorText(warning, t), { variant: "warning" });
      refresh(entryPath); dismiss();
      if (res.workspaceId) navigate(screen.navigation, screen.host.id, res.workspaceId, null, () => toast.show(t("noNav")));
    });
  }
  return <Modal open title={t("graduate")} onOpenChange={open => { if (!open && !busy && !isSubmitting()) dismiss(); }}>
    <Modal.Content>
      <TextInput accessibilityLabel={t("targetName")} autoFocus value={name} onChangeText={val => { if (isMounted() && !closedRef.current) setName(val); }} returnKeyType="done"
        style={{ minHeight: 44, padding: 10, fontSize: 16, color: colors.foreground, backgroundColor: colors.surface1,
          borderColor: colors.border, borderWidth: 1, borderRadius: 8 }}
        onSubmitEditing={screen.layout.platform === "ios" ? confirm : undefined} />
      <Text selectable style={{ color: colors.foregroundMuted }}>{sourcePath} → {codeRoot.replace(/\/$/, "")}/{name}</Text>
      <Button colors={colors} disabled={busy || !name.trim()} label={t("graduate")} onPress={confirm} />
    </Modal.Content>
  </Modal>;
}
