import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { leagueName, useApp } from "../../core/app-context";
import { MatchRow } from "../../components/MatchRow";
import { Card, Crest, Empty, Segmented } from "../../components/ui";
import { StandingsTable } from "../standings/StandingsScreen";
import { PlayerRow } from "../scorers/ScorersScreen";

const ball = require("../../../assets/goal-ball-ai.png") as number;

export function LeagueScreen({ leagueId }: { leagueId: string }) {
  const { data, colors, lang, t, go } = useApp();
  const [tab, setTab] = useState<"matches" | "table" | "scorers">("matches");
  const league = data.leagues.find((l) => l.id === leagueId);
  const matches = data.matches.filter((m) => m.leagueId === leagueId).sort((a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc));
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
      <View style={{ backgroundColor: colors.hero, borderRadius: 20, padding: 20, alignItems: "center" }}>
        <Crest logo={league?.logo ?? null} name={league?.nameEn ?? leagueId} size={80} />
        <Text style={{ color: "#fff", fontSize: 21, fontWeight: "900", marginTop: 12 }}>{leagueName(data, leagueId, lang)}</Text>
      </View>
      <View style={{ height: 14 }} />
      <Segmented value={tab} onChange={setTab} items={[
        { id: "matches", label: t("المباريات") }, { id: "table", label: t("الترتيب") }, { id: "scorers", label: t("الهدافون") },
      ]} />
      <View style={{ height: 14 }} />
      {tab === "table" ? <StandingsTable leagueId={leagueId} rows={data.standings[leagueId] ?? []} />
        : tab === "scorers" ? (
          (data.scorers[leagueId]?.length ?? 0) ? (
            <Card style={{ padding: 4 }}>
              {(data.scorers[leagueId] ?? []).map((r, i) => (
                <View key={r.player} style={i ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}>
                  <PlayerRow rank={i + 1} name={r.player} team={r.team} photo={r.photo} icon={ball} big={r.goals}
                    onPress={() => go({ name: "player", playerName: r.player, teamName: r.team, leagueId, espnId: r.espnId, photo: r.photo })} />
                </View>
              ))}
            </Card>
          ) : <Empty label={t("غير متاح من المصدر المجاني")} />
        ) : matches.length ? (
          <Card style={{ padding: 4 }}>
            {matches.map((m, i) => <View key={m.id} style={i ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}><MatchRow match={m} /></View>)}
          </Card>
        ) : <Empty label={t("لا توجد بيانات بعد")} />}
    </ScrollView>
  );
}
