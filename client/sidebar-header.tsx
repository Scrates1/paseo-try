import { useRef, useState } from "react";
import { View, Text, type TextInput as NativeInput } from "react-native";
import { useSettings, type PluginPopoverProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { trySettings } from "../shared/settings.ts";
import { Button, row, useSubmission } from "./controls.tsx";
import { DevicePicker } from "./device-picker.tsx";
import { OtherDevicesSection } from "./other-devices-section.tsx";
import { useKnownHosts } from "./remote-host.ts";
import { useMultiHostCatalog } from "./use-multi-host-catalog.ts";
import { resolveTargetSelection, type Pending } from "./try-screen-state.ts";
import { useHostLauncher, useLiveActionContext, usePendingSubmitEffect, usePinDefaultHost, useWebInputKeydown, type InputKeyEvent } from "./use-host-executor.ts";
import { useCatalog, useTryRpc, type Catalog, type CatalogReply, type Intent } from "./use-try-rpc.ts";
import { errorText, useText } from "./i18n.ts";

export function SidebarHeader(props: PluginSidebarItemProps) {
  const catalog = useCatalog({ query: "", tierFilter: "all", limit: 6 });
  const data = catalog.status === "ready" ? catalog.data : undefined;
  const { t } = useText();
  const badge = data ? (data.idleCandidateCount ? "🧹 " + data.idleCandidateCount : t("active") + " " + data.stats.activeTryWorkspaces) : "";
  return (
    <SidebarRow
      icon="Zap"
      label={["Try", badge].filter(Boolean).join(" · ")}
      active={props.currentScreen?.screenId === "try"}
      onPress={() => props.openScreen({ screenId: "try" })}
      trailing={
        <Button
          colors={props.theme.colors}
          label={t("quick")}
          onPress={event => {
            event?.stopPropagation?.();
            props.openPopover(TryQuickPopover);
          }}
        />
      }
    />
  );
}

let jumpSeq = 0;
const nextJumpNonce = () => `${Date.now()}:${++jumpSeq}`;

interface PopoverState {
  readonly query: string;
  readonly targetHostId: string | null;
  readonly localReturnSeq: number;
  readonly epoch: number;
  readonly pending: Pending | null;
}

/**
 * Go opens the top match; it auto-creates ONLY when a complete, full-disk local scan proves nothing matches.
 * On remote hosts (registered-only scope), Enter opens matches and leaves creation to explicit Create click.
 */
function topIntent(data: Catalog, query: string, isLocalHost: boolean): Intent | null {
  const first = data.entries[0]?.item;
  if (first) return { action: "open", targetPath: first.realPath };
  if (isLocalHost && query.trim().length > 0 && data.observationComplete && data.rootErrors.length === 0) {
    return { action: "create", query };
  }
  return null;
}

function buildPopoverJumpParams(outcome: { readonly hostId: string; readonly workspaceId: string; readonly agentId: string | null }) {
  return {
    jumpWorkspaceId: outcome.workspaceId,
    jumpHostId: outcome.hostId,
    ...(outcome.agentId ? { jumpAgentId: outcome.agentId } : {}),
    jumpNonce: nextJumpNonce(),
  };
}

function isQuickEnterKey(e: InputKeyEvent, platform: string): boolean {
  return platform === "web" && e.key === "Enter" && !e.isComposing && !e.repeat && !e.altKey && !e.ctrlKey && !e.metaKey;
}

function isRemotePartialCatalog(targetReady: boolean, isLocalTarget: boolean, catalog: CatalogReply): boolean {
  return targetReady && !isLocalTarget && catalog.status === "ready"
    && (!catalog.data.observationComplete || catalog.data.rootErrors.length > 0);
}

function QuickPopoverContent(props: {
  readonly compact: boolean;
  readonly platform: string;
  readonly colors: PluginPopoverProps["theme"]["colors"];
  readonly busy: boolean;
  readonly targetUnavailable: boolean;
  readonly query: string;
  readonly scope: ReturnType<typeof useMultiHostCatalog>["scope"];
  readonly remotePartial: boolean;
  readonly catalog: CatalogReply;
  readonly entries: NonNullable<Extract<CatalogReply, { status: "ready" }>["data"]>["entries"];
  readonly otherGroups: ReturnType<typeof useMultiHostCatalog>["otherGroups"];
  readonly inputRef: { current: NativeInput | null };
  readonly webNodeRef: { readonly current: EventTarget | null };
  readonly t: ReturnType<typeof useText>["t"];
  readonly picker: import("react/jsx-runtime").JSX.Element | null;
  readonly onEdit: (query: string) => void;
  readonly onSubmitTop: (spawnAgent?: boolean) => void;
  readonly onKeyPress: (e: InputKeyEvent, prevent: () => void) => void;
  readonly onPress: (intent: Intent) => unknown;
  readonly onOpenOther: (hostId: string, targetPath: string, spawnAgent: boolean) => unknown;
}) {
  const { colors, busy, targetUnavailable, t } = props;
  return (
    <View style={{ flexShrink: 1, maxHeight: 400, padding: 12, gap: 8 }}>
      {props.picker}
      <View style={{ ...row, flexWrap: "nowrap" }}>
        <TextInput
          ref={props.inputRef} autoFocus={!props.compact} value={props.query} onChangeText={props.onEdit} returnKeyType="go"
          blurOnSubmit={props.platform === "web" ? false : undefined} submitBehavior={props.platform === "web" ? "submit" : undefined}
          style={{ flex: 1, minHeight: 44, paddingHorizontal: 10, color: colors.foreground, backgroundColor: colors.surface1,
            borderColor: colors.border, borderWidth: 1, borderRadius: 8 }}
          accessibilityLabel={t("search")} placeholder={t("search")} placeholderTextColor={colors.foregroundMuted}
          onSubmitEditing={props.platform === "ios" ? () => props.onSubmitTop(false) : undefined}
          onKeyPress={event => { if (!props.webNodeRef.current) props.onKeyPress(event.nativeEvent, () => event.preventDefault()); }}
        />
        <Button colors={colors} disabled={busy || targetUnavailable} label={t("go")} onPress={() => props.onSubmitTop(false)} />
      </View>
      {props.scope === "registered_only" && (
        <Text style={{ color: props.remotePartial ? colors.statusWarning : colors.foregroundMuted, fontSize: 12 }}>
          {props.remotePartial ? `${t("ERR_OBSERVATION_INCOMPLETE")} · ${t("remoteScopeHint")}` : t("remoteScopeHint")}
        </Text>
      )}
      {props.catalog.status === "error" && <Text style={{ color: colors.statusDanger }}>{errorText(props.catalog.error, t)}</Text>}
      <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 6 }}>
        {props.entries.map(({ item }) => (
          <Button key={item.id} colors={colors} disabled={busy || targetUnavailable} label={item.basename}
            onPress={() => props.onPress({ action: "open", targetPath: item.realPath })} />
        ))}
        <View>
          <Button colors={colors} disabled={busy || targetUnavailable} label={t("create")}
            onPress={() => props.onPress({ action: "create", query: props.query })} />
        </View>
        <OtherDevicesSection groups={props.otherGroups} colors={colors} busy={busy || targetUnavailable} onOpen={props.onOpenOther} />
      </ScrollView>
    </View>
  );
}

export function TryQuickPopover(props: PluginPopoverProps) {
  const [ui, setUi] = useState<PopoverState>({ query: "", targetHostId: null, localReturnSeq: 0, epoch: 0, pending: null });
  const { t } = useText(), toast = useToast(), settings = useSettings(trySettings);
  const settingsValues = settings.status === "ready" ? settings.values : null;
  const hosts = useKnownHosts(props.host);
  const target = resolveTargetSelection(hosts, props.host.id, ui.targetHostId, settings);
  const targetHost = target.targetHost;
  const targetReady = target.ready && targetHost !== null;
  const isLocalTarget = targetReady && targetHost.isLocal;
  const { targetCatalog: catalog, scope, worktreeProjectId, otherGroups } = useMultiHostCatalog({
    hosts, targetHost, targetReady, query: ui.query, tier: "all", limit: 6, revision: 0,
    localRevisionOffset: ui.localReturnSeq, includeOtherHosts: hosts.length > 1,
  });

  const { executeIntent } = useTryRpc();
  const { submit, busy, isSubmitting, isMounted } = useSubmission();
  const colors = props.theme.colors, platform = props.layout.platform;

  const { unsupportedHosts, contextGen, isLiveContext, executeOnHost, openOtherHost } = useHostLauncher({
    localHostId: props.host.id, targetHostId: targetHost?.serverId ?? null, targetReady, hosts,
    agentProfile: settingsValues?.shiftEnterAgentProfile ?? "auto", worktreeProjectId, executeLocal: executeIntent, submit,
    onWarning: message => toast.show(errorText(message, t)),
    onPendingConfirmation: () => toast.show(t("remotePendingConfirmation")),
    onComplete: outcome => { props.close(); props.openScreen({ screenId: "try", params: buildPopoverJumpParams(outcome) }); },
  });

  const expected = {
    epoch: ui.epoch, requestId: catalog.requestId, status: catalog.status as CatalogReply["status"],
    hostId: targetHost?.serverId ?? null, targetReady, contextGen,
  };
  const { isLive: isLivePopover, supersede, supersededEpochs } = useLiveActionContext(expected, isMounted, isLiveContext);

  const press = (intent: Intent) => {
    if (!isLivePopover() || !targetHost || busy || isSubmitting()) return;
    supersede();
    setUi(prev => ({ ...prev, epoch: prev.epoch + 1, pending: null }));
    return executeOnHost(targetHost, intent, intent.spawnAgent);
  };
  const openOther = (hostId: string, targetPath: string, spawnAgent: boolean) => {
    if (!isLivePopover() || busy || isSubmitting()) return;
    supersede();
    setUi(prev => ({ ...prev, epoch: prev.epoch + 1, pending: null }));
    return openOtherHost(hostId, targetPath, spawnAgent);
  };
  const edit = (query: string) => { if (isMounted()) setUi(prev => ({ ...prev, query, epoch: prev.epoch + 1, pending: null })); };
  const selectHost = (serverId: string) => {
    if (!isMounted() || busy || isSubmitting() || (targetReady && serverId === targetHost.serverId)) return;
    supersede();
    setUi(prev => ({
      ...prev, targetHostId: serverId,
      localReturnSeq: serverId === props.host.id ? prev.localReturnSeq + 1 : prev.localReturnSeq,
      epoch: prev.epoch + 1, pending: null,
    }));
  };
  const pinDefaultHost = usePinDefaultHost({
    localHostId: props.host.id, settings, canAct: () => isMounted() && !busy && !isSubmitting(),
    submit, onSaved: () => toast.show(t("saved")),
  });

  function submitTop(spawnAgent = false) {
    if (!isLivePopover() || !targetHost || busy || isSubmitting()) return;
    if (catalog.status === "ready") {
      const intent = topIntent(catalog.data, ui.query, isLocalTarget);
      if (intent) void executeOnHost(targetHost, intent, spawnAgent || undefined);
    } else if (catalog.status === "loading" && expected.hostId) {
      const { requestId, epoch, hostId } = expected;
      setUi(prev => prev.epoch !== epoch ? prev : { ...prev, pending: { requestId, hostId, epoch, contextGen, spawnAgent } });
    }
  }

  const keyPress = (e: InputKeyEvent, prevent: () => void) => {
    if (!isLivePopover() || busy || isSubmitting() || !isQuickEnterKey(e, platform)) return;
    prevent();
    submitTop(!!e.shiftKey);
  };
  const input = useRef<NativeInput | null>(null);
  const webNode = useWebInputKeydown(platform, input, keyPress);

  usePendingSubmitEffect({
    pending: ui.pending, catalog, targetHostId: targetHost?.serverId ?? null, targetReady, contextGen, epoch: ui.epoch,
    blocked: busy || isSubmitting() || !targetReady, supersededEpochs,
    clearPending: pending => setUi(prev => prev.pending === pending ? { ...prev, pending: null } : prev),
    resolveIntent: readyData => topIntent(readyData, ui.query, isLocalTarget),
    onExecute: (intent, spawnAgent) => { if (targetHost) void executeOnHost(targetHost, intent, spawnAgent || undefined); },
  });

  return (
    <QuickPopoverContent
      compact={props.layout.compact} platform={platform} colors={colors} busy={busy} targetUnavailable={!targetReady}
      query={ui.query} scope={scope} remotePartial={isRemotePartialCatalog(targetReady, isLocalTarget, catalog)}
      catalog={catalog} entries={targetReady && catalog.status === "ready" ? catalog.data.entries : []}
      otherGroups={otherGroups} inputRef={input} webNodeRef={webNode} t={t}
      picker={<DevicePicker hosts={hosts} targetHost={targetHost} targetStatus={target.status} targetReasonDetail={target.reasonDetail}
        defaultHostId={target.effectiveDefaultHostId} unsupportedHostIds={new Set(unsupportedHosts)} colors={colors} compact
        presentation="inline" disabled={busy} onSelectHost={selectHost}
        onPinDefault={settings.status === "ready" ? pinDefaultHost : undefined} />}
      onEdit={edit} onSubmitTop={submitTop} onKeyPress={keyPress} onPress={press} onOpenOther={openOther}
    />
  );
}
