import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text } from "react-native";
import type { PluginHostProps, PluginScreenProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useText, errorText } from "./i18n.ts";

export type Colors = PluginHostProps["theme"]["colors"];
export const row = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 } as const;
export function Button({ label, onPress, colors, selected, disabled }: {
  label: string; onPress(event?: { stopPropagation?(): void }): void; colors: Colors; selected?: boolean; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
    accessibilityState={{ selected, disabled }} onPress={onPress} style={{ backgroundColor: selected ? colors.accent : colors.surface2,
      opacity: disabled ? 0.5 : 1, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 7 }}>
    <Text style={{ color: selected ? colors.accentForeground : colors.foreground }}>{label}</Text>
  </Pressable>;
}

export function useSubmission() {
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const isMounted = () => mountedRef.current;
  const submittingRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast(), { t } = useText();
  async function submit(work: (isMounted: () => boolean) => Promise<void>) {
    if (submittingRef.current || !isMounted()) return;
    submittingRef.current = true;
    setBusy(true);
    try {
      await work(isMounted);
    } catch (error) {
      if (isMounted()) toast.show(errorText(error, t), { variant: "error" });
    } finally {
      submittingRef.current = false;
      if (isMounted()) setBusy(false);
    }
  }
  // Synchronous view of an in-flight submission, before the busy state re-renders.
  const isSubmitting = () => submittingRef.current;
  return { busy, submit, isMounted, isSubmitting };
}

export function navigate(
  navigation: PluginScreenProps["navigation"],
  target: {
    readonly serverId?: string | null;
    readonly workspaceId?: string | null;
    readonly agentId?: string | null;
  },
  fallback: () => void,
): void {
  if (!navigation) return fallback();
  const focus = navigation.supportsFocusHost ? { focusHost: true } : {};
  const srv = target.serverId ? { serverId: target.serverId } : {};
  if (target.agentId) navigation.openAgent({ agentId: target.agentId, ...srv, ...focus });
  else if (target.workspaceId) navigation.openWorkspace({ workspaceId: target.workspaceId, ...srv, ...focus });
  else fallback();
}
