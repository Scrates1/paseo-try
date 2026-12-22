import { Text, View, type ScrollView as NativeScroll } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Button, row, type Colors } from "./controls.tsx";
import { CatalogRow } from "./catalog-row.tsx";
import { errorText, useText } from "./i18n.ts";
import { OtherDevicesSection } from "./other-devices-section.tsx";
import { sameEntry } from "./try-screen-state.ts";
import type { OtherHostGroup } from "./use-multi-host-catalog.ts";
import type { Catalog, CatalogReply, Intent, Item } from "./use-try-rpc.ts";

export interface TryCatalogListProps {
  readonly scrollRef: { current: NativeScroll | null };
  readonly rowOffsetsRef: { current: number[] };
  readonly catalog: CatalogReply;
  readonly entries: Catalog["entries"];
  readonly action: Catalog["synthesizedAction"];
  readonly lastIndex: number;
  readonly activeIndex: number;
  readonly selection: readonly Item[];
  readonly isLocalTarget: boolean;
  readonly targetOffline: boolean;
  readonly remoteWorktreeMissing: boolean;
  readonly busy: boolean;
  readonly colors: Colors;
  readonly otherGroups: readonly OtherHostGroup[];
  readonly onRun: (intent: Intent, spawnAgent?: boolean) => void;
  readonly onWorktree: (repoName: string) => void;
  readonly onGraduate: (entryPath: string) => void;
  readonly onRename: (item: Item) => void;
  readonly onCleanup: (item: Item) => void;
  readonly onToggleMark: (item: Item) => void;
  readonly onOpenOther: (hostId: string, targetPath: string, spawnAgent: boolean) => void;
  readonly onWorktreeOther: (hostId: string, repoName: string) => void;
  readonly isLiveLocalContext?: () => boolean;
  readonly onRefreshPreservingSelection?: () => void;
}

function formatActionLabel(
  action: NonNullable<Catalog["synthesizedAction"]>,
  t: ReturnType<typeof useText>["t"],
): string {
  const middle = action.action === "checkout_pr"
    ? "#" + action.prNumber
    : action.action === "cut_worktree"
      ? action.sourceRepo
      : "";
  return [t(action.action), middle, action.basename].filter(Boolean).join(" · ");
}

export function TryCatalogList(props: TryCatalogListProps) {
  const { t } = useText();
  const { colors, catalog, entries, action } = props;
  const data = catalog.status === "ready" ? catalog.data : undefined;

  return (
    <ScrollView ref={props.scrollRef} style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 8 }}>
      {!data && (
        <Text style={{ color: colors.foreground }}>
          {catalog.status === "error" ? errorText(catalog.error, t) : t("loading")}
        </Text>
      )}
      {data && props.lastIndex < 0 && (
        <Text style={{ color: colors.foregroundMuted }}>
          {props.remoteWorktreeMissing ? t("remoteWorktreeHint") : t("empty")}
        </Text>
      )}
      {entries.map(({ item }, i) => (
        <View key={item.id} onLayout={e => { props.rowOffsetsRef.current[i] = e.nativeEvent.layout.y; }}>
          <CatalogRow
            entry={entries[i]}
            colors={colors}
            marked={props.selection.some(m => sameEntry(m, item))}
            selected={props.activeIndex === i}
            remoteOnly={!props.isLocalTarget}
            open={agent => props.onRun({ action: "open", targetPath: item.realPath }, agent)}
            worktree={() => props.onWorktree(item.displayName)}
            graduate={() => props.onGraduate(item.entryPath)}
            rename={() => props.onRename(item)}
            cleanup={() => props.onCleanup(item)}
            mark={() => props.onToggleMark(item)}
            canCommit={props.isLiveLocalContext}
            refresh={props.onRefreshPreservingSelection}
          />
        </View>
      ))}
      {action && (
        <View style={row} onLayout={e => { props.rowOffsetsRef.current[entries.length] = e.nativeEvent.layout.y; }}>
          <Button
            colors={colors}
            disabled={props.busy || props.targetOffline}
            selected={props.activeIndex === entries.length}
            label={formatActionLabel(action, t)}
            onPress={() => props.onRun(action)}
          />
          <Button
            colors={colors}
            disabled={props.busy || props.targetOffline}
            label={t("createAgent")}
            onPress={() => props.onRun(action, true)}
          />
        </View>
      )}
      <OtherDevicesSection
        groups={props.otherGroups}
        colors={colors}
        busy={props.busy || props.targetOffline}
        onOpen={props.onOpenOther}
        onWorktree={props.onWorktreeOther}
      />
    </ScrollView>
  );
}
