import { useLayoutEffect, useRef, useState } from "react";
import { Text } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsSection, SettingsCard, SettingsInput, SettingsRow, SettingsSwitch, SettingsSelect, SettingsAction, useToast } from "@getpaseo/plugin/client/ui";
import { trySettings } from "../shared/settings.ts";
import { useSubmission } from "./controls.tsx";
import { useText } from "./i18n.ts";
import { useTryRpc } from "./use-try-rpc.ts";

const useTrySettings = () => useSettings(trySettings);
type Ready = Extract<ReturnType<typeof useTrySettings>, { status: "ready" }>;
function Form({ state, isScreenMounted }: { state: Ready; isScreenMounted(): boolean }) {
  const { t } = useText(), toast = useToast(), { submit, busy } = useSubmission();
  const [draft, setDraft] = useState(state.values);
  const [roots, setRoots] = useState(JSON.stringify(draft.extraCodeRoots));
  const [hours, setHours] = useState(String(draft.autoArchiveIdleHours));
  const { sweepNow } = useTryRpc();
  const [report, setReport] = useState("");
  function sweep(dryRun: boolean) {
    return submit(async isMounted => {
      const res = await sweepNow({ dryRun });
      if (!isMounted()) return;
      if (!res.observationComplete) { setReport(t("ERR_OBSERVATION_INCOMPLETE")); return; }
      setReport(dryRun ? [t("preview") + " · " + res.candidates.length, ...res.candidates.map(p => p.projectRootPath)].join("\n")
        : t("stowed") + " · " + (res.execution?.stowedProjectIds.length ?? 0) + " / " + t("skipped") + " · " + (res.execution?.skipped.length ?? 0));
    });
  }
  return <ScrollView keyboardShouldPersistTaps="handled">
    <SettingsSection title={t("settings")}><SettingsCard>
      {(["triesRoot", "codeRoot", "trashRoot", "shiftEnterAgentProfile", "defaultTargetHostId"] as const).map(k =>
        <SettingsInput key={k} label={t(k)} initialValue={draft[k]} onChangeText={value => setDraft(v => ({ ...v, [k]: value }))} />)}
      <SettingsInput label={t("extraCodeRoots")} initialValue={roots} onChangeText={setRoots} />
      <SettingsInput label={t("autoArchiveIdleHours")} initialValue={hours} onChangeText={setHours} />
      {(["autoGitInit", "leaveSymlinkOnGraduate", "autoArchiveEnabled"] as const).map(k =>
        <SettingsSwitch key={k} label={t(k)} value={draft[k]} onValueChange={value => setDraft(v => ({ ...v, [k]: value }))} />)}
      <SettingsSelect label={t("cleanupDefaultMode")} value={draft.cleanupDefaultMode} options={([{value: "trash", label: t("trash")}, {value: "stow", label: t("stow")}] as const)}
        onValueChange={value => setDraft(v => ({ ...v, cleanupDefaultMode: value }))} />
      <SettingsAction label={t("settings")} actionLabel={t("save")} disabled={busy || state.saving} error={state.saveError}
        onPress={() => submit(async () => {
          const values = trySettings.schema.parse({ ...draft, extraCodeRoots: JSON.parse(roots || "[]"), autoArchiveIdleHours: Number(hours) });
          const saved = await state.save(values, state.revision);
          if (saved && isScreenMounted()) toast.show(t("saved"));
        })} />
    </SettingsCard></SettingsSection>
    <SettingsSection title={t("sweep")}><SettingsCard>
      <SettingsAction label={t("preview")} actionLabel={t("preview")} disabled={busy} onPress={() => sweep(true)} />
      <SettingsAction label={t("stow")} hint={t("stowHint")} actionLabel={t("sweep")} disabled={busy} onPress={() => sweep(false)} />
      {!!report && <SettingsRow label={report} />}
    </SettingsCard></SettingsSection>
  </ScrollView>;
}
export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const screenMountedRef = useRef(true);
  useLayoutEffect(() => {
    screenMountedRef.current = true;
    return () => { screenMountedRef.current = false; };
  }, []);
  const state = useTrySettings(), { t } = useText();
  return state.status === "ready" ? <Form key={state.revision} state={state} isScreenMounted={() => screenMountedRef.current} />
    : <Text style={{ color: theme.colors.foreground }}>{state.status === "loading" ? t("loading") : state.error}</Text>;
}
