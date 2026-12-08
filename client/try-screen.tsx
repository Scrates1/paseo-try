import { useEffect, useRef, useState } from "react";
import { View, Text, type ScrollView as NativeScroll, type TextInput as NativeInput } from "react-native";
import { useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { trySettings } from "../shared/settings.ts";
import { Button, navigate, row, useSubmission } from "./controls.tsx";
import { errorText, useText } from "./i18n.ts";
import { useCatalog, useTryRpc, type Catalog, type Intent, type Item, type Tier } from "./use-try-rpc.ts";
import { GraduateModal } from "./graduate-modal.tsx";
import { CleanupModal } from "./cleanup-modal.tsx";
import { CatalogRow } from "./catalog-row.tsx";

interface KeyEvent { key: string; code?: string; isComposing?: boolean; repeat?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }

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

export function TryScreen(props: PluginScreenProps) {
  const { params, navigation, host, theme: { colors } } = props;
  const { t } = useText(), toast = useToast(), settings = useSettings(trySettings);
  const { executeIntent, sweepNow, rename } = useTryRpc(), { busy, submit } = useSubmission();
  const [query, setQuery] = useState(params.q ?? ""), [tier, setTier] = useState<Tier>("all");
  const [revision, setRevision] = useState(0), [cursor, setCursor] = useState(0);
  const [marked, setMarked] = useState<Item[]>([]), [clean, setClean] = useState<Item[]>([]);
  const [graduate, setGraduate] = useState(""), [renaming, setRenaming] = useState<Item | null>(null);
  const [name, setName] = useState("");
  const input = useRef<NativeInput | null>(null);
  const scroll = useRef<NativeScroll | null>(null);
  const rowOffsets = useRef<number[]>([]);
  const refresh = () => setRevision(v => v + 1);
  const reply = useCatalog(query, tier, catalogLimit, revision), data = reply?.data;
  const complete = !query.trim() && tier === "all" && !!data && data.entries.length < catalogLimit;
  // Use live metadata for actions even before the selection effect commits.
  const selection = data ? reconcileSelection(marked, data, complete) : marked;
  useEffect(() => {
    if (selection !== marked) setMarked(selection);
  }, [selection, marked, data, query, tier]);
  function refreshAfterMove(path: string) {
    setMarked(old => old.filter(m => m.entryPath !== path));
    refresh();
  }
  const entries = data?.entries ?? [], action = data?.synthesizedAction;
  const last = entries.length - (action ? 0 : 1);
  const index = Math.min(last, cursor), current = entries[index]?.item;
  const jump = (wid: string, aid?: string | null) => navigate(navigation, host.id, wid, aid, () => toast.show(t("noNav")));
  const handledJumpKeyRef = useRef("");
  useEffect(() => {
    if (!params.jumpWorkspaceId) { handledJumpKeyRef.current = ""; return; }
    const key = JSON.stringify([host.id, params.jumpWorkspaceId, params.jumpAgentId, params.jumpNonce]);
    if (key === handledJumpKeyRef.current) return;
    handledJumpKeyRef.current = key;
    jump(params.jumpWorkspaceId, params.jumpAgentId);
  }, [params.jumpWorkspaceId, params.jumpAgentId, params.jumpNonce, host.id, navigation, toast, t]);
  useEffect(() => { setQuery(params.q ?? ""); setCursor(0); }, [params.q, params.queryNonce]);
  useEffect(() => {
    setGraduate(params.graduatePath ?? "");
    if (params.graduatePath) { setClean([]); setRenaming(null); }
  }, [params.graduatePath, params.commandNonce]);
  function search(value: string) { setQuery(value); setCursor(0); }
  function run(intent: Intent, spawnAgent = false) {
    return submit(async isMounted => {
      const res = await executeIntent({ ...intent, spawnAgent });
      if (!isMounted()) return;
      if (res.warning) toast.show(errorText(res.warning, t), {variant: "warning"});
      refresh(); jump(res.workspaceId, res.agentId);
    });
  }
  function startRename(item: Item) { setName(item.basename); setRenaming(item); }
  function move(to: number) {
    const next = Math.max(0, Math.min(to, last));
    setCursor(next);
    const y = rowOffsets.current[next];
    if (typeof y === "number") scroll.current?.scrollTo({ y, animated: false });
  }
  function keyPress(e: KeyEvent, prevent: () => void) {
    if (e.isComposing || e.repeat || busy || clean.length || graduate || renaming || e.ctrlKey || e.metaKey) return;
    if (e.altKey) {
      switch ((e.code?.match(/^Key([A-Z])$/)?.[1] ?? e.key).toLowerCase()) {
        case "n": prevent(); void run({ action: "create", query }); break;
        case "g": if (current?.tier === "try" && !current.isSymlink) { prevent(); setGraduate(current.entryPath); } break;
        case "r": if (current && !current.isSymlink) { prevent(); startRename(current); } break;
        case "d": if (selection.length || current) { prevent(); setClean(selection.length ? selection : [current!]); } break;
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown": prevent(); move(index + 1); break;
      case "ArrowUp": prevent(); move(index - 1); break;
      case "Escape": prevent(); setMarked([]); search(""); break;
      case "Enter":
        prevent();
        if (current) void run({ action: "open", targetPath: current.realPath }, e.shiftKey);
        else if (action) void run(action, e.shiftKey);
    }
  }
  // Read the original browser keydown before React Native normalizes the key event.
  // Scope the listener to this input so host commands keep working elsewhere.
  const webNode = useRef<EventTarget | null>(null);
  useEffect(() => {
    const node = input.current as (NativeInput & Partial<EventTarget>) | null;
    if (props.layout.platform !== "web" || !node?.addEventListener || !node.removeEventListener) return;
    const target = node as NativeInput & EventTarget;
    webNode.current = target;
    const listen = (event: Event) => keyPress(event as KeyboardEvent, () => {
      event.preventDefault(); event.stopPropagation();
    });
    target.addEventListener("keydown", listen, true);
    return () => { target.removeEventListener("keydown", listen, true); webNode.current = null; };
  });
  const settingsValues = settings.status === "ready" ? settings.values : null;
  return <View style={{ flex: 1, padding: props.layout.compact ? 10 : 18, gap: 8, backgroundColor: colors.surface0 }}>
    <TextInput ref={input} autoFocus value={query} placeholder={t("search")} accessibilityLabel={t("search")}
      placeholderTextColor={colors.foregroundMuted} onChangeText={search} submitBehavior="submit"
      style={{ padding: 12, fontSize: 18, color: colors.foreground, backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 8 }}
      onKeyPress={event => { if (!webNode.current) keyPress(event.nativeEvent, () => event.preventDefault()); }} />
    <View style={row}>{(["all", "try", "code"] as const).map(value =>
      <Button key={value} colors={colors} selected={tier === value} label={t(value)} onPress={() => { setTier(value); setCursor(0); }} />)}
      <Button colors={colors} disabled={busy} label={t("create")} onPress={() => run({action: "create", query})} />
      {!!selection.length && <View style={row}>
        <Button colors={colors} label={t("batch") + " · " + selection.length} onPress={() => setClean(selection)} />
        <Button colors={colors} label={t("clearSelection")} onPress={() => setMarked([])} />
      </View>}
    </View>
    {data && <Text style={{color: colors.foregroundMuted}}>{t("try")} {data.stats.totalTries} · {t("code")} {data.stats.totalCode} · {t("active")} {data.stats.activeTryWorkspaces}</Text>}
    {!!data?.idleCandidateCount && <View><Button colors={colors} selected label={t("sweep") + " · " + data.idleCandidateCount} disabled={busy} onPress={() => submit(async isMounted => {
      const res = await sweepNow({ dryRun: false });
      if (!isMounted()) return;
      toast.show(res.observationComplete
        ? t("stowed") + " · " + (res.execution?.stowedProjectIds.length ?? 0) + " / " + t("skipped") + " · " + (res.execution?.skipped.length ?? 0)
        : t("ERR_OBSERVATION_INCOMPLETE")); refresh();
    })}/><Text style={{color: colors.foregroundMuted}}>{t("stowHint")}</Text></View>}
    <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={{gap: 8}}>
      {!data && <Text style={{color: colors.foreground}}>{reply?.error ? errorText(reply.error, t) : t("loading")}</Text>}
      {data && last < 0 && <Text style={{color: colors.foregroundMuted}}>{t("empty")}</Text>}
      {entries.map(({item}, i) => <View key={item.id} onLayout={e => { rowOffsets.current[i] = e.nativeEvent.layout.y; }}>
        <CatalogRow entry={entries[i]} colors={colors} marked={selection.some(m => sameEntry(m, item))}
        selected={index === i} open={agent => run({action: "open", targetPath: item.realPath}, agent)}
        worktree={() => { search("wt " + item.displayName + " "); input.current?.focus(); }} graduate={() => setGraduate(item.entryPath)}
        rename={() => startRename(item)} cleanup={() => setClean([item])} mark={() => setMarked(old => old.some(m => sameEntry(m, item))
          ? old.filter(m => !sameEntry(m, item)) : [...old, item])} /></View>)}
      {action && <View style={row} onLayout={e => { rowOffsets.current[entries.length] = e.nativeEvent.layout.y; }}><Button colors={colors} disabled={busy} selected={index === entries.length}
        label={[t(action.action), action.action === "checkout_pr" ? "#" + action.prNumber : action.action === "cut_worktree" ? action.sourceRepo : "", action.basename].filter(Boolean).join(" · ")}
        onPress={() => run(action)} /><Button colors={colors} disabled={busy} label={t("createAgent")} onPress={() => run(action, true)} /></View>}
    </ScrollView>
    {graduate && settingsValues ? <GraduateModal key={graduate} screen={props} sourcePath={graduate} codeRoot={settingsValues.codeRoot} close={() => setGraduate("")} refresh={refreshAfterMove} /> : null}
    {clean.length && settingsValues ? <CleanupModal items={clean} colors={colors} defaultMode={settingsValues.cleanupDefaultMode} close={() => setClean([])}
      refresh={paths => { setMarked(old => old.filter(m => !paths.includes(m.entryPath))); refresh(); }} /> : null}
    {(graduate || clean.length > 0) && settings.status !== "ready" && <View style={row}>
      <Text style={{color: colors.foreground}}>{settings.status === "loading" ? t("loading") : settings.error}</Text>
      <Button colors={colors} label={t("cancel")} onPress={() => { setGraduate(""); setClean([]); }} />
    </View>}
    {renaming && <Modal title={t("rename")} open onOpenChange={open => { if (!open && !busy) setRenaming(null); }}><Modal.Content>
      <TextInput autoFocus value={name} accessibilityLabel={t("targetName")} style={{ color: colors.foreground }} onChangeText={setName} />
      <Button colors={colors} label={t("save")} disabled={busy || !name.trim()} onPress={() => submit(async isMounted => {
        await rename({ targetPath: renaming.entryPath, newBasename: name.trim() });
        if (!isMounted()) return;
        refreshAfterMove(renaming.entryPath); setRenaming(null);
      })} />
    </Modal.Content></Modal>}
  </View>;
}
