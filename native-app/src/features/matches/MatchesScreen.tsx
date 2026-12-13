import { useMemo, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { leagueName, useApp } from "../../core/app-context";
import { dayKey, dayStripLabel, todayKey } from "../../core/format";
import { MatchRow } from "../../components/MatchRow";
import { Card, Crest, Empty, Segmented } from "../../components/ui";

export function MatchesScreen() {
  const { data, colors, lang, t, go, refresh, refreshing } = useApp();
  const [day, setDay] = useState(todayKey());
  const [filter, setFilter] = useState<"all" | "live" | "mine">("all");
  const days = useMemo(() => Array.from({ length: 15 }, (_, i) => todayKey(i - 7)), []);

  const matches = data.matches.filter((m) => {
    if (filter === "live") return m.state === "in";
    if (dayKey(m.kickoffUtc) !== day) return false;
    if (filter === "mine") return data.favorites.includes(m.home.name) || data.favorites.includes(m.away.name);
    return true;
  });
  const groups = data.leagues
    .map((league) => ({ league, items: matches.filter((m) => m.leagueId === league.id).sort((a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc)) }))
    .filter((g) => g.items.length > 0);
  const liveCount = data.matches.filter((m) => m.state === "in").length;

  return (
    <ScrollView refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={colors.accent} />} contentContainerStyle={{ padding: 16, paddingBottom: 36 }}>
      <Text style={{ color: colors.text, fontSize: 24, fontWeight: "900", marginBottom: 12 }}>{t("المباريات")}</Text>

      {/* League strip: tap a league for its own page */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10, paddingBottom: 6 }}>
        {data.leagues.map((league) => (
          <Pressable key={league.id} onPress={() => go({ name: "league", leagueId: league.id })} accessibilityRole="button" accessibilityLabel={leagueName(data, league.id, lang)}
            style={{ width: 92, alignItems: "center", gap: 7, padding: 12, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border }}>
            <Crest logo={league.logo} name={league.nameEn} size={42} />
            <Text numberOfLines={2} style={{ color: colors.text, fontSize: 11, fontWeight: "700", textAlign: "center" }}>{leagueName(data, league.id, lang)}</Text>
          </Pressable>
        ))}
      </ScrollView>

      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, paddingVertical: 12 }}>
        {days.map((key) => {
          const active = key === day && filter !== "live";
          const label = dayStripLabel(key, lang);
          return (
            <Pressable key={key} onPress={() => { setDay(key); if (filter === "live") setFilter("all"); }} accessibilityRole="button" accessibilityLabel={key === todayKey() ? t("اليوم") : key}
              style={{ width: 58, paddingVertical: 9, borderRadius: 14, alignItems: "center", backgroundColor: active ? colors.accent : colors.surface, borderWidth: 1, borderColor: active ? colors.accent : colors.border }}>
              <Text style={{ color: active ? colors.onAccent : colors.dim, fontSize: 11, fontWeight: "700" }}>{key === todayKey() ? t("اليوم") : label.top}</Text>
              <Text style={{ color: active ? colors.onAccent : colors.text, fontSize: 13, fontWeight: "800" }}>{label.num}</Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <Segmented value={filter} onChange={setFilter} items={[
        { id: "all", label: t("الكل") },
        { id: "live", label: liveCount ? `${t("مباشر")} · ${liveCount}` : t("مباشر") },
        { id: "mine", label: t("فرقي") },
      ]} />

      {groups.length === 0 ? <Empty label={filter === "live" ? t("لا توجد مباريات مباشرة الآن.") : t("لا توجد مباريات في هذا اليوم لهذه البطولة.")} /> : groups.map(({ league, items }) => (
        <View key={league.id} style={{ marginTop: 18 }}>
          <Pressable onPress={() => go({ name: "league", leagueId: league.id })} accessibilityRole="button" accessibilityLabel={leagueName(data, league.id, lang)}
            style={{ flexDirection: "row", alignItems: "center", gap: 9, marginBottom: 8 }}>
            <Crest logo={league.logo} name={league.nameEn} size={26} />
            <Text style={{ color: colors.text, fontSize: 16, fontWeight: "800", flex: 1 }}>{leagueName(data, league.id, lang)}</Text>
            <Text style={{ color: colors.dim, fontSize: 12, fontWeight: "700" }}>{items.length}</Text>
          </Pressable>
          <Card style={{ padding: 4 }}>
            {items.map((m, i) => (
              <View key={m.id} style={i > 0 ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}>
                <MatchRow match={m} />
              </View>
            ))}
          </Card>
        </View>
      ))}
    </ScrollView>
  );
}
