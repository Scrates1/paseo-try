import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { View, Text, type ScrollView as NativeScroll, type TextInput as NativeInput } from "react-native";
import { useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { trySettings } from "../shared/settings.ts";
import { Button, navigate, row, useSubmission } from "./controls.tsx";
import { errorText, useText } from "./i18n.ts";
import { useCatalog, useTryRpc, type Catalog, type CatalogReply, type Intent, type Item, type Tier } from "./use-try-rpc.ts";
import { GraduateModal } from "./graduate-modal.tsx";
import { CleanupModal } from "./cleanup-modal.tsx";
import { CatalogRow } from "./catalog-row.tsx";

interface KeyEvent { key: string; code?: string; isComposing?: boolean; repeat?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }

/** A submit accepted while the catalog was loading, bound to the request and edit epoch it was made against. */
export interface Pending { readonly requestId: number; readonly epoch: number; readonly spawnAgent: boolean }
export interface ScreenState {
  readonly query: string; readonly tier: Tier; readonly revision: number; readonly cmdSeq: number; readonly cursor: number;
  readonly graduate: string; readonly gradId: number; readonly overlayId: number;
  readonly clean: Item[]; readonly renaming: Item | null; readonly name: string;
  readonly agentMode: boolean; readonly epoch: number; readonly pending: Pending | null;
  readonly appliedQ: string; readonly appliedG: string;
}

/**
 * Applies host commands (`q`/`queryNonce`, `graduatePath`/`commandNonce`) exactly once per token.
 * Pure, so it can derive the next state during render and replay as a functional update in commit.
 * Absent param families (`""` token) record the empty token without wiping unrelated screen state.
 */
export function applyHostTokens(
  state: ScreenState,
  qToken: string,
  qVal: string,
  gToken: string,
  gVal: string,
  hostGradId: number,
  hostOverlayId: number,
): ScreenState {
  if (qToken === state.appliedQ && gToken === state.appliedG) return state;
  let next = state;
  if (qToken !== next.appliedQ) {
    next = qToken !== ""
      ? { ...next, query: qVal, cursor: 0, revision: next.revision + 1, cmdSeq: next.cmdSeq + 1,
          epoch: next.epoch + 1, pending: null, appliedQ: qToken }
      : { ...next, appliedQ: "" };
  }
  if (gToken !== next.appliedG) {
    next = gToken !== ""
      ? { ...next, graduate: gVal, gradId: hostGradId, cmdSeq: next.cmdSeq + 1, epoch: next.epoch + 1,
          pending: null, appliedG: gToken, ...(gVal ? { clean: [], renaming: null, overlayId: hostOverlayId } : {}) }
      : { ...next, appliedG: "" };
  }
  return next;
}

const catalogLimit = 80;
const sameEntry = (a: Item, b: Item) => a.id === b.id || a.entryPath === b.entryPath;

function reconcileSelection(marked: Item[], data: Catalog, complete: boolean) {
  if (!marked.length) return marked;
  const next = new Map<string, Item>();
  for (const previous of marked) {
    const live = data.entries.find(({ item }) => sameEntry(item, previous))?.item;
    if (live) next.set(live.id, live);
    else if (!complete && !next.has(previous.id)) next.set(previous.id, previous);
  }
  const items = [...next.values()];
  return items.length === marked.length && items.every((item, i) => item === marked[i]) ? marked : items;
}

/** The row Enter / Go acts on: the cursor entry, else the synthesized action. */
function selectionIntent(data: Catalog, cursor: number): Intent | null {
  const entries = data.entries, action = data.synthesizedAction;
  const current = entries[Math.min(entries.length - (action ? 0 : 1), cursor)]?.item;
  return current ? { action: "open", targetPath: current.realPath } : action ?? null;
}

export function TryScreen(props: PluginScreenProps) {
  const { params, navigation, host, theme: { colors } } = props;
  const platform = props.layout.platform;
  const { t } = useText(), toast = useToast(), settings = useSettings(trySettings);
  const { executeIntent, sweepNow, rename } = useTryRpc(), { busy, submit, isSubmitting, isMounted } = useSubmission();
  const hasQ = params.q !== undefined || params.queryNonce !== undefined;
  const qVal = params.q ?? "", qToken = hasQ ? JSON.stringify([qVal, params.queryNonce ?? ""]) : "";
  const hasG = params.graduatePath !== undefined || params.commandNonce !== undefined;
  const gVal = params.graduatePath ?? "", gToken = hasG ? JSON.stringify([gVal, params.commandNonce ?? ""]) : "";
  const [ui, setUi] = useState<ScreenState>({ query: qVal, tier: "all", revision: 0, cmdSeq: 0, cursor: 0,
    graduate: gVal, gradId: gVal ? 1 : 0, overlayId: 0,
    clean: [], renaming: null, name: "", agentMode: false, epoch: 0, pending: null, appliedQ: qToken, appliedG: gToken });
  // Committed modal/overlay identity refs; never mutated during render so replays stay pure.
  const committedModalSeqRef = useRef(gVal ? 1 : 0);
  const committedCmdSeqRef = useRef(0);
  const committedOverlayIdRef = useRef(0);
  const committedRenamingRef = useRef<Item | null>(null);
  const dismissedOverlaysRef = useRef(new Set<number>());
  const nextHostGradId = committedModalSeqRef.current + 1;
  const nextHostOverlayId = gVal ? nextHostGradId + 1 : committedModalSeqRef.current;
  // Host commands are visible in this render; the commit-phase functional update persists them after any
  // queued lower-priority edit, so a replayed transition can never undo a newer host command.
  const s = applyHostTokens(ui, qToken, qVal, gToken, gVal, nextHostGradId, nextHostOverlayId);
  useLayoutEffect(() => {
    committedCmdSeqRef.current = s.cmdSeq;
    committedOverlayIdRef.current = s.overlayId;
    committedRenamingRef.current = s.renaming;
    committedModalSeqRef.current = Math.max(committedModalSeqRef.current, s.gradId, s.overlayId);
    if (ui.appliedQ !== qToken || ui.appliedG !== gToken) {
      const fixedGradId = s.gradId, fixedOverlayId = s.overlayId;
      setUi(prev => applyHostTokens(prev, qToken, qVal, gToken, gVal, fixedGradId, fixedOverlayId));
    }
  });
  const expectedCmdSeq = s.cmdSeq;
  /** User interactions apply only on top of the host command they were rendered against. */
  function update(change: (prev: ScreenState) => ScreenState) {
    if (!isMounted()) return;
    setUi(prev => prev.cmdSeq !== expectedCmdSeq ? prev : change(prev));
  }
  /** Side effects (RPCs) only run from callbacks of the committed host command, on a mounted screen. */
  const isLiveCallback = () => isMounted() && expectedCmdSeq === committedCmdSeqRef.current;
  /** Any interaction that changes what Enter would target cancels a waiting submit. */
  const cancelPending = (prev: ScreenState) => ({ ...prev, epoch: prev.epoch + 1, pending: null });
  const [marked, setMarked] = useState<Item[]>([]);
  const input = useRef<NativeInput | null>(null);
  const scroll = useRef<NativeScroll | null>(null);
  const rowOffsets = useRef<number[]>([]);
  const refresh = () => { if (isMounted()) setUi(prev => ({ ...prev, revision: prev.revision + 1 })); };
  const catalog = useCatalog(s.query, s.tier, catalogLimit, s.revision);
  const committedEpochRef = useRef(0);
  const committedRequestIdRef = useRef(catalog.requestId);
  const committedCatalogStatusRef = useRef<CatalogReply["status"]>(catalog.status);
  const supersededEpochsRef = useRef(new Set<number>());
  const expectedEpoch = s.epoch, expectedRequestId = catalog.requestId, expectedCatalogStatus = catalog.status;
  const isLiveAction = () => isLiveCallback() && !supersededEpochsRef.current.has(expectedEpoch)
    && expectedEpoch === committedEpochRef.current
    && expectedRequestId === committedRequestIdRef.current
    && expectedCatalogStatus === committedCatalogStatusRef.current;
  const data = catalog.status === "ready" ? catalog.data : undefined;
  const complete = !s.query.trim() && s.tier === "all" && !!data && data.entries.length < catalogLimit;
  // Use live metadata for actions even before the selection effect commits.
  const selection = data ? reconcileSelection(marked, data, complete) : marked;
  useEffect(() => {
    if (selection !== marked) setMarked(selection);
  }, [selection, marked, data, s.query, s.tier]);
  function refreshAfterMove(path: string) {
    if (!isMounted()) return;
    setMarked(old => old.filter(m => m.entryPath !== path));
    refresh();
  }
  const entries = data?.entries ?? [], action = data?.synthesizedAction;
  const last = entries.length - (action ? 0 : 1);
  const index = Math.min(last, s.cursor), current = entries[index]?.item;
  const jump = (wid: string, aid?: string | null) => navigate(navigation, host.id, wid, aid, () => toast.show(t("noNav")));
  const handledJumpKeyRef = useRef("");
  useEffect(() => {
    if (!params.jumpWorkspaceId) { handledJumpKeyRef.current = ""; return; }
    const key = JSON.stringify([host.id, params.jumpWorkspaceId, params.jumpAgentId, params.jumpNonce]);
    if (key === handledJumpKeyRef.current) return;
    handledJumpKeyRef.current = key;
    jump(params.jumpWorkspaceId, params.jumpAgentId);
  }, [params.jumpWorkspaceId, params.jumpAgentId, params.jumpNonce, host.id, navigation, toast, t]);
  function blocked() {
    return busy || isSubmitting() || !!s.clean.length || !!s.graduate || !!s.renaming;
  }
  function search(value: string) { update(prev => ({ ...cancelPending(prev), query: value, cursor: 0 })); }
  function execute(intent: Intent, spawnAgent: boolean) {
    return submit(async isMounted => {
      const res = await executeIntent({ ...intent, spawnAgent });
      if (!isMounted()) return;
      if (res.warning) toast.show(errorText(res.warning, t), {variant: "warning"});
      refresh(); jump(res.workspaceId, res.agentId);
    });
  }
  function run(intent: Intent, spawnAgent = false) {
    if (!isLiveAction()) return;
    supersededEpochsRef.current.add(expectedEpoch);
    update(cancelPending);
    return execute(intent, spawnAgent);
  }
  /** Enter / Go: act now on current results, wait for the in-flight request, or do nothing after an error. */
  function submitSelection(spawnAgent: boolean) {
    if (catalog.status === "ready") {
      const intent = selectionIntent(catalog.data, s.cursor);
      if (intent) void execute(intent, spawnAgent);
    } else if (catalog.status === "loading") {
      const requestId = catalog.requestId, epoch = s.epoch;
      update(prev => prev.epoch !== epoch ? prev : { ...prev, pending: { requestId, epoch, spawnAgent } });
    }
  }
  const consumedRequestIdRef = useRef(0);
  useEffect(() => {
    const pending = s.pending;
    if (!pending) return;
    const clear = () => setUi(prev => prev.pending === pending ? { ...prev, pending: null } : prev);
    if (supersededEpochsRef.current.has(pending.epoch) || pending.requestId !== catalog.requestId || pending.epoch !== s.epoch) { clear(); return; }
    if (catalog.status === "loading" || consumedRequestIdRef.current === pending.requestId) return;
    consumedRequestIdRef.current = pending.requestId;
    clear();
    if (catalog.status !== "ready" || blocked()) return;
    const intent = selectionIntent(catalog.data, s.cursor);
    if (intent) void execute(intent, pending.spawnAgent);
  });
  function openGraduate(path: string) {
    if (!isLiveCallback()) return;
    const id = ++committedModalSeqRef.current;
    update(prev => ({ ...cancelPending(prev), graduate: path, gradId: id }));
  }
  function openCleanup(items: Item[]) {
    if (!isLiveCallback()) return;
    const id = ++committedModalSeqRef.current;
    update(prev => ({ ...cancelPending(prev), clean: items, overlayId: id }));
  }
  function startRename(item: Item) {
    if (!isLiveCallback()) return;
    const id = ++committedModalSeqRef.current;
    update(prev => ({ ...cancelPending(prev), name: item.basename, renaming: item, overlayId: id }));
  }
  function move(to: number) {
    const next = Math.max(0, Math.min(to, last));
    update(prev => ({ ...cancelPending(prev), cursor: next }));
    const y = rowOffsets.current[next];
    if (typeof y === "number") scroll.current?.scrollTo({ y, animated: false });
  }
  function keyPress(e: KeyEvent, prevent: () => void) {
    if (!isLiveAction() || e.isComposing || e.repeat || blocked() || e.ctrlKey || e.metaKey) return;
    if (e.altKey) {
      switch ((e.code?.match(/^Key([A-Z])$/)?.[1] ?? e.key).toLowerCase()) {
        case "n": prevent(); void run({ action: "create", query: s.query }); break;
        // A row shortcut always supersedes a waiting Enter, even with no eligible row yet.
        case "g": prevent(); if (current?.tier === "try" && !current.isSymlink) openGraduate(current.entryPath); else update(cancelPending); break;
        case "r": prevent(); if (current && !current.isSymlink) startRename(current); else update(cancelPending); break;
        case "d": prevent(); if (selection.length || current) openCleanup(selection.length ? selection : [current!]); else update(cancelPending); break;
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown": prevent(); move(index + 1); break;
      case "ArrowUp": prevent(); move(index - 1); break;
      case "Escape": prevent(); setMarked([]); search(""); break;
      case "Enter":
        // Native submits through onSubmitEditing (iOS) or the Go button (Android).
        if (platform !== "web") return;
        prevent();
        submitSelection(!!e.shiftKey || s.agentMode);
    }
  }
  function submitFromInput() { if (isLiveAction() && !blocked()) submitSelection(s.agentMode); }
  // Read the original browser keydown before React Native normalizes the key event, scoped to this input
  // so host shortcuts keep working elsewhere. The layout effect refreshes the handler during every commit,
  // before any parent layout effect can dispatch a key against newly committed params.
  const keyPressRef = useRef(keyPress);
  const listenRef = useRef((event: Event) => keyPressRef.current(event as unknown as KeyEvent, () => {
    event.preventDefault(); event.stopPropagation();
  }));
  const webNode = useRef<EventTarget | null>(null);
  useLayoutEffect(() => {
    committedEpochRef.current = s.epoch;
    committedRequestIdRef.current = catalog.requestId;
    committedCatalogStatusRef.current = catalog.status;
    keyPressRef.current = keyPress;
    const node = input.current as (NativeInput & Partial<EventTarget>) | null;
    if (platform !== "web" || !node?.addEventListener || !node.removeEventListener) return;
    const target = node as NativeInput & EventTarget, listen = listenRef.current;
    webNode.current = target;
    target.addEventListener("keydown", listen, true);
    return () => { target.removeEventListener("keydown", listen, true); webNode.current = null; };
  });
  const settingsValues = settings.status === "ready" ? settings.values : null;
  const graduatePath = s.graduate, cleanItems = s.clean, renaming = s.renaming;
  const expectedGradId = s.gradId, expectedOverlayId = s.overlayId;
  // Each modal instance gets a replay-immutable ID so a stale dismissal or ABA token reuse cannot close a newer modal.
  const closeGraduate = () => {
    if (isMounted()) setUi(prev => prev.graduate === graduatePath && prev.gradId === expectedGradId ? { ...prev, graduate: "" } : prev);
  };
  const closeCleanup = () => {
    if (isMounted()) setUi(prev => prev.clean === cleanItems && prev.overlayId === expectedOverlayId ? { ...prev, clean: [] } : prev);
  };
  const closeRename = () => {
    if (!isMounted()) return;
    dismissedOverlaysRef.current.add(expectedOverlayId);
    setUi(prev => prev.renaming === renaming && prev.overlayId === expectedOverlayId ? { ...prev, renaming: null } : prev);
  };
  const isLiveRename = () => isLiveCallback() && Boolean(renaming) && !dismissedOverlaysRef.current.has(expectedOverlayId)
    && committedOverlayIdRef.current === expectedOverlayId && committedRenamingRef.current === renaming;
  function saveRename() {
    const target = renaming, newBasename = s.name.trim();
    if (!isLiveRename() || !target || busy || isSubmitting() || !newBasename) return;
    return submit(async isMounted => {
      await rename({ targetPath: target.entryPath, newBasename });
      if (!isMounted()) return;
      refreshAfterMove(target.entryPath); closeRename();
    });
  }
  const fieldStyle = { padding: 12, fontSize: 18, color: colors.foreground, backgroundColor: colors.surface1,
    borderColor: colors.border, borderWidth: 1, borderRadius: 8 };
  return <View style={{ flex: 1, padding: props.layout.compact ? 10 : 18, gap: 8, backgroundColor: colors.surface0 }}>
    <View style={{ ...row, flexWrap: "nowrap" }}>
      <TextInput ref={input} autoFocus={!props.layout.compact} value={s.query} placeholder={t("search")} accessibilityLabel={t("search")}
        placeholderTextColor={colors.foregroundMuted} onChangeText={search} returnKeyType="go"
        blurOnSubmit={platform === "web" ? false : undefined} submitBehavior={platform === "web" ? "submit" : undefined}
        onSubmitEditing={platform === "ios" ? submitFromInput : undefined}
        style={{ ...fieldStyle, flex: 1 }}
        onKeyPress={event => { if (!webNode.current) keyPress(event.nativeEvent, () => event.preventDefault()); }} />
      <Button colors={colors} disabled={busy} label={t("go")} onPress={submitFromInput} />
    </View>
    <View style={row}>{(["all", "try", "code"] as const).map(value =>
      <Button key={value} colors={colors} selected={s.tier === value} label={t(value)}
        onPress={() => update(prev => ({ ...cancelPending(prev), tier: value, cursor: 0 }))} />)}
      <Button colors={colors} selected={s.agentMode} label={t("agentMode")}
        onPress={() => update(prev => ({ ...prev, agentMode: !prev.agentMode }))} />
      <Button colors={colors} disabled={busy} label={t("create")} onPress={() => run({action: "create", query: s.query})} />
      {!!selection.length && <View style={row}>
        <Button colors={colors} label={t("batch") + " · " + selection.length} onPress={() => openCleanup(selection)} />
        <Button colors={colors} label={t("clearSelection")} onPress={() => { if (isLiveCallback()) setMarked([]); }} />
      </View>}
    </View>
    {data && <Text style={{color: colors.foregroundMuted}}>{t("try")} {data.stats.totalTries} · {t("code")} {data.stats.totalCode} · {t("active")} {data.stats.activeTryWorkspaces}</Text>}
    {!!data?.idleCandidateCount && <View><Button colors={colors} selected label={t("sweep") + " · " + data.idleCandidateCount} disabled={busy} onPress={() => {
      if (!isLiveCallback()) return;
      return submit(async isMounted => {
        const res = await sweepNow({ dryRun: false });
        if (!isMounted()) return;
        toast.show(res.observationComplete
          ? t("stowed") + " · " + (res.execution?.stowedProjectIds.length ?? 0) + " / " + t("skipped") + " · " + (res.execution?.skipped.length ?? 0)
          : t("ERR_OBSERVATION_INCOMPLETE")); refresh();
      });
    }}/><Text style={{color: colors.foregroundMuted}}>{t("stowHint")}</Text></View>}
    <ScrollView ref={scroll} style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{gap: 8}}>
      {!data && <Text style={{color: colors.foreground}}>{catalog.status === "error" ? errorText(catalog.error, t) : t("loading")}</Text>}
      {data && last < 0 && <Text style={{color: colors.foregroundMuted}}>{t("empty")}</Text>}
      {entries.map(({item}, i) => <View key={item.id} onLayout={e => { rowOffsets.current[i] = e.nativeEvent.layout.y; }}>
        <CatalogRow entry={entries[i]} colors={colors} marked={selection.some(m => sameEntry(m, item))}
        selected={index === i} open={agent => run({action: "open", targetPath: item.realPath}, agent)}
        worktree={() => { if (!isLiveCallback()) return; search("wt " + item.displayName + " "); input.current?.focus(); }} graduate={() => openGraduate(item.entryPath)}
        rename={() => startRename(item)} cleanup={() => openCleanup([item])} mark={() => {
          if (!isLiveCallback()) return;
          setMarked(old => old.some(m => sameEntry(m, item)) ? old.filter(m => !sameEntry(m, item)) : [...old, item]);
        }} /></View>)}
      {action && <View style={row} onLayout={e => { rowOffsets.current[entries.length] = e.nativeEvent.layout.y; }}><Button colors={colors} disabled={busy} selected={index === entries.length}
        label={[t(action.action), action.action === "checkout_pr" ? "#" + action.prNumber : action.action === "cut_worktree" ? action.sourceRepo : "", action.basename].filter(Boolean).join(" · ")}
        onPress={() => run(action)} /><Button colors={colors} disabled={busy} label={t("createAgent")} onPress={() => run(action, true)} /></View>}
    </ScrollView>
    {graduatePath && settingsValues ? <GraduateModal key={`${expectedGradId}\n${graduatePath}`} screen={props} sourcePath={graduatePath} codeRoot={settingsValues.codeRoot} close={closeGraduate} refresh={refreshAfterMove} /> : null}
    {cleanItems.length && settingsValues ? <CleanupModal key={String(expectedOverlayId)} items={cleanItems} colors={colors} defaultMode={settingsValues.cleanupDefaultMode} close={closeCleanup}
      refresh={paths => { if (!isMounted()) return; setMarked(old => old.filter(m => !paths.includes(m.entryPath))); refresh(); }} /> : null}
    {(graduatePath || cleanItems.length > 0) && settings.status !== "ready" && <View style={row}>
      <Text style={{color: colors.foreground}}>{settings.status === "loading" ? t("loading") : settings.error}</Text>
      <Button colors={colors} label={t("cancel")} onPress={() => {
        if (!isLiveCallback()) return;
        const gid = ++committedModalSeqRef.current, oid = ++committedModalSeqRef.current;
        update(prev => ({ ...prev, graduate: "", clean: [], gradId: gid, overlayId: oid }));
      }} />
    </View>}
    {renaming && <Modal key={String(expectedOverlayId)} title={t("rename")} open onOpenChange={open => { if (!open && !busy && !isSubmitting()) closeRename(); }}><Modal.Content>
      <TextInput autoFocus value={s.name} accessibilityLabel={t("targetName")} returnKeyType="done"
        style={{ ...fieldStyle, fontSize: 16, minHeight: 44 }} onChangeText={name => { if (isLiveRename()) update(prev => ({ ...prev, name })); }}
        onSubmitEditing={platform === "ios" ? saveRename : undefined} />
      <Button colors={colors} label={t("save")} disabled={busy || !s.name.trim()} onPress={saveRename} />
    </Modal.Content></Modal>}
  </View>;
}
