import { Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { Button, row } from "./controls.tsx";
import { CleanupModal } from "./cleanup-modal.tsx";
import { GraduateModal } from "./graduate-modal.tsx";
import { useText } from "./i18n.ts";
import type { Catalog, Item } from "./use-try-rpc.ts";

export interface TryModalsProps {
  readonly screen: PluginScreenProps;
  readonly entries: Catalog["entries"];
  readonly isLocalTarget: boolean;
  readonly isLiveGraduateModal: () => boolean;
  readonly settingsStatus: "loading" | "error" | "invalid" | "ready";
  readonly settingsError: string | null;
  readonly codeRoot: string | null;
  readonly cleanupDefaultMode: "trash" | "stow" | null;
  readonly graduatePath: string;
  readonly cleanItems: Item[];
  readonly renaming: Item | null;
  readonly renameValue: string;
  readonly expectedGradId: number;
  readonly expectedOverlayId: number;
  readonly busy: boolean;
  readonly isSubmitting: () => boolean;
  readonly fieldStyle: {
    readonly padding: number;
    readonly fontSize: number;
    readonly color: string;
    readonly backgroundColor: string;
    readonly borderColor: string;
    readonly borderWidth: number;
    readonly borderRadius: number;
  };
  readonly closeGraduate: () => void;
  readonly closeCleanup: () => void;
  readonly closeRename: () => void;
  readonly cancelLoadingOverlay: () => void;
  readonly onRefreshAfterMove: (path: string) => void;
  readonly onRefreshPreservingSelection: () => void;
  readonly onRefreshAfterCleanup: (paths: string[]) => void;
  readonly onChangeRename: (name: string) => void;
  readonly onSaveRename: () => void;
}

export function TryModals(props: TryModalsProps) {
  const { t } = useText();
  const colors = props.screen.theme.colors;
  const platform = props.screen.layout.platform;
  const ready = props.settingsStatus === "ready" && props.codeRoot !== null && props.cleanupDefaultMode !== null;
  const hasOverlay = Boolean(props.graduatePath || props.cleanItems.length || props.renaming);
  if (!hasOverlay) return null;

  return (
    <View>
      {props.isLocalTarget && props.graduatePath && ready ? (
        <GraduateModal
          key={`${props.expectedGradId}\n${props.graduatePath}`}
          screen={props.screen}
          sourcePath={props.graduatePath}
          codeRoot={props.codeRoot}
          entries={props.entries}
          isLiveModal={props.isLiveGraduateModal}
          close={props.closeGraduate}
          refresh={props.onRefreshAfterMove}
          refreshPreservingSelection={props.onRefreshPreservingSelection}
        />
      ) : null}
      {props.cleanItems.length && ready ? (
        <CleanupModal
          key={String(props.expectedOverlayId)}
          items={props.cleanItems}
          colors={colors}
          defaultMode={props.cleanupDefaultMode}
          close={props.closeCleanup}
          refresh={props.onRefreshAfterCleanup}
        />
      ) : null}
      {(props.graduatePath || props.cleanItems.length > 0) && !ready && (
        <View style={row}>
          <Text style={{ color: colors.foreground }}>
            {props.settingsStatus === "loading" ? t("loading") : props.settingsError ?? t("ERR_UNKNOWN")}
          </Text>
          <Button colors={colors} label={t("cancel")} onPress={props.cancelLoadingOverlay} />
        </View>
      )}
      {props.renaming && (
        <Modal
          key={String(props.expectedOverlayId)}
          title={t("rename")}
          open
          onOpenChange={open => {
            if (!open && !props.busy && !props.isSubmitting()) props.closeRename();
          }}
        >
          <Modal.Content>
            <TextInput
              autoFocus
              value={props.renameValue}
              accessibilityLabel={t("targetName")}
              returnKeyType="done"
              style={{ ...props.fieldStyle, fontSize: 16, minHeight: 44 }}
              onChangeText={props.onChangeRename}
              onSubmitEditing={platform === "ios" ? props.onSaveRename : undefined}
            />
            <Button
              colors={colors}
              label={t("save")}
              disabled={props.busy || !props.renameValue.trim()}
              onPress={props.onSaveRename}
            />
          </Modal.Content>
        </Modal>
      )}
    </View>
  );
}
