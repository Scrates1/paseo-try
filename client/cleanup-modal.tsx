import { useRef, useState } from "react";
import { View, Text } from "react-native";
import { Modal } from "@getpaseo/plugin/client/ui";
import { Button, row, useSubmission, type Colors } from "./controls.tsx";
import { errorText, useText } from "./i18n.ts";
import { useTryRpc, type Item } from "./use-try-rpc.ts";

type Mode = "trash" | "stow" | "unlink_alias" | "hard_delete";
export function CleanupModal({ items, defaultMode, colors, close, refresh }: {
  items: Item[]; defaultMode: "trash" | "stow"; colors: Colors; close(): void; refresh(paths: string[]): void;
}) {
  const { cleanup } = useTryRpc(), { busy, submit, isSubmitting, isMounted } = useSubmission(), { t } = useText();
  const closedRef = useRef(false);
  const dismiss = () => { if (!isMounted() || closedRef.current) return; closedRef.current = true; close(); };
  const [remaining, setRemaining] = useState(items);
  const [mode, setMode] = useState<Mode>(items.every(i => i.isSymlink) ? "unlink_alias" : defaultMode);
  const [confirmed, setConfirmed] = useState(false), [dirty, setDirty] = useState<string[]>([]);
  const [issues, setIssues] = useState<string[]>([]);
  const targets = remaining.filter(i => i.isSymlink === (mode === "unlink_alias")).map(i => i.entryPath);
  const modes: Mode[] = [];
  if (remaining.some(i => !i.isSymlink)) modes.push("trash", "stow", "hard_delete");
  if (remaining.some(i => i.isSymlink)) modes.push("unlink_alias");
  function selectMode(next: Mode) {
    setMode(next); setConfirmed(false); setDirty([]); setIssues([]);
  }
  function choose(next: Mode) {
    if (!isMounted() || closedRef.current || busy || isSubmitting()) return;
    selectMode(next);
  }
  function apply(forceDirty: boolean) {
    if (!isMounted() || closedRef.current || busy || isSubmitting() || (mode === "hard_delete" && !confirmed) || !targets.length) return;
    return submit(async isMounted => {
      const result = await cleanup({ mode, targetPaths: forceDirty ? dirty : targets, forceDirty });
      if (!isMounted()) return;
      const done = result.processed.map(p => p.path);
      const rest = remaining.filter(i => !done.includes(i.entryPath));
      setRemaining(rest); refresh(done);
      if (!rest.length) { dismiss(); return; }
      if (rest.every(i => i.isSymlink)) selectMode("unlink_alias");
      if (rest.every(i => !i.isSymlink) && mode === "unlink_alias") selectMode(defaultMode);
      setDirty(result.blocked.filter(b => b.code === "ERR_DIRTY_WORKTREE").map(b => b.path));
      setIssues(result.blocked.map(b => b.path + " · " + errorText({code: b.code, toString: () => b.reason}, t)));
    });
  }
  return <Modal open title={t("cleanup")} onOpenChange={open => { if (!open && !busy && !isSubmitting()) dismiss(); }}><Modal.Content>
    <View style={row}>{modes.map(m => <Button key={m} colors={colors} disabled={busy} selected={m === mode} label={t(m)} onPress={() => choose(m)} />)}</View>
    <Text selectable style={{color: colors.foreground}}>{targets.join("\n")}</Text>
    {mode === "stow" && <Text style={{color: colors.foregroundMuted}}>{t("stowHint")}</Text>}
    {mode === "hard_delete" && <Button colors={colors} disabled={busy} selected={confirmed} label={(confirmed ? "☑ " : "☐ ") + t("confirmDelete")} onPress={() => { if (!isMounted() || closedRef.current || busy || isSubmitting()) return; setConfirmed(!confirmed); }} />}
    {issues.map(line => <Text key={line} style={{color: colors.statusWarning}}>{line}</Text>)}
    {dirty.length && (mode === "trash" || mode === "hard_delete") ? <Button colors={colors} label={t(mode === "trash" ? "forceTrash" : "forceDelete")} disabled={busy || (mode === "hard_delete" && !confirmed)} onPress={() => apply(true)} />
      : <Button colors={colors} label={t("apply")} disabled={busy || !targets.length || (mode === "hard_delete" && !confirmed)} onPress={() => apply(false)} />}
  </Modal.Content></Modal>;
}
