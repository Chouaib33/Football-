import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useApp } from "../../core/app-context";
import { dateLabel } from "../../core/format";
import { useAsync } from "../../core/use-async";
import { api } from "../../data/api";
import { MatchRow } from "../../components/MatchRow";
import { Card, Crest, Empty, FavStar, Headshot, Loading, SectionTitle, Segmented } from "../../components/ui";

export function TeamScreen({ leagueId, teamId, teamName }: { leagueId: string; teamId: string; teamName: string }) {
  const { colors, lang, t, go } = useApp();
  const [tab, setTab] = useState<"overview" | "matches" | "squad">("overview");
  const { data: team, loading, error } = useAsync(() => api.getTeamPage({ leagueId, teamId, teamName }), [leagueId, teamId, teamName]);
  if (loading) return <Loading label={t("جارٍ تحميل البيانات الحية…")} />;
  if (error || !team) return <Empty label={t("تعذّر التحديث، تحقق من الاتصال وحاول مرة أخرى")} />;
  const matches = [...team.nextMatches.slice(0, 8), ...team.lastMatches.slice(0, 12)];
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
      <View style={{ backgroundColor: colors.hero, borderRadius: 20, padding: 20, alignItems: "center" }}>
        <Crest logo={team.logo} name={team.name} size={84} />
        <Text style={{ color: "#fff", fontSize: 22, fontWeight: "900", marginTop: 12, textAlign: "center" }}>{team.name}</Text>
        {team.standingSummary ? <Text style={{ color: "#9fd8c2", marginTop: 6, fontSize: 13 }}>{team.standingSummary}</Text> : null}
        <View style={{ marginTop: 12 }}><FavStar team={team.name} /></View>
      </View>
      <View style={{ height: 14 }} />
      <Segmented value={tab} onChange={setTab} items={[
        { id: "overview", label: t("نظرة عامة") }, { id: "matches", label: t("المباريات") }, { id: "squad", label: t("التشكيلة") },
      ]} />
      {tab === "overview" ? (
        <View>
          <Card style={{ marginTop: 14, gap: 9 }}>
            {team.coach ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                <Headshot photo={team.coach.photo} name={team.coach.name} size={50} />
                <View><Text style={{ color: colors.dim, fontSize: 12 }}>{t("المدرب")}</Text><Text style={{ color: colors.text, fontWeight: "800" }}>{team.coach.name}</Text></View>
              </View>
            ) : null}
            {team.stadium ? <Text style={{ color: colors.text }}>{t("الملعب")}: {team.stadium}</Text> : null}
            {team.formedYear ? <Text style={{ color: colors.text }}>{t("تأسس")}: {team.formedYear}</Text> : null}
            {team.recordSummary ? <Text style={{ color: colors.dim }}>{team.recordSummary}</Text> : null}
          </Card>
          {team.nextMatches[0] ? <View><SectionTitle>{t("المباريات")}</SectionTitle><Card style={{ padding: 4 }}><MatchRow match={team.nextMatches[0]} /></Card></View> : null}
          {team.lastMatches.length ? (
            <View><SectionTitle>{t("النتائج")}</SectionTitle><Card style={{ padding: 4 }}>
              {team.lastMatches.slice(0, 5).map((m, i) => <View key={m.id} style={i ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}><MatchRow match={m} /></View>)}
            </Card></View>
          ) : null}
        </View>
      ) : tab === "matches" ? (
        <Card style={{ marginTop: 14, padding: 4 }}>
          {matches.map((m, i) => (
            <View key={m.id} style={i ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}>
              <Text style={{ color: colors.dim, fontSize: 11, paddingHorizontal: 12, paddingTop: 8 }}>{dateLabel(m.kickoffUtc, lang)}</Text>
              <MatchRow match={m} />
            </View>
          ))}
        </Card>
      ) : team.squad.length ? (
        <Card style={{ marginTop: 14, padding: 4 }}>
          {team.squad.map((p, i) => (
            <Pressable key={`${p.name}-${i}`} onPress={() => go({ name: "player", playerName: p.name, teamName: team.name, leagueId, espnId: p.espnId, photo: p.photo })}
              accessibilityRole="button" accessibilityLabel={p.name}
              style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 10, borderTopWidth: i ? 1 : 0, borderTopColor: colors.border }}>
              <Text style={{ width: 28, textAlign: "center", color: colors.dim, fontWeight: "900" }}>{p.jersey ?? "–"}</Text>
              <Headshot photo={p.photo} name={p.name} size={52} />
              <View style={{ flex: 1 }}>
                <Text numberOfLines={1} style={{ color: colors.text, fontWeight: "800" }}>{p.name}</Text>
                <Text numberOfLines={1} style={{ color: colors.dim, fontSize: 12, marginTop: 2 }}>
                  {[p.position, p.nationality, p.age != null ? `${p.age}` : null].filter(Boolean).join(" · ")}
                </Text>
              </View>
            </Pressable>
          ))}
        </Card>
      ) : <Empty label={t("غير متاح من المصدر المجاني")} />}
    </ScrollView>
  );
}
