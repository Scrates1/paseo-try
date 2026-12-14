import { Text, View } from "react-native";
import { Button, row, type Colors } from "./controls.tsx";
import { useText } from "./i18n.ts";
import type { Catalog } from "./use-try-rpc.ts";

type AgeUnit = "now" | "minute" | "hour" | "day";
const ageText: Record<"en" | "zh", Record<AgeUnit, (n: number) => string>> = {
  en: {
    now: () => "now",
    minute: n => n === 1 ? "1 minute ago" : n + " minutes ago",
    hour: n => n === 1 ? "1 hour ago" : n + " hours ago",
    day: n => n === 1 ? "yesterday" : n + " days ago",
  },
  zh: {
    now: () => "刚刚",
    minute: n => n + " 分钟前",
    hour: n => n + " 小时前",
    day: n => n === 1 ? "昨天" : n + " 天前",
  },
};

/** Pure relative age text. Hermes may ship without Intl.RelativeTimeFormat, so this never touches Intl. */
export function formatRelativeAge(ageMs: number, locale: string): string {
  const minutes = Math.floor((Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0) / 60000);
  const hours = Math.floor(minutes / 60), days = Math.floor(minutes / 1440);
  const table = ageText[/^zh(?:[-_]|$)/i.test(locale) ? "zh" : "en"];
  if (minutes === 0) return table.now(0);
  if (minutes < 60) return table.minute(minutes);
  if (hours < 24) return table.hour(hours);
  return table.day(days);
}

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

export function CatalogRow({ entry, colors, marked, selected, remoteOnly, open, worktree, graduate, rename, cleanup, mark }: {
  entry: Catalog["entries"][number]; colors: Colors; marked: boolean; selected: boolean; remoteOnly?: boolean;
  open(agent: boolean): void; worktree(): void; graduate(): void; rename(): void; cleanup(): void; mark(): void;
}) {
  const { t, locale } = useText(), { item, highlightPositions, matchedField } = entry;
  const since = formatRelativeAge(Date.now() - item.effectiveActivityMs, locale);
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
      {!remoteOnly && !item.isSymlink && item.tier === "try" && <Button colors={colors} label={t("graduate")} onPress={graduate} />}
      {!remoteOnly && !item.isSymlink && <Button colors={colors} label={t("rename")} onPress={rename} />}
      {!remoteOnly && <Button colors={colors} label={"🗑️ " + t("cleanup")} onPress={cleanup} />}
      {!remoteOnly && <Button colors={colors} selected={marked} label={t(marked ? "selected" : "mark")} onPress={mark} />}
    </View>
  </View>;
}
