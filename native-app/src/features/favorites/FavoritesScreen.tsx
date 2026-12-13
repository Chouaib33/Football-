import { Pressable, ScrollView, Text, View } from "react-native";
import { useApp } from "../../core/app-context";
import { dateLabel } from "../../core/format";
import { MatchRow } from "../../components/MatchRow";
import { Card, Crest, Empty, FavStar, SectionTitle } from "../../components/ui";

export function FavoritesScreen() {
  const { data, colors, lang, t, go } = useApp();
  if (!data.favorites.length) {
    return (
      <ScrollView contentContainerStyle={{ padding: 16 }}>
        <Text style={{ color: colors.text, fontSize: 24, fontWeight: "900" }}>{t("فرقي")}</Text>
        <Empty label={t("لم تتابع أي فريق بعد")} />
      </ScrollView>
    );
  }
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 36 }}>
      <Text style={{ color: colors.text, fontSize: 24, fontWeight: "900" }}>{t("فرقي")}</Text>
      {data.favorites.map((team) => {
        const leagueId = data.leagues.find((l) => data.standings[l.id]?.some((r) => r.team === team))?.id ?? "botola";
        const row = data.standings[leagueId]?.find((r) => r.team === team);
        const mine = data.matches.filter((m) => m.home.name === team || m.away.name === team);
        const next = mine.filter((m) => m.state !== "post").sort((a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc))[0];
        const last = mine.filter((m) => m.state === "post").sort((a, b) => b.kickoffUtc.localeCompare(a.kickoffUtc))[0];
        return (
          <View key={team}>
            <SectionTitle>{team}</SectionTitle>
            <Card>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                <Pressable onPress={() => go({ name: "team", leagueId, teamId: row?.teamId ?? "", teamName: team })} accessibilityRole="button" accessibilityLabel={team}
                  style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 12 }}>
                  <Crest logo={row?.logo ?? null} name={team} size={48} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: colors.text, fontWeight: "900", fontSize: 16 }}>{team}</Text>
                    {row ? <Text style={{ color: colors.dim, fontSize: 12, marginTop: 3 }}>#{row.rank} · {row.points} {t("نقاط")}</Text> : null}
                  </View>
                </Pressable>
                <FavStar team={team} />
              </View>
              {next ? <View style={{ marginTop: 10 }}><Text style={{ color: colors.dim, fontSize: 12, fontWeight: "700" }}>{dateLabel(next.kickoffUtc, lang)}</Text><MatchRow match={next} /></View> : null}
              {last ? <View style={{ borderTopWidth: 1, borderTopColor: colors.border, marginTop: 6 }}><MatchRow match={last} /></View> : null}
            </Card>
          </View>
        );
      })}
    </ScrollView>
  );
}
