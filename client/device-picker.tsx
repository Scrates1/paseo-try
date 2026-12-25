import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { Button, row, type Colors } from "./controls.tsx";
import { useText } from "./i18n.ts";
import type { DeviceHost } from "./remote-host.ts";
import type { TargetReadinessStatus } from "./try-screen-state.ts";

export interface DevicePickerProps {
  readonly hosts: readonly DeviceHost[];
  readonly targetHost: DeviceHost | null;
  readonly targetStatus: TargetReadinessStatus;
  readonly targetReasonDetail?: string | null;
  readonly defaultHostId: string | null;
  readonly unsupportedHostIds?: ReadonlySet<string>;
  readonly colors: Colors;
  readonly compact: boolean;
  readonly presentation?: "modal" | "inline";
  readonly disabled?: boolean;
  readonly onSelectHost: (serverId: string) => void;
  readonly onPinDefault?: (serverId: string) => void;
}

function targetStatusMessage(
  status: TargetReadinessStatus,
  targetHost: DeviceHost | null,
  detail: string | null | undefined,
  t: ReturnType<typeof useText>["t"],
): string | null {
  if (status === "ready") return null;
  if (status === "settings_loading") return t("settingsTargetLoadingHint");
  if (status === "settings_error" || status === "settings_invalid") {
    return detail ? `${t("settingsTargetErrorHint")} (${detail})` : t("settingsTargetErrorHint");
  }
  if (status === "host_unknown") return t("remoteUnknown");
  return targetHost?.status === "connecting" ? t("remoteConnecting") : t("remoteOffline");
}

function DeviceListRows({
  hosts,
  targetHost,
  defaultHostId,
  colors,
  disabled,
  onChoose,
  onPinDefault,
}: {
  readonly hosts: readonly DeviceHost[];
  readonly targetHost: DeviceHost | null;
  readonly defaultHostId: string | null;
  readonly colors: Colors;
  readonly disabled?: boolean;
  readonly onChoose: (serverId: string) => void;
  readonly onPinDefault?: (serverId: string) => void;
}) {
  const { t } = useText();
  return (
    <View style={{ gap: 6 }}>
      {hosts.map(item => {
        const isOnline = item.isLocal || item.status === "online";
        const isSelected = targetHost !== null && item.serverId === targetHost.serverId;
        const isDefault = defaultHostId !== null && defaultHostId === item.serverId;
        const statusTag = isOnline ? "" : item.status === "connecting" ? ` · ${t("connecting")}` : ` · ${t("offline")}`;
        const defaultTag = isDefault ? ` · ${t("defaultBadge")}` : "";
        const label = `${item.label}${defaultTag}${statusTag}`;
        return (
          <View key={item.serverId} style={{ ...row, flexWrap: "nowrap" }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityState={{ selected: isSelected, disabled: Boolean(disabled || !isOnline) }}
              disabled={disabled || !isOnline}
              onPress={() => onChoose(item.serverId)}
              style={{
                flex: 1,
                minHeight: 44,
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: 8,
                backgroundColor: isSelected ? colors.accent : colors.surface2,
                opacity: disabled || !isOnline ? 0.5 : 1,
              }}
            >
              <Text style={{ color: isSelected ? colors.accentForeground : colors.foreground }}>{label}</Text>
            </Pressable>
            {onPinDefault && isOnline && !isDefault && (
              <Button
                colors={colors}
                disabled={disabled}
                label={t("setDefault")}
                onPress={() => onPinDefault(item.serverId)}
              />
            )}
          </View>
        );
      })}
    </View>
  );
}

function derivePickerDisplay(
  props: Pick<DevicePickerProps, "hosts" | "targetHost" | "targetStatus" | "targetReasonDetail" | "defaultHostId" | "unsupportedHostIds">,
  t: ReturnType<typeof useText>["t"],
) {
  const { hosts, targetHost, targetStatus, targetReasonDetail, defaultHostId, unsupportedHostIds } = props;
  const hidden = targetStatus === "ready" && hosts.length <= 1 && targetHost?.isLocal === true && defaultHostId === targetHost.serverId;
  const displayHosts = targetHost && !hosts.some(h => h.serverId === targetHost.serverId) ? [targetHost, ...hosts] : hosts;
  const localHost = hosts.find(h => h.isLocal) ?? null;
  const isTargetDefault = targetHost !== null && defaultHostId !== null && defaultHostId === targetHost.serverId;
  const targetOffline = targetHost !== null && !targetHost.isLocal && targetHost.status !== "online";
  const targetUnsupported = targetHost !== null && unsupportedHostIds?.has(targetHost.serverId) === true;
  const unreadyLabel = targetStatus === "settings_loading" ? t("targetSettingsLoading") : t("targetSettingsUnavailable");
  const triggerText = targetHost ? `${targetHost.label}${targetOffline ? ` · ${t("offline")}` : ""} ▾` : `${unreadyLabel} ▾`;
  const triggerA11y = targetHost
    ? `${t("targetDevice")}: ${targetHost.label}${isTargetDefault ? ` (${t("defaultBadge")})` : ""}`
    : `${t("targetDevice")}: ${unreadyLabel}`;
  const statusReason = targetStatusMessage(targetStatus, targetHost, targetReasonDetail, t);
  const showQuickRecover = targetStatus !== "ready" && localHost !== null;
  return { hidden, displayHosts, localHost, isTargetDefault, targetUnsupported, triggerText, triggerA11y, statusReason, showQuickRecover };
}

function DevicePickerOverlay(props: {
  readonly open: boolean;
  readonly presentation: "modal" | "inline";
  readonly title: string;
  readonly cancelLabel: string;
  readonly compact: boolean | undefined;
  readonly colors: DevicePickerProps["colors"];
  readonly disabled: boolean | undefined;
  readonly displayHosts: readonly DeviceHost[];
  readonly targetHost: DeviceHost | null;
  readonly defaultHostId: string | null;
  readonly onClose: () => void;
  readonly onChoose: (serverId: string) => void;
  readonly onPinDefault: ((serverId: string) => void) | undefined;
}) {
  if (!props.open) return null;
  if (props.presentation === "modal") {
    return (
      <Modal title={props.title} open onOpenChange={nextOpen => { if (!nextOpen) props.onClose(); }}>
        <Modal.Content>
          <ScrollView style={{ maxHeight: props.compact ? 260 : 320 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 6 }}>
            <DeviceListRows
              hosts={props.displayHosts} targetHost={props.targetHost} defaultHostId={props.defaultHostId}
              colors={props.colors} disabled={props.disabled} onChoose={props.onChoose} onPinDefault={props.onPinDefault}
            />
          </ScrollView>
        </Modal.Content>
      </Modal>
    );
  }
  return (
    <View style={{ padding: 8, gap: 6, backgroundColor: props.colors.surface1, borderColor: props.colors.border, borderWidth: 1, borderRadius: 8 }}>
      <ScrollView style={{ maxHeight: 170 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 6 }}>
        <DeviceListRows
          hosts={props.displayHosts} targetHost={props.targetHost} defaultHostId={props.defaultHostId}
          colors={props.colors} disabled={props.disabled} onChoose={props.onChoose} onPinDefault={props.onPinDefault}
        />
      </ScrollView>
      <View style={row}>
        <Button colors={props.colors} label={props.cancelLabel} onPress={props.onClose} />
      </View>
    </View>
  );
}

/**
 * Single compact device selector (`[device ▾]`) that opens a scrollable device list and
 * default-pinning controls without permanently filling the 400px quick popover with host buttons.
 * Hidden when only the single local host exists.
 */
export function DevicePicker(props: DevicePickerProps) {
  const { targetHost, targetStatus, defaultHostId, colors, compact, presentation = "modal", disabled, onSelectHost, onPinDefault } = props;
  const { t } = useText();
  const [open, setOpen] = useState(false);
  const view = derivePickerDisplay(props, t);
  if (view.hidden) return null;

  function chooseHost(serverId: string) {
    setOpen(false);
    onSelectHost(serverId);
  }

  function pinHost(serverId: string) {
    setOpen(false);
    onPinDefault?.(serverId);
  }

  return (
    <View style={{ gap: compact ? 4 : 6 }}>
      <View style={row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={view.triggerA11y}
          accessibilityState={{ expanded: open, disabled: Boolean(disabled) }}
          disabled={disabled}
          onPress={() => setOpen(prev => !prev)}
          style={{
            minHeight: compact ? 36 : 40, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 7,
            backgroundColor: colors.surface2, borderColor: colors.border, borderWidth: 1, opacity: disabled ? 0.5 : 1,
          }}
        >
          <Text style={{ color: colors.foreground }}>{view.triggerText}</Text>
        </Pressable>
        {view.isTargetDefault && (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("defaultBadge")}</Text>
        )}
        {view.showQuickRecover && view.localHost && (
          <Button
            colors={colors} disabled={disabled} label={`${t("useDevice")} ${view.localHost.label}`}
            onPress={() => chooseHost(view.localHost!.serverId)}
          />
        )}
      </View>
      {view.statusReason && (
        <Text style={{ color: targetStatus === "settings_loading" ? colors.statusWarning : colors.statusDanger }}>
          {view.statusReason}
        </Text>
      )}
      {view.targetUnsupported && <Text style={{ color: colors.statusWarning }}>{t("remoteUnsupported")}</Text>}
      <DevicePickerOverlay
        open={open} presentation={presentation} title={t("targetDevice")} cancelLabel={t("cancel")}
        compact={compact} colors={colors} disabled={disabled} displayHosts={view.displayHosts}
        targetHost={targetHost} defaultHostId={defaultHostId} onClose={() => setOpen(false)}
        onChoose={chooseHost} onPinDefault={onPinDefault ? pinHost : undefined}
      />
    </View>
  );
}
