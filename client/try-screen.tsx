import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { View, type ScrollView as NativeScroll, type TextInput as NativeInput } from "react-native";
import { useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { trySettings } from "../shared/settings.ts";
import { navigate, useSubmission } from "./controls.tsx";
import { errorText, useText } from "./i18n.ts";
import { useTryRpc, type CatalogReply, type Intent, type Item } from "./use-try-rpc.ts";
import { DevicePicker } from "./device-picker.tsx";
import { TryCatalogList } from "./try-catalog-list.tsx";
import { TryModals } from "./try-modals.tsx";
import { TryToolbar } from "./try-toolbar.tsx";
import { useKnownHosts } from "./remote-host.ts";
import { useMultiHostCatalog } from "./use-multi-host-catalog.ts";
import { useHostLauncher, useJumpParamEffect, useLiveActionContext, usePendingSubmitEffect, usePinDefaultHost, useWebInputKeydown } from "./use-host-executor.ts";
import {
  applyHostTokens,
  createInitialScreenState,
  dispatchTryKey,
  extractHostTokens,
  reconcileSelection,
  resolveTargetSelection,
  sameEntry,
  selectionIntent,
  type ScreenState,
} from "./try-screen-state.ts";

export type { Pending, ScreenState } from "./try-screen-state.ts";
export { applyHostTokens } from "./try-screen-state.ts";

const catalogLimit = 80;
const EMPTY_ITEMS: Item[] = [];

function useScreenTokenState(params: Record<string, string>, localHostId: string, isMounted: () => boolean) {
  const tokens = extractHostTokens(params);
  const [ui, setUi] = useState<ScreenState>(createInitialScreenState(tokens, localHostId));
  const committedModalSeqRef = useRef(tokens.gVal ? 1 : 0);
  const committedCmdSeqRef = useRef(0);
  const committedOverlayIdRef = useRef(0);
  const committedRenamingRef = useRef<Item | null>(null);
  const dismissedOverlaysRef = useRef(new Set<number>());
  const nextHostGradId = committedModalSeqRef.current + 1;
  const nextHostOverlayId = tokens.gVal ? nextHostGradId + 1 : committedModalSeqRef.current;
  const s = applyHostTokens(ui, { ...tokens, localHostId, hostGradId: nextHostGradId, hostOverlayId: nextHostOverlayId });

  useLayoutEffect(() => {
    committedCmdSeqRef.current = s.cmdSeq;
    committedOverlayIdRef.current = s.overlayId;
    committedRenamingRef.current = s.renaming;
    committedModalSeqRef.current = Math.max(committedModalSeqRef.current, s.gradId, s.overlayId);
    if (ui.appliedQ !== tokens.qToken || ui.appliedG !== tokens.gToken || ui.appliedH !== tokens.hToken) {
      const fixedGradId = s.gradId, fixedOverlayId = s.overlayId;
      setUi(prev => applyHostTokens(prev, { ...tokens, localHostId, hostGradId: fixedGradId, hostOverlayId: fixedOverlayId }));
    }
  });

  const expectedCmdSeq = s.cmdSeq;
  const update = (change: (prev: ScreenState) => ScreenState) => {
    if (isMounted()) setUi(prev => prev.cmdSeq !== expectedCmdSeq ? prev : change(prev));
  };
  const isLiveCallback = () => isMounted() && expectedCmdSeq === committedCmdSeqRef.current;
  const isLiveRename = () => isLiveCallback() && Boolean(s.renaming) && !dismissedOverlaysRef.current.has(s.overlayId)
    && committedOverlayIdRef.current === s.overlayId && committedRenamingRef.current === s.renaming;

  return { s, setUi, update, isLiveCallback, isLiveRename, committedModalSeqRef, dismissedOverlaysRef };
}

interface LocalSelectionParams {
  readonly marked: Item[];
  readonly setMarked: (next: Item[] | ((prev: Item[]) => Item[])) => void;
  readonly isLocalTarget: boolean;
  readonly data: (CatalogReply & { status: "ready" })["data"] | undefined;
  readonly query: string;
  readonly tier: ScreenState["tier"];
}

function useLocalSelection({ marked, setMarked, isLocalTarget, data, query, tier }: LocalSelectionParams) {
  const complete = isLocalTarget && !query.trim() && tier === "all" && !!data && data.entries.length < catalogLimit;
  const selection = isLocalTarget ? (data ? reconcileSelection(marked, data, complete) : marked) : (marked.length ? EMPTY_ITEMS : marked);
  useEffect(() => { if (selection !== marked) setMarked(selection); }, [selection, marked, data, query, tier, isLocalTarget]);
  return selection;
}

interface RenameSweepParams {
  readonly state: ScreenState;
  readonly isLocalTarget: boolean;
  readonly isMounted: () => boolean;
  readonly isLiveCallback: () => boolean;
  readonly isLiveRename: () => boolean;
  readonly busy: boolean;
  readonly isSubmitting: () => boolean;
  readonly dismissedOverlaysRef: { current: Set<number> };
  readonly setUi: (change: (prev: ScreenState) => ScreenState) => void;
  readonly submit: (fn: (mounted: () => boolean) => Promise<void>) => Promise<void>;
  readonly rename: ReturnType<typeof useTryRpc>["rename"];
  readonly sweepNow: ReturnType<typeof useTryRpc>["sweepNow"];
  readonly refresh: () => void;
  readonly refreshAfterMove: (path: string) => void;
  readonly showToast: (msg: string) => void;
  readonly t: ReturnType<typeof useText>["t"];
}

function useLocalMaintenanceActions(p: RenameSweepParams) {
  const closeRename = () => {
    if (!p.isMounted()) return;
    p.dismissedOverlaysRef.current.add(p.state.overlayId);
    p.setUi(prev => prev.renaming === p.state.renaming && prev.overlayId === p.state.overlayId ? { ...prev, renaming: null } : prev);
  };
  const saveRename = () => {
    const target = p.state.renaming, newBasename = p.state.name.trim();
    if (!p.isLiveRename() || !target || p.busy || p.isSubmitting() || !newBasename) return;
    void p.submit(async mounted => {
      await p.rename({ targetPath: target.entryPath, newBasename });
      if (!mounted()) return;
      p.refreshAfterMove(target.entryPath);
      closeRename();
    });
  };
  const runSweep = () => {
    if (!p.isLiveCallback() || !p.isLocalTarget) return;
    void p.submit(async mounted => {
      const res = await p.sweepNow({ dryRun: false });
      if (!mounted()) return;
      p.showToast(res.observationComplete
        ? p.t("stowed") + " · " + (res.execution?.stowedProjectIds.length ?? 0) + " / " + p.t("skipped") + " · " + (res.execution?.skipped.length ?? 0)
        : p.t("ERR_OBSERVATION_INCOMPLETE"));
      p.refresh();
    });
  };
  return { closeRename, saveRename, runSweep };
}

const useTrySettings = () => useSettings(trySettings);

function deriveScreenView(
  settings: ReturnType<typeof useTrySettings>,
  target: ReturnType<typeof resolveTargetSelection>,
  catalog: CatalogReply,
  s: ScreenState,
) {
  const settingsValues = settings.status === "ready" ? settings.values : null;
  const settingsError = settings.status === "error" || settings.status === "invalid" ? settings.error : null;
  const targetHost = target.targetHost;
  const targetReady = target.ready && targetHost !== null;
  const isLocalTarget = targetReady && targetHost.isLocal;
  const data = targetReady && catalog.status === "ready" ? catalog.data : undefined;
  const entries = data?.entries ?? [];
  const action = data?.synthesizedAction ?? null;
  const last = entries.length - (action ? 0 : 1);
  const index = Math.min(last, s.cursor);
  const current = entries[index]?.item;
  const remotePartialError = !isLocalTarget && Boolean(data && (!data.observationComplete || data.rootErrors.length > 0));
  const remoteWorktreeMissing = !isLocalTarget && data?.intent.kind === "cut_worktree" && !action;
  const hasModal = Boolean(s.clean.length || s.graduate || s.renaming);
  return {
    settingsValues, settingsError, targetHost, targetReady, isLocalTarget,
    data, entries, action, last, index, current, remotePartialError, remoteWorktreeMissing, hasModal,
  };
}

function toggleMarkedItem(old: Item[], item: Item): Item[] {
  return old.some(m => sameEntry(m, item)) ? old.filter(m => !sameEntry(m, item)) : [...old, item];
}

export function TryScreen(props: PluginScreenProps) {
  const { params, navigation, host, theme: { colors } } = props;
  const platform = props.layout.platform;
  const { t } = useText(), toast = useToast(), settings = useSettings(trySettings);
  const { executeIntent, sweepNow, rename } = useTryRpc();
  const { busy, submit, isSubmitting, isMounted } = useSubmission();
  const [marked, setMarked] = useState<Item[]>([]);
  const { s, setUi, update, isLiveCallback, isLiveRename, committedModalSeqRef, dismissedOverlaysRef } =
    useScreenTokenState(params, host.id, isMounted);
  const cancelPending = (prev: ScreenState) => ({ ...prev, epoch: prev.epoch + 1, pending: null });

  const hosts = useKnownHosts(host);
  const target = resolveTargetSelection(hosts, host.id, s.targetHostId, settings);
  const { targetCatalog: catalog, scope, worktreeProjectId, otherGroups } = useMultiHostCatalog({
    hosts, targetHost: target.targetHost, targetReady: target.ready, query: s.query, tier: s.tier, limit: catalogLimit,
    revision: s.revision, localRevisionOffset: s.localReturnSeq, includeOtherHosts: hosts.length > 1,
  });
  const view = deriveScreenView(settings, target, catalog, s);
  const { targetHost, targetReady, isLocalTarget, data, entries, action, last, index, current } = view;
  const selection = useLocalSelection({ marked, setMarked, isLocalTarget, data, query: s.query, tier: s.tier });

  const input = useRef<NativeInput | null>(null);
  const scroll = useRef<NativeScroll | null>(null);
  const rowOffsets = useRef<number[]>([]);
  const refresh = () => { if (isMounted()) setUi(prev => ({ ...prev, revision: prev.revision + 1 })); };
  const refreshAfterMove = (path: string) => {
    if (!isMounted()) return;
    setMarked(old => old.filter(m => m.entryPath !== path));
    refresh();
  };

  const jump = (serverId: string, wid: string, aid?: string | null) => {
    if (isMounted()) navigate(navigation, serverId, wid, aid, () => toast.show(t("noNav")));
  };
  useJumpParamEffect(params, host.id, jump);

  const { unsupportedHosts, contextGen, isLiveContext, executeOnHost, openOtherHost } = useHostLauncher({
    localHostId: host.id,
    targetHostId: targetHost?.serverId ?? null,
    targetReady,
    screenContextKey: s.cmdSeq,
    hosts,
    agentProfile: view.settingsValues?.shiftEnterAgentProfile ?? "auto",
    worktreeProjectId,
    executeLocal: executeIntent,
    submit,
    onWarning: message => toast.show(errorText(message, t), { variant: "warning" }),
    onPendingConfirmation: () => toast.show(t("remotePendingConfirmation"), { variant: "warning" }),
    onComplete: outcome => { refresh(); jump(outcome.hostId, outcome.workspaceId, outcome.agentId); },
  });

  const expected = {
    epoch: s.epoch, requestId: catalog.requestId, status: catalog.status as CatalogReply["status"],
    hostId: targetHost?.serverId ?? null, targetReady, contextGen,
  };
  const { isLive: isLiveAction, supersede, supersededEpochs } = useLiveActionContext(expected, isLiveCallback, isLiveContext);

  const blocked = () => busy || isSubmitting() || view.hasModal;
  const search = (value: string) => update(prev => ({ ...cancelPending(prev), query: value, cursor: 0 }));

  function switchTargetHost(serverId: string, nextQuery?: string) {
    if (!isLiveCallback() || busy || isSubmitting()) return;
    if (nextQuery === undefined && targetReady && targetHost && serverId === targetHost.serverId) return;
    supersede();
    setMarked([]);
    update(prev => ({
      ...cancelPending(prev),
      targetHostId: serverId,
      localReturnSeq: serverId === host.id ? prev.localReturnSeq + 1 : prev.localReturnSeq,
      ...(nextQuery !== undefined ? { query: nextQuery } : {}),
      cursor: 0, clean: [], renaming: null,
    }));
    if (nextQuery !== undefined) input.current?.focus();
  }

  const pinDefaultHost = usePinDefaultHost({
    localHostId: host.id, settings, canAct: () => isLiveCallback() && !busy && !isSubmitting(), submit,
    onSaved: () => toast.show(t("saved")),
  });

  const run = (intent: Intent, spawnAgent = false) => {
    if (!isLiveAction() || !targetHost || busy || isSubmitting()) return;
    supersede();
    update(cancelPending);
    return executeOnHost(targetHost, intent, spawnAgent);
  };
  const openOther = (hostId: string, targetPath: string, spawnAgent: boolean) => {
    if (!isLiveAction() || busy || isSubmitting()) return;
    supersede();
    update(cancelPending);
    return openOtherHost(hostId, targetPath, spawnAgent);
  };

  function submitSelection(spawnAgent: boolean) {
    if (!isLiveAction() || !targetHost) return;
    if (catalog.status === "ready") {
      const intent = selectionIntent(catalog.data, s.cursor, isLocalTarget);
      if (intent) void executeOnHost(targetHost, intent, spawnAgent);
    } else if (catalog.status === "loading" && expected.hostId) {
      const { requestId, epoch, hostId } = expected;
      update(prev => prev.epoch !== epoch ? prev : { ...prev, pending: { requestId, hostId, epoch, contextGen, spawnAgent } });
    }
  }

  usePendingSubmitEffect({
    pending: s.pending, catalog, targetHostId: targetHost?.serverId ?? null, targetReady, contextGen,
    epoch: s.epoch, blocked: blocked() || !targetReady, supersededEpochs,
    clearPending: pending => setUi(prev => prev.pending === pending ? { ...prev, pending: null } : prev),
    resolveIntent: readyData => selectionIntent(readyData, s.cursor, isLocalTarget),
    onExecute: (intent, spawnAgent) => { if (targetHost) void executeOnHost(targetHost, intent, spawnAgent); },
  });

  const openOverlay = (patch: (id: number) => Partial<ScreenState>) => {
    if (!isLiveCallback() || !isLocalTarget) return;
    const id = ++committedModalSeqRef.current;
    update(prev => ({ ...cancelPending(prev), ...patch(id) }));
  };
  const move = (to: number) => {
    const next = Math.max(0, Math.min(to, last));
    update(prev => ({ ...cancelPending(prev), cursor: next }));
    const y = rowOffsets.current[next];
    if (typeof y === "number") scroll.current?.scrollTo({ y, animated: false });
  };
  const keyPress = (event: Parameters<typeof dispatchTryKey>[0]["event"], prevent: () => void) => {
    if (!isLiveAction() || blocked()) return;
    dispatchTryKey({
      event, platform, isLocalTarget, agentMode: s.agentMode,
      index, current, selection, query: s.query, prevent,
      onCreate: query => { void run({ action: "create", query }); },
      onGraduate: path => openOverlay(id => ({ graduate: path, gradId: id })),
      onRename: item => openOverlay(id => ({ name: item.basename, renaming: item, overlayId: id })),
      onCleanup: items => openOverlay(id => ({ clean: items, overlayId: id })),
      onCancelPending: () => update(cancelPending),
      onMove: move,
      onEscape: () => { setMarked([]); search(""); },
      onEnter: submitSelection,
    });
  };
  const webNode = useWebInputKeydown(platform, input, keyPress);
  const submitFromInput = () => { if (isLiveAction() && !blocked()) submitSelection(s.agentMode); };

  const { closeRename, saveRename, runSweep } = useLocalMaintenanceActions({
    state: s, isLocalTarget, isMounted, isLiveCallback, isLiveRename, busy, isSubmitting,
    dismissedOverlaysRef, setUi, submit, rename, sweepNow, refresh, refreshAfterMove,
    showToast: msg => toast.show(msg), t,
  });

  const fieldStyle = { padding: 12, fontSize: 18, color: colors.foreground, backgroundColor: colors.surface1,
    borderColor: colors.border, borderWidth: 1, borderRadius: 8 };
  const targetUnavailable = !targetReady;

  return (
    <View style={{ flex: 1, padding: props.layout.compact ? 10 : 18, gap: 8, backgroundColor: colors.surface0 }}>
      <DevicePicker hosts={hosts} targetHost={targetHost} targetStatus={target.status} targetReasonDetail={target.reasonDetail}
        defaultHostId={target.effectiveDefaultHostId} unsupportedHostIds={new Set(unsupportedHosts)} colors={colors}
        compact={props.layout.compact} disabled={busy} onSelectHost={serverId => switchTargetHost(serverId)}
        onPinDefault={settings.status === "ready" ? pinDefaultHost : undefined} />
      <TryToolbar inputRef={input} webNodeRef={webNode} platform={platform} compact={props.layout.compact}
        query={s.query} tier={s.tier} agentMode={s.agentMode} isLocalTarget={isLocalTarget} targetOffline={targetUnavailable}
        busy={busy} selectionCount={selection.length} scope={scope} remotePartialError={view.remotePartialError}
        stats={data?.stats ?? null} idleCandidateCount={data?.idleCandidateCount ?? 0} colors={colors} fieldStyle={fieldStyle}
        onSearch={search} onKeyPress={keyPress} onSubmit={submitFromInput}
        onSelectTier={value => update(prev => ({ ...cancelPending(prev), tier: value, cursor: 0 }))}
        onToggleAgentMode={() => update(prev => ({ ...prev, agentMode: !prev.agentMode }))}
        onCreate={() => { void run({ action: "create", query: s.query }); }}
        onBatchCleanup={() => openOverlay(id => ({ clean: selection, overlayId: id }))}
        onClearSelection={() => { if (isLiveCallback()) setMarked([]); }}
        onSweep={runSweep} />
      <TryCatalogList scrollRef={scroll} rowOffsetsRef={rowOffsets} catalog={catalog} entries={entries} action={action}
        lastIndex={last} activeIndex={index} selection={selection} isLocalTarget={isLocalTarget}
        targetOffline={targetUnavailable} remoteWorktreeMissing={view.remoteWorktreeMissing}
        busy={busy} colors={colors} otherGroups={otherGroups} onRun={run}
        onWorktree={repoName => { if (!isLiveCallback()) return; search("wt " + repoName + " "); input.current?.focus(); }}
        onGraduate={path => openOverlay(id => ({ graduate: path, gradId: id }))}
        onRename={item => openOverlay(id => ({ name: item.basename, renaming: item, overlayId: id }))}
        onCleanup={item => openOverlay(id => ({ clean: [item], overlayId: id }))}
        onToggleMark={item => { if (isLiveCallback() && isLocalTarget) setMarked(old => toggleMarkedItem(old, item)); }}
        onOpenOther={(hostId, targetPath, spawnAgent) => { void openOther(hostId, targetPath, spawnAgent); }}
        onWorktreeOther={(hostId, repoName) => switchTargetHost(hostId, "wt " + repoName + " ")} />
      <TryModals screen={props} settingsStatus={settings.status} settingsError={view.settingsError}
        codeRoot={view.settingsValues?.codeRoot ?? null} cleanupDefaultMode={view.settingsValues?.cleanupDefaultMode ?? null}
        graduatePath={s.graduate} cleanItems={s.clean} renaming={s.renaming} renameValue={s.name}
        expectedGradId={s.gradId} expectedOverlayId={s.overlayId} busy={busy} isSubmitting={isSubmitting} fieldStyle={fieldStyle}
        closeGraduate={() => { if (isMounted()) setUi(prev => prev.graduate === s.graduate && prev.gradId === s.gradId ? { ...prev, graduate: "" } : prev); }}
        closeCleanup={() => { if (isMounted()) setUi(prev => prev.clean === s.clean && prev.overlayId === s.overlayId ? { ...prev, clean: [] } : prev); }}
        closeRename={closeRename}
        cancelLoadingOverlay={() => {
          if (!isLiveCallback()) return;
          const gid = ++committedModalSeqRef.current, oid = ++committedModalSeqRef.current;
          update(prev => ({ ...prev, graduate: "", clean: [], gradId: gid, overlayId: oid }));
        }}
        onRefreshAfterMove={refreshAfterMove}
        onRefreshAfterCleanup={paths => { if (!isMounted()) return; setMarked(old => old.filter(m => !paths.includes(m.entryPath))); refresh(); }}
        onChangeRename={name => { if (isLiveRename()) update(prev => ({ ...prev, name })); }}
        onSaveRename={saveRename} />
    </View>
  );
}
