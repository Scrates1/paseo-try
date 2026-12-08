import { Text, View } from "react-native";
import { Button, row, type Colors } from "./controls.tsx";
import { useText } from "./i18n.ts";
import type { Catalog } from "./use-try-rpc.ts";

function highlighted(name: string, hits: number[], colors: Colors) {
  const prefix = name.match(/^\d{4}-\d\d-\d\d-/)?.[0].length ?? 0;
  const positions = new Set(hits);
  const parts = [];
  for (let i = 0; i < name.length;) {
    const start = i, hit = positions.has(i), muted = i < prefix;
    do { i++; } while (i < name.length && positions.has(i) === hit && (i < prefix) === muted);
    parts.push(<Text key={start} style={{color: hit ? colors.accent : muted ? colors.foregroundMuted : colors.foreground,
      fontWeight: hit ? "bold" : "normal"}}>{name.slice(start, i)}</Text>);
  }
  return parts;
}

export function CatalogRow({ entry, colors, marked, selected, open, worktree, graduate, rename, cleanup, mark }: {
  entry: Catalog["entries"][number]; colors: Colors; marked: boolean; selected: boolean;
  open(agent: boolean): void; worktree(): void; graduate(): void; rename(): void; cleanup(): void; mark(): void;
}) {
  const { t, locale } = useText(), { item, highlightPositions, matchedField } = entry;
  const age = Math.max(0, Date.now() - item.effectiveActivityMs);
  const minutes = Math.floor(age / 60000);
  const time = new Intl.RelativeTimeFormat(locale, {numeric: "auto"});
  const since = minutes < 60 ? time.format(-minutes, "minute") : minutes < 1440 ? time.format(-Math.floor(minutes / 60), "hour") : time.format(-Math.floor(minutes / 1440), "day");
  const diff = item.workspaces.reduce((d, w) => ({ additions: d.additions + (w.diffStat?.additions ?? 0),
    deletions: d.deletions + (w.diffStat?.deletions ?? 0) }), { additions: 0, deletions: 0 });
  return <View style={{ padding: 10, gap: 6, backgroundColor: colors.surface1, borderLeftWidth: 3,
    borderLeftColor: selected ? colors.accent : colors.border }}>
    <Text style={{color: colors.foreground, fontSize: 16}}>{item.tier === "try" ? "🧪 " : "📦 "}{item.isSymlink && "🔗 "}{item.isGitWorktree && "🌿 "}
      {highlighted(item.basename, matchedField === "basename" ? highlightPositions : [], colors)}</Text>
    {item.graduatedFromTryName && <Text style={{color: colors.foregroundMuted}}>🔗 ← {highlighted(item.graduatedFromTryName,
      matchedField === "graduatedFromTryName" ? highlightPositions : [], colors)}</Text>}
    <View style={row}><Text style={{color: colors.accent, backgroundColor: colors.surface2}}>{t(item.aggregateState)}</Text>
      <Text style={{color: colors.foregroundMuted}}>{since} · {t("score")} {entry.score.toFixed(1)}
        {item.workspaces.some(w => w.diffStat) && " · +" + diff.additions + " −" + diff.deletions}</Text></View>
    <View style={row}>
      <Button colors={colors} label={t("open")} onPress={() => open(false)} />
      <Button colors={colors} label={t("agent")} onPress={() => open(true)} />
      {item.isGitRepo && <Button colors={colors} label="🌿 Worktree" onPress={worktree} />}
      {!item.isSymlink && item.tier === "try" && <Button colors={colors} label={t("graduate")} onPress={graduate} />}
      {!item.isSymlink && <Button colors={colors} label={t("rename")} onPress={rename} />}
      <Button colors={colors} label={"🗑️ " + t("cleanup")} onPress={cleanup} />
      <Button colors={colors} selected={marked} label={t(marked ? "selected" : "mark")} onPress={mark} />
    </View>
  </View>;
}
