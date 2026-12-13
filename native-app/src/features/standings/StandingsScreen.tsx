import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { leagueName, useApp } from "../../core/app-context";
import type { StandingRow } from "../../data/api";
import { Card, Chips, Crest, Empty, FavStar } from "../../components/ui";

export function StandingsTable({ leagueId, rows }: { leagueId: string; rows: StandingRow[] }) {
  const { colors, t, go } = useApp();
  if (!rows.length) return <Empty label={t("لا توجد بيانات بعد")} />;
  const head = { color: colors.dim, fontSize: 11, fontWeight: "800" as const, textAlign: "center" as const };
  return (
    <Card style={{ padding: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 8 }}>
        <Text style={{ ...head, width: 28 }}>#</Text>
        <Text style={{ ...head, flex: 1, textAlign: "start" }}>{t("فريق")}</Text>
        <Text style={{ ...head, width: 34 }}>{t("لعب")}</Text>
        <Text style={{ ...head, width: 52 }}>{t("هدف")}</Text>
        <Text style={{ ...head, width: 34 }}>±</Text>
        <Text style={{ ...head, width: 40 }}>{t("نقاط")}</Text>
        <View style={{ width: 26 }} />
      </View>
      {rows.map((r) => (
        <View key={`${r.rank}-${r.team}`} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 8, paddingHorizontal: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
          <View style={{ width: 28, height: 28, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: r.rank <= 4 ? colors.accentSoft : r.rank > rows.length - 3 ? colors.goldSoft : colors.surface2 }}>
            <Text style={{ color: colors.text, fontWeight: "800", fontSize: 12 }}>{r.rank}</Text>
          </View>
          <Pressable onPress={() => go({ name: "team", leagueId, teamId: r.teamId ?? "", teamName: r.team })} accessibilityRole="button" accessibilityLabel={r.team}
            style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Crest logo={r.logo} name={r.team} size={26} />
            <Text numberOfLines={1} style={{ flex: 1, color: colors.text, fontSize: 14, fontWeight: "700" }}>{r.team}</Text>
          </Pressable>
          <Text style={{ width: 34, textAlign: "center", color: colors.dim }}>{r.played}</Text>
          <Text style={{ width: 52, textAlign: "center", color: colors.dim, fontSize: 12 }}>{r.gf}:{r.ga}</Text>
          <Text style={{ width: 34, textAlign: "center", color: colors.dim }}>{r.gd > 0 ? `+${r.gd}` : r.gd}</Text>
          <Text style={{ width: 40, textAlign: "center", color: colors.accent, fontWeight: "900", fontSize: 16 }}>{r.points}</Text>
          <View style={{ width: 26, alignItems: "center" }}><FavStar team={r.team} /></View>
        </View>
      ))}
    </Card>
  );
}

export function StandingsScreen() {
  const { data, colors, lang, t } = useApp();
  const [leagueId, setLeagueId] = useState(data.leagues[0]?.id ?? "botola");
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 36 }}>
      <Text style={{ color: colors.text, fontSize: 24, fontWeight: "900", marginBottom: 12 }}>{t("الترتيب")}</Text>
      <Chips value={leagueId} onChange={setLeagueId} items={data.leagues.map((l) => ({ id: l.id, label: leagueName(data, l.id, lang), logo: l.logo }))} />
      <View style={{ height: 14 }} />
      <StandingsTable leagueId={leagueId} rows={data.standings[leagueId] ?? []} />
    </ScrollView>
  );
}
