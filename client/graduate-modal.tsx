import { useRef, useState } from "react";
import { Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { CANCELLABLE_DEFERRED_STATUSES } from "../shared/contracts.ts";
import { Button, navigate, row, useSubmission } from "./controls.tsx";
import { decodeWireError, errorText, useText, type MessageKey } from "./i18n.ts";
import { useTryRpc, type Catalog } from "./use-try-rpc.ts";

type DeferredSummary = NonNullable<Catalog["entries"][number]["item"]["deferredGraduate"]>;

function deferredStatusKey(status: string): MessageKey {
  return (`deferred_${status}`) as MessageKey;
}

function isCatalogEntryBusy(entry: Catalog["entries"][number] | undefined): boolean {
  if (!entry) return false;
  const st = entry.item.aggregateState;
  return st === "running" || st === "attention" || st === "needs_input" || st === "archiving";
}

function findCatalogEntry(
  entries: Catalog["entries"] | undefined,
  entryPath: string,
): Catalog["entries"][number] | undefined {
  return entries?.find(
    e => e.item.entryPath.replace(/\/+$/, "") === entryPath || e.item.realPath.replace(/\/+$/, "") === entryPath,
  );
}

function resolveDeferredDetail(
  deferred: DeferredSummary | null,
  t: (key: MessageKey) => string,
): string | null {
  if (!deferred) return null;
  if (deferred.pauseCode) return errorText(deferred.pauseCode, t);
  return deferred.pauseReason ?? deferred.blockingReasons[0] ?? null;
}

function canOfferScheduleCta(
  deferred: DeferredSummary | null,
  isCatalogBusy: boolean,
  latchedActiveSessionError: boolean,
): boolean {
  if (deferred !== null) return CANCELLABLE_DEFERRED_STATUSES.has(deferred.status);
  return isCatalogBusy || latchedActiveSessionError;
}

function isLiveScheduleOutcome(
  live: boolean,
  curId: string | null,
  expectedId: string | null,
  createdId?: string,
): boolean {
  if (!live) return false;
  return curId === expectedId || (createdId !== undefined && curId === createdId);
}

function isLiveCancelOutcome(live: boolean, curId: string | null, expectedId: string): boolean {
  return live && curId === expectedId;
}

export interface GraduateModalProps {
  readonly sourcePath: string;
  readonly codeRoot: string;
  readonly entries?: Catalog["entries"];
  readonly screen: PluginScreenProps;
  readonly isLiveModal?: () => boolean;
  close(): void;
  refresh(sourcePath: string): void;
  readonly refreshPreservingSelection?: () => void;
}

export function GraduateModal(props: GraduateModalProps) {
  const { sourcePath, codeRoot, entries, screen, isLiveModal, close, refresh, refreshPreservingSelection } = props;
  const { t } = useText(), toast = useToast(), { graduate, scheduleGraduate, cancelGraduate } = useTryRpc();
  const entryPath = sourcePath.replace(/\/+$/, "");
  const entry = findCatalogEntry(entries, entryPath);
  const deferred = entry?.item.deferredGraduate ?? null;
  const [name, setName] = useState((entryPath.split("/").pop() ?? "").replace(/^\d{4}-\d\d-\d\d-/, ""));
  const [latchedActiveSessionError, setLatchedActiveSessionError] = useState(false);
  const { busy, submit, isSubmitting, isMounted } = useSubmission(), colors = screen.theme.colors;
  const closedRef = useRef(false);
  const latestDeferredIdRef = useRef<string | null>(deferred?.id ?? null);
  latestDeferredIdRef.current = deferred?.id ?? null;
  const isLive = () => isMounted() && !closedRef.current && (!isLiveModal || isLiveModal());
  const dismiss = () => { if (!isLive()) return; closedRef.current = true; close(); };
  const refreshSchedule = () => { if (refreshPreservingSelection) refreshPreservingSelection(); else refresh(entryPath); };

  function confirm() {
    if (!isLive() || busy || isSubmitting() || !name.trim()) return;
    return submit(async () => {
      try {
        const res = await graduate({ sourcePath, targetName: name.trim() });
        if (!isLive()) return;
        for (const warning of [res.symlinkWarning, res.openWarning]) if (warning) toast.show(errorText(warning, t), { variant: "warning" });
        refresh(entryPath); dismiss();
        if (res.workspaceId) navigate(screen.navigation, { serverId: screen.host.id, workspaceId: res.workspaceId }, () => toast.show(t("noNav")));
      } catch (error) {
        if (!isLive()) return;
        if (decodeWireError(error).code === "ERR_ACTIVE_SESSION") setLatchedActiveSessionError(true);
        throw error;
      }
    });
  }
  function schedule() {
    if (!isLive() || busy || isSubmitting() || !name.trim()) return;
    const expectedIntentId = deferred ? deferred.id : null;
    return submit(async () => {
      try {
        const res = await scheduleGraduate({ sourcePath, targetName: name.trim(), expectedIntentId });
        if (!isLiveScheduleOutcome(isLive(), latestDeferredIdRef.current, expectedIntentId, res.id)) return;
        toast.show(t("deferredScheduled"));
        refreshSchedule(); dismiss();
      } catch (error) {
        if (!isLiveScheduleOutcome(isLive(), latestDeferredIdRef.current, expectedIntentId)) return;
        throw error;
      }
    });
  }
  function cancelDeferred() {
    if (!isLive() || !deferred || busy || isSubmitting()) return;
    const expectedIntentId = deferred.id;
    return submit(async () => {
      try {
        await cancelGraduate({ sourcePath, expectedIntentId });
        if (!isLiveCancelOutcome(isLive(), latestDeferredIdRef.current, expectedIntentId)) return;
        toast.show(t("deferredCanceled"));
        refreshSchedule();
      } catch (error) {
        if (!isLiveCancelOutcome(isLive(), latestDeferredIdRef.current, expectedIntentId)) return;
        throw error;
      }
    });
  }
  const canSchedule = canOfferScheduleCta(deferred, isCatalogEntryBusy(entry), latchedActiveSessionError);
  const canCancel = deferred !== null && CANCELLABLE_DEFERRED_STATUSES.has(deferred.status);
  const detailText = resolveDeferredDetail(deferred, t);
  return <Modal open title={t("graduate")} onOpenChange={open => { if (!open && !busy && !isSubmitting()) dismiss(); }}>
    <Modal.Content>
      <TextInput accessibilityLabel={t("targetName")} autoFocus value={name} onChangeText={val => { if (isLive()) setName(val); }} returnKeyType="done"
        style={{ minHeight: 44, padding: 10, fontSize: 16, color: colors.foreground, backgroundColor: colors.surface1,
          borderColor: colors.border, borderWidth: 1, borderRadius: 8 }}
        onSubmitEditing={screen.layout.platform === "ios" ? confirm : undefined} />
      <Text selectable style={{ color: colors.foregroundMuted }}>{sourcePath} → {codeRoot.replace(/\/$/, "")}/{name}</Text>
      {deferred && <View style={row}>
        <Text style={{ color: colors.accent }}>⏳ {t(deferredStatusKey(deferred.status))} → {deferred.targetName}</Text>
        {detailText && <Text style={{ color: colors.foregroundMuted }}>{detailText}</Text>}
      </View>}
      <View style={row}>
        <Button colors={colors} disabled={busy || !name.trim()} label={t("graduate")} onPress={confirm} />
        {canSchedule && <Button colors={colors} selected disabled={busy || !name.trim()} label={t("scheduleGraduate")} onPress={schedule} />}
        {canCancel && <Button colors={colors} disabled={busy} label={t("cancelSchedule")} onPress={cancelDeferred} />}
      </View>
    </Modal.Content>
  </Modal>;
}
