import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { View, Text, type TextInput as NativeInput } from "react-native";
import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Button, row, useSubmission } from "./controls.tsx";
import { useCatalog, useTryRpc, type Catalog, type CatalogReply, type Intent } from "./use-try-rpc.ts";
import { errorText, useText } from "./i18n.ts";

export function SidebarHeader(props: PluginSidebarItemProps) {
  const catalog = useCatalog("", "all", 6);
  const data = catalog.status === "ready" ? catalog.data : undefined;
  const { t } = useText();
  const badge = data ? (data.idleCandidateCount ? "🧹 " + data.idleCandidateCount : t("active") + " " + data.stats.activeTryWorkspaces) : "";
  return <SidebarRow icon="Zap" label={["Try", badge].filter(Boolean).join(" · ")} active={props.currentScreen?.screenId === "try"}
    onPress={() => props.openScreen({ screenId: "try" })} trailing={<Button colors={props.theme.colors} label={t("quick")}
      onPress={event => { event?.stopPropagation?.(); props.openPopover(TryQuickPopover); }} />} />;
}

let jumpSeq = 0;
const nextJumpNonce = () => `${Date.now()}:${++jumpSeq}`;

interface KeyEvent { key: string; isComposing?: boolean; repeat?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }
interface Pending { readonly requestId: number; readonly epoch: number; readonly spawnAgent: boolean }
interface PopoverState { readonly query: string; readonly epoch: number; readonly pending: Pending | null }

/** Go opens the top match; it creates only when a complete, error-free scan proves nothing matches. */
function topIntent(data: Catalog, query: string): Intent | null {
  const first = data.entries[0]?.item;
  if (first) return { action: "open", targetPath: first.realPath };
  if (query.trim().length > 0 && data.observationComplete && data.rootErrors.length === 0) return { action: "create", query };
  return null;
}

export function TryQuickPopover(props: PluginPopoverProps) {
  const [ui, setUi] = useState<PopoverState>({ query: "", epoch: 0, pending: null });
  const { t } = useText(), toast = useToast();
  const catalog = useCatalog(ui.query, "all", 6);
  const { executeIntent } = useTryRpc(), { submit, busy, isSubmitting, isMounted } = useSubmission();
  const colors = props.theme.colors, platform = props.layout.platform;
  const consumedRequestIdRef = useRef(0);
  const committedEpochRef = useRef(0);
  const committedRequestIdRef = useRef(catalog.requestId);
  const committedCatalogStatusRef = useRef<CatalogReply["status"]>(catalog.status);
  const supersededEpochsRef = useRef(new Set<number>());
  const expectedEpoch = ui.epoch, expectedRequestId = catalog.requestId, expectedCatalogStatus = catalog.status;
  const isLivePopover = () => isMounted() && !supersededEpochsRef.current.has(expectedEpoch)
    && expectedEpoch === committedEpochRef.current
    && expectedRequestId === committedRequestIdRef.current
    && expectedCatalogStatus === committedCatalogStatusRef.current;
  const run = (intent: Intent) => submit(async isMounted => {
    const res = await executeIntent(intent);
    if (!isMounted()) return;
    if (res.warning) toast.show(errorText(res.warning, t));
    props.close();
    props.openScreen({ screenId: "try", params: { jumpWorkspaceId: res.workspaceId,
      ...(res.agentId ? { jumpAgentId: res.agentId } : {}), jumpNonce: nextJumpNonce() } });
  });
  // An explicit choice supersedes any submit still waiting for results.
  function press(intent: Intent) {
    if (!isLivePopover()) return;
    supersededEpochsRef.current.add(expectedEpoch);
    setUi(prev => ({ ...prev, epoch: prev.epoch + 1, pending: null }));
    return run(intent);
  }
  function edit(query: string) {
    if (!isMounted()) return;
    setUi(prev => ({ query, epoch: prev.epoch + 1, pending: null }));
  }
  function submitTop(spawnAgent = false) {
    if (!isLivePopover() || busy || isSubmitting()) return;
    if (catalog.status === "ready") {
      const intent = topIntent(catalog.data, ui.query);
      if (intent) void run(spawnAgent ? { ...intent, spawnAgent: true } : intent);
    } else if (catalog.status === "loading") {
      const requestId = catalog.requestId, epoch = ui.epoch;
      setUi(prev => prev.epoch !== epoch ? prev : { ...prev, pending: { requestId, epoch, spawnAgent } });
    }
  }
  function keyPress(e: KeyEvent, prevent: () => void) {
    if (!isLivePopover() || e.isComposing || e.repeat || busy || isSubmitting() || e.altKey || e.ctrlKey || e.metaKey) return;
    if (platform !== "web" || e.key !== "Enter") return;
    prevent();
    submitTop(!!e.shiftKey);
  }
  const input = useRef<NativeInput | null>(null);
  const keyPressRef = useRef(keyPress);
  const listenRef = useRef((event: Event) => keyPressRef.current(event as unknown as KeyEvent, () => {
    event.preventDefault(); event.stopPropagation();
  }));
  const webNode = useRef<EventTarget | null>(null);
  useLayoutEffect(() => {
    committedEpochRef.current = ui.epoch;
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
  // Consume a submit made while results were loading exactly once, against the request it was made for.
  useEffect(() => {
    const pending = ui.pending;
    if (!pending) return;
    const clear = () => setUi(prev => prev.pending === pending ? { ...prev, pending: null } : prev);
    if (supersededEpochsRef.current.has(pending.epoch) || pending.requestId !== catalog.requestId || pending.epoch !== ui.epoch) { clear(); return; }
    if (catalog.status === "loading" || consumedRequestIdRef.current === pending.requestId) return;
    consumedRequestIdRef.current = pending.requestId;
    clear();
    if (catalog.status !== "ready" || busy || isSubmitting()) return;
    const intent = topIntent(catalog.data, ui.query);
    if (intent) void run(pending.spawnAgent ? { ...intent, spawnAgent: true } : intent);
  });
  const entries = catalog.status === "ready" ? catalog.data.entries : [];
  return <View style={{ flexShrink: 1, maxHeight: 400, padding: 12, gap: 8 }}>
    <View style={{ ...row, flexWrap: "nowrap" }}>
      <TextInput ref={input} autoFocus={!props.layout.compact} value={ui.query} onChangeText={edit} returnKeyType="go"
        blurOnSubmit={platform === "web" ? false : undefined} submitBehavior={platform === "web" ? "submit" : undefined}
        style={{ flex: 1, minHeight: 44, paddingHorizontal: 10, color: colors.foreground, backgroundColor: colors.surface1,
          borderColor: colors.border, borderWidth: 1, borderRadius: 8 }}
        accessibilityLabel={t("search")} placeholder={t("search")} placeholderTextColor={colors.foregroundMuted}
        onSubmitEditing={platform === "ios" ? () => submitTop(false) : undefined}
        onKeyPress={event => { if (!webNode.current) keyPress(event.nativeEvent, () => event.preventDefault()); }} />
      <Button colors={colors} disabled={busy} label={t("go")} onPress={() => submitTop(false)} />
    </View>
    {catalog.status === "error" && <Text style={{color: colors.statusDanger}}>{errorText(catalog.error, t)}</Text>}
    <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 6 }}>
      {entries.map(({ item }) => <Button key={item.id} colors={colors} disabled={busy}
        label={item.basename} onPress={() => press({ action: "open", targetPath: item.realPath })} />)}
      <View><Button colors={colors} disabled={busy} label={t("create")} onPress={() => press({ action: "create", query: ui.query })} /></View>
    </ScrollView>
  </View>;
}
