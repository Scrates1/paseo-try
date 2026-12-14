import { Text, View, type TextInput as NativeInput } from "react-native";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { Button, row, type Colors } from "./controls.tsx";
import { useText } from "./i18n.ts";
import type { InputKeyEvent } from "./use-host-executor.ts";
import type { Catalog, Tier } from "./use-try-rpc.ts";

export interface TryToolbarProps {
  readonly inputRef: { current: NativeInput | null };
  readonly webNodeRef: { current: EventTarget | null };
  readonly platform: string;
  readonly compact: boolean;
  readonly query: string;
  readonly tier: Tier;
  readonly agentMode: boolean;
  readonly isLocalTarget: boolean;
  readonly targetOffline: boolean;
  readonly busy: boolean;
  readonly selectionCount: number;
  readonly scope: "full_disk" | "registered_only" | "unready";
  readonly remotePartialError?: boolean;
  readonly stats: Catalog["stats"] | null;
  readonly idleCandidateCount: number;
  readonly colors: Colors;
  readonly fieldStyle: {
    readonly padding: number;
    readonly fontSize: number;
    readonly color: string;
    readonly backgroundColor: string;
    readonly borderColor: string;
    readonly borderWidth: number;
    readonly borderRadius: number;
  };
  readonly onSearch: (value: string) => void;
  readonly onKeyPress: (event: InputKeyEvent, prevent: () => void) => void;
  readonly onSubmit: () => void;
  readonly onSelectTier: (tier: Tier) => void;
  readonly onToggleAgentMode: () => void;
  readonly onCreate: () => void;
  readonly onBatchCleanup: () => void;
  readonly onClearSelection: () => void;
  readonly onSweep: () => void;
}

export function TryToolbar(props: TryToolbarProps) {
  const { t } = useText();
  const { colors, platform } = props;

  return (
    <View style={{ gap: 8 }}>
      <View style={{ ...row, flexWrap: "nowrap" }}>
        <TextInput
          ref={props.inputRef}
          autoFocus={!props.compact}
          value={props.query}
          placeholder={t("search")}
          accessibilityLabel={t("search")}
          placeholderTextColor={colors.foregroundMuted}
          onChangeText={props.onSearch}
          returnKeyType="go"
          blurOnSubmit={platform === "web" ? false : undefined}
          submitBehavior={platform === "web" ? "submit" : undefined}
          onSubmitEditing={platform === "ios" ? props.onSubmit : undefined}
          style={{ ...props.fieldStyle, flex: 1 }}
          onKeyPress={event => {
            if (!props.webNodeRef.current) props.onKeyPress(event.nativeEvent, () => event.preventDefault());
          }}
        />
        <Button colors={colors} disabled={props.busy || props.targetOffline} label={t("go")} onPress={props.onSubmit} />
      </View>
      <View style={row}>
        {(["all", "try", "code"] as const).map(value => (
          <Button
            key={value}
            colors={colors}
            selected={props.tier === value}
            label={t(value)}
            onPress={() => props.onSelectTier(value)}
          />
        ))}
        <Button colors={colors} selected={props.agentMode} label={t("agentMode")} onPress={props.onToggleAgentMode} />
        <Button colors={colors} disabled={props.busy || props.targetOffline} label={t("create")} onPress={props.onCreate} />
        {props.isLocalTarget && props.selectionCount > 0 && (
          <View style={row}>
            <Button colors={colors} label={t("batch") + " · " + props.selectionCount} onPress={props.onBatchCleanup} />
            <Button colors={colors} label={t("clearSelection")} onPress={props.onClearSelection} />
          </View>
        )}
      </View>
      {props.scope === "registered_only" && (
        <Text style={{ color: props.remotePartialError ? colors.statusWarning : colors.foregroundMuted }}>
          {props.remotePartialError
            ? `${t("ERR_OBSERVATION_INCOMPLETE")} · ${t("remoteScopeHint")}`
            : `${t("remoteScopeHint")} · ${t("remoteManagementHint")}`}
        </Text>
      )}
      {props.stats && (
        <Text style={{ color: colors.foregroundMuted }}>
          {t("try")} {props.stats.totalTries} · {t("code")} {props.stats.totalCode} · {t("active")} {props.stats.activeTryWorkspaces}
        </Text>
      )}
      {props.isLocalTarget && props.idleCandidateCount > 0 && (
        <View>
          <Button
            colors={colors}
            selected
            label={t("sweep") + " · " + props.idleCandidateCount}
            disabled={props.busy}
            onPress={props.onSweep}
          />
          <Text style={{ color: colors.foregroundMuted }}>{t("stowHint")}</Text>
        </View>
      )}
    </View>
  );
}
