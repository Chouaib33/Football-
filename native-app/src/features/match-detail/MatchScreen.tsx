import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { leagueName, useApp } from "../../core/app-context";
import { dateLabel, isHalftime, timeLabel } from "../../core/format";
import { useAsync } from "../../core/use-async";
import { api, type Match, type MatchDetail } from "../../data/api";
import { Card, Crest, Empty, Headshot, Loading, SectionTitle, Segmented } from "../../components/ui";

type LineupPlayer = MatchDetail["lineups"][number]["starters"][number];

function ratingColor(r: number): string {
  return r >= 7.5 ? "#0a9d62" : r >= 6.5 ? "#5aa469" : r >= 5.8 ? "#d99a06" : "#d92d20";
}

function PitchPlayer({ p, team, leagueId, motm }: { p: LineupPlayer; team: string; leagueId: string; motm: boolean }) {
  const { go } = useApp();
  return (
    <Pressable onPress={() => go({ name: "player", playerName: p.name, teamName: team, leagueId, espnId: p.espnId, photo: p.photo })}
      accessibilityRole="button" accessibilityLabel={p.name} style={{ width: 72, alignItems: "center" }}>
      <View>
        <Headshot photo={p.photo} name={p.name} size={48} />
        {p.rating != null ? (
          <View style={{ position: "absolute", bottom: -4, alignSelf: "center", backgroundColor: ratingColor(p.rating), borderRadius: 7, paddingHorizontal: 5, paddingVertical: 1 }}>
            <Text style={{ color: "#fff", fontSize: 10, fontWeight: "900" }}>{p.rating.toFixed(1)}</Text>
          </View>
        ) : null}
        {motm ? <Text style={{ position: "absolute", top: -7, right: -2, color: "#2e7de0", fontSize: 17 }}>★</Text> : null}
      </View>
      <Text numberOfLines={1} style={{ color: "#fff", fontSize: 10, fontWeight: "800", marginTop: 6, textAlign: "center", textShadowColor: "rgba(0,0,0,.7)", textShadowRadius: 3 }}>
        {p.jersey ? `${p.jersey} ` : ""}{p.shortName ?? p.name.split(" ").slice(-1)[0]}
      </Text>
      {p.goals || p.assists ? <Text style={{ color: "#fff", fontSize: 10 }}>{"⚽".repeat(p.goals)}{p.assists ? ` · ${p.assists}A` : ""}</Text> : null}
    </Pressable>
  );
}

/** Rows from the formation string (4-2-3-1), goalkeeper first. */
function formationRows(starters: LineupPlayer[], formation: string | null): LineupPlayer[][] {
  const parts = (formation ?? "").split("-").map(Number).filter((n) => n > 0);
  if (!parts.length || parts.reduce((a, b) => a + b, 1) !== starters.length) {
    return [starters.slice(0, 1), starters.slice(1, 5), starters.slice(5, 8), starters.slice(8)].filter((r) => r.length);
  }
  const rows: LineupPlayer[][] = [starters.slice(0, 1)];
  let at = 1;
  for (const n of parts) { rows.push(starters.slice(at, at + n)); at += n; }
  return rows;
}

export function MatchScreen({ match }: { match: Match }) {
  const { data, colors, lang, t, go } = useApp();
  const [tab, setTab] = useState<"lineup" | "events" | "stats">("lineup");
  const { data: detail, loading, error } = useAsync(() => api.getMatchDetail({
    matchId: match.id, leagueId: match.leagueId, sourceId: match.sourceId || undefined,
    homeName: match.home.name, awayName: match.away.name,
    homeTeamId: match.home.teamId ?? undefined, awayTeamId: match.away.teamId ?? undefined,
    kickoffUtc: match.kickoffUtc, state: match.state,
    homeScore: match.home.score, awayScore: match.away.score,
  }), [match.id]);

  const finished = match.state === "post";
  const best = finished && detail
    ? detail.lineups.flatMap((l) => l.starters).filter((p) => p.rating != null).sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))[0]
    : undefined;

  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
      <View style={{ backgroundColor: colors.hero, borderRadius: 20, padding: 18 }}>
        <Text style={{ color: "#9fd8c2", textAlign: "center", fontSize: 12, fontWeight: "800" }}>
          {leagueName(data, match.leagueId, lang)} · {dateLabel(match.kickoffUtc, lang)}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", marginTop: 16 }}>
          <Pressable onPress={() => go({ name: "team", leagueId: match.leagueId, teamId: match.home.teamId ?? "", teamName: match.home.name })}
            accessibilityRole="button" accessibilityLabel={match.home.name} style={{ flex: 1, alignItems: "center", gap: 8 }}>
            <Crest logo={match.home.logo} name={match.home.name} size={62} />
            <Text numberOfLines={2} style={{ color: "#fff", fontWeight: "800", fontSize: 13, textAlign: "center" }}>{match.home.name}</Text>
          </Pressable>
          <View style={{ width: 112, alignItems: "center" }}>
            <Text style={{ color: "#fff", fontSize: 32, fontWeight: "900" }}>{match.state === "pre" ? timeLabel(match.kickoffUtc, lang) : `${match.home.score ?? 0} - ${match.away.score ?? 0}`}</Text>
            <Text style={{ color: match.state === "in" ? "#ff8a80" : "#9fd8c2", fontSize: 12, fontWeight: "900", marginTop: 4 }}>
              {isHalftime(match) ? t("استراحة") : match.state === "in" ? (match.clock ?? t("مباشر")) : finished ? t("انتهت") : t("بتوقيت المغرب")}
            </Text>
          </View>
          <Pressable onPress={() => go({ name: "team", leagueId: match.leagueId, teamId: match.away.teamId ?? "", teamName: match.away.name })}
            accessibilityRole="button" accessibilityLabel={match.away.name} style={{ flex: 1, alignItems: "center", gap: 8 }}>
            <Crest logo={match.away.logo} name={match.away.name} size={62} />
            <Text numberOfLines={2} style={{ color: "#fff", fontWeight: "800", fontSize: 13, textAlign: "center" }}>{match.away.name}</Text>
          </Pressable>
        </View>
        {detail?.venue ? <Text style={{ color: "#9fd8c2", textAlign: "center", fontSize: 12, marginTop: 12 }}>{detail.venue}{detail.city ? ` · ${detail.city}` : ""}</Text> : null}
      </View>

      <View style={{ height: 14 }} />
      <Segmented value={tab} onChange={setTab} items={[
        { id: "lineup", label: t("التشكيلة") }, { id: "events", label: t("الأحداث") }, { id: "stats", label: t("الإحصائيات") },
      ]} />

      {loading ? <Loading label={t("جارٍ تحميل البيانات الحية…")} />
        : error || !detail?.found ? <Empty label={t("غير متاح من المصدر المجاني")} />
        : tab === "lineup" ? (
          detail.lineups.length ? (
            <View>
              {detail.lineups.map((side, sideIndex) => (
                <View key={side.team}>
                  <SectionTitle>{side.team}{side.formation ? ` · ${side.formation}` : ""}</SectionTitle>
                  <Text style={{ color: colors.dim, fontSize: 12, fontWeight: "800", marginBottom: 8 }}>
                    {side.kind === "official" ? t("التشكيلة الرسمية") : t("تشكيلة متوقعة")}
                  </Text>
                  <View style={{ backgroundColor: colors.pitch, borderRadius: 18, paddingVertical: 16, borderWidth: 1, borderColor: "rgba(255,255,255,.35)" }}>
                    {(sideIndex === 0 ? formationRows(side.starters, side.formation) : [...formationRows(side.starters, side.formation)].reverse()).map((row, i) => (
                      <View key={i} style={{ flexDirection: "row", justifyContent: "space-evenly", paddingVertical: 7, paddingHorizontal: 4 }}>
                        {row.map((p) => <PitchPlayer key={p.name} p={p} team={side.team} leagueId={match.leagueId} motm={!!best && best.name === p.name} />)}
                      </View>
                    ))}
                  </View>
                  {side.coach ? <Text style={{ color: colors.dim, marginTop: 10, fontSize: 13 }}>{t("المدرب")}: {side.coach.name}</Text> : null}
                  {side.subs.length ? (
                    <View>
                      <SectionTitle>{t("الاحتياط")}</SectionTitle>
                      <Card style={{ padding: 4 }}>
                        {side.subs.map((p, i) => (
                          <Pressable key={p.name} onPress={() => go({ name: "player", playerName: p.name, teamName: side.team, leagueId: match.leagueId, espnId: p.espnId, photo: p.photo })}
                            accessibilityRole="button" accessibilityLabel={p.name}
                            style={{ flexDirection: "row", alignItems: "center", gap: 11, padding: 9, borderTopWidth: i ? 1 : 0, borderTopColor: colors.border }}>
                            <Headshot photo={p.photo} name={p.name} size={42} />
                            <Text style={{ flex: 1, color: colors.text, fontWeight: "700" }}>{p.jersey ? `${p.jersey} · ` : ""}{p.name}</Text>
                            {p.rating != null ? <Text style={{ color: ratingColor(p.rating), fontWeight: "900" }}>{p.rating.toFixed(1)}</Text> : null}
                          </Pressable>
                        ))}
                      </Card>
                    </View>
                  ) : null}
                </View>
              ))}
            </View>
          ) : <Empty label={t("غير متاح من المصدر المجاني")} />
        ) : tab === "events" ? (
          detail.events.length ? (
            <Card style={{ marginTop: 14 }}>
              {detail.events.map((e, i) => (
                <View key={i} style={{ flexDirection: "row", gap: 12, paddingVertical: 10, borderTopWidth: i ? 1 : 0, borderTopColor: colors.border }}>
                  <Text style={{ width: 46, color: colors.accent, fontWeight: "900" }}>{e.minute}</Text>
                  <Text>{e.kind === "goal" ? "⚽" : e.kind === "yellow" ? "🟨" : e.kind === "red" ? "🟥" : e.kind === "sub" ? "⇄" : "•"}</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: colors.text, fontSize: 14 }}>{e.text}</Text>
                    {e.team ? <Text style={{ color: colors.dim, fontSize: 12, marginTop: 2 }}>{e.team}</Text> : null}
                  </View>
                </View>
              ))}
            </Card>
          ) : <Empty label={t("لا توجد بيانات بعد")} />
        ) : (
          detail.stats.length ? (
            <Card style={{ marginTop: 14 }}>
              {detail.stats.map((s) => {
                const total = s.home + s.away || 1;
                return (
                  <View key={s.label} style={{ paddingVertical: 9 }}>
                    <View style={{ flexDirection: "row", alignItems: "center" }}>
                      <Text style={{ width: 54, color: colors.text, fontWeight: "900" }}>{s.home}{s.percent ? "%" : ""}</Text>
                      <Text style={{ flex: 1, textAlign: "center", color: colors.dim, fontSize: 12, fontWeight: "700" }}>{t(s.label)}</Text>
                      <Text style={{ width: 54, textAlign: "right", color: colors.text, fontWeight: "900" }}>{s.away}{s.percent ? "%" : ""}</Text>
                    </View>
                    <View style={{ flexDirection: "row", height: 6, borderRadius: 3, overflow: "hidden", backgroundColor: colors.surface2, marginTop: 6 }}>
                      <View style={{ flex: s.home / total, backgroundColor: colors.accent }} />
                      <View style={{ flex: s.away / total, backgroundColor: colors.gold }} />
                    </View>
                  </View>
                );
              })}
            </Card>
          ) : <Empty label={t("غير متاح من المصدر المجاني")} />
        )}
    </ScrollView>
  );
}
