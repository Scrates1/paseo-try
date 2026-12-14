import { Text, View } from "react-native";
import { Button, row, type Colors } from "./controls.tsx";
import { errorText, useText } from "./i18n.ts";
import type { OtherHostGroup } from "./use-multi-host-catalog.ts";

export interface OtherDevicesSectionProps {
  readonly groups: readonly OtherHostGroup[];
  readonly colors: Colors;
  readonly busy: boolean;
  readonly onOpen: (hostId: string, targetPath: string, spawnAgent: boolean) => void;
  readonly onWorktree?: (hostId: string, repoName: string) => void;
}

/**
 * Independent non-target device results. Never participates in keyboard cursor or Enter;
 * entries can only be opened explicitly on their owning device.
 */
export function OtherDevicesSection({ groups, colors, busy, onOpen, onWorktree }: OtherDevicesSectionProps) {
  const { t } = useText();
  const visible = groups.filter(group => group.status !== "ready" || group.entries.length > 0);
  if (visible.length === 0) return null;

  return (
    <View style={{ gap: 6, paddingTop: 6 }}>
      <Text style={{ color: colors.foregroundMuted, fontWeight: "bold" }}>{t("otherDevices")}</Text>
      {visible.map(group => (
        <View
          key={group.host.serverId}
          style={{ padding: 8, gap: 6, backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 8 }}
        >
          <Text style={{ color: colors.foreground, fontWeight: "bold" }}>{group.host.label}</Text>
          {!group.host.isLocal && <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("remoteScopeHint")}</Text>}
          {group.status === "loading" && <Text style={{ color: colors.foregroundMuted }}>{t("loading")}</Text>}
          {group.status === "error" && (
            <Text style={{ color: colors.statusDanger }}>{errorText(group.error ?? "ERR_UNKNOWN", t)}</Text>
          )}
          {group.status === "ready" &&
            group.entries.map(({ item }) => (
              <View key={item.id} style={{ ...row, paddingVertical: 2 }}>
                <Text style={{ color: colors.foreground, flex: 1 }}>
                  {item.tier === "try" ? "🧪 " : "📦 "}
                  {item.basename}
                </Text>
                <Button
                  colors={colors}
                  disabled={busy}
                  label={t("open")}
                  onPress={() => onOpen(group.host.serverId, item.realPath, false)}
                />
                <Button
                  colors={colors}
                  disabled={busy}
                  label={t("agent")}
                  onPress={() => onOpen(group.host.serverId, item.realPath, true)}
                />
                {item.isGitRepo && onWorktree && (
                  <Button
                    colors={colors}
                    disabled={busy}
                    label="🌿 Worktree"
                    onPress={() => onWorktree(group.host.serverId, item.displayName)}
                  />
                )}
              </View>
            ))}
        </View>
      ))}
    </View>
  );
}
