import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { useApp } from "../../core/app-context";
import { useAsync } from "../../core/use-async";
import { api } from "../../data/api";
import { Card, Crest, Empty, Headshot, Loading, SectionTitle, Segmented } from "../../components/ui";

const STAT_LABELS: Record<string, string> = {
  appearances: "المباريات",
  starts: "أساسي",
  minutes: "الدقائق",
  subIns: "دخول كبديل",
  totalGoals: "الأهداف",
  totalShots: "التسديدات",
  shotsOnTarget: "تسديدات على المرمى",
  shotPct: "دقة التسديد",
  headedGoals: "أهداف بالرأس",
  penaltyKickGoals: "أهداف من ركلات جزاء",
  bigChanceMissed: "فرص كبيرة ضائعة",
  goalAssists: "التمريرات الحاسمة",
  shotAssists: "صناعة الفرص",
  bigChanceCreated: "فرص كبيرة مصنوعة",
  totalPasses: "التمريرات",
  accuratePasses: "تمريرات ناجحة",
  passPct: "دقة التمرير",
  totalCrosses: "العرضيات",
  accurateCrosses: "عرضيات ناجحة",
  totalLongBalls: "كرات طويلة",
  accurateLongBalls: "كرات طويلة ناجحة",
  touches: "اللمسات",
  touchesInOppBox: "لمسات في منطقة الخصم",
  duels: "الالتحامات",
  duelsWon: "التحامات رابحة",
  progressiveCarries: "حملات تقدمية بالكرة",
  foulsSuffered: "أخطاء مكتسبة",
  offsides: "التسللات",
  totalTackles: "التدخلات",
  effectiveTackles: "تدخلات ناجحة",
  interceptions: "قطع الكرات",
  totalClearance: "إبعاد الكرات",
  recoveries: "استرجاع الكرة",
  cleanSheet: "شباك نظيفة",
  goalsConceded: "أهداف مستقبلة",
  saves: "تصديات",
  foulsCommitted: "الأخطاء",
  yellowCards: "بطاقات صفراء",
  redCards: "بطاقات حمراء",
  ownGoals: "أهداف في مرماه",
};

export function PlayerScreen({ playerName, teamName, leagueId = "", espnId, photo }: {
  playerName: string; teamName: string; leagueId?: string; espnId?: string | null; photo?: string | null;
}) {
  const { colors, t } = useApp();
  const [tab, setTab] = useState<"profile" | "stats" | "career">("profile");
  const page = useAsync(() => api.getPlayerPage({ playerName, teamName }), [playerName, teamName]);
  const stats = useAsync(
    () => api.getPlayerStats({ playerName, teamName, leagueId, espnId: espnId ?? "" }),
    [playerName, teamName, leagueId, espnId ?? ""],
  );
  const p = page.data;
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
      <View style={{ backgroundColor: colors.hero, borderRadius: 20, padding: 20, alignItems: "center" }}>
        <Headshot photo={p?.photo ?? photo ?? null} name={playerName} size={118} />
        <Text style={{ color: "#fff", fontSize: 23, fontWeight: "900", marginTop: 14, textAlign: "center" }}>{p?.name ?? playerName}</Text>
        <Text style={{ color: "#9fd8c2", marginTop: 6 }}>{[p?.team ?? teamName, p?.position, p?.jersey ? `#${p.jersey}` : null].filter(Boolean).join(" · ")}</Text>
      </View>
      <View style={{ height: 14 }} />
      <Segmented value={tab} onChange={setTab} items={[
        { id: "profile", label: t("نظرة عامة") }, { id: "stats", label: t("الإحصائيات") }, { id: "career", label: t("المسيرة") },
      ]} />
      {page.loading && tab !== "stats" ? <Loading label={t("جارٍ تحميل البيانات الحية…")} /> : tab === "profile" ? (
        <View>
          <Card style={{ marginTop: 14, gap: 10 }}>
            {([
              [t("الجنسية"), p?.nationality], [t("العمر"), p?.age != null ? String(p.age) : null],
              [t("الطول"), p?.height], [t("الوزن"), p?.weight], [t("تاريخ الميلاد"), p?.born],
            ] as Array<[string, string | null | undefined]>).filter(([, v]) => v).map(([k, v]) => (
              <View key={k} style={{ flexDirection: "row" }}>
                <Text style={{ flex: 1, color: colors.dim }}>{t(STAT_LABELS[k] ?? k)}</Text>
                <Text style={{ color: colors.text, fontWeight: "800" }}>{v}</Text>
              </View>
            ))}
            {!p?.found ? <Text style={{ color: colors.dim }}>{t("غير متاح من المصدر المجاني")}</Text> : null}
          </Card>
          {p?.description ? <Text style={{ color: colors.text, lineHeight: 24, marginTop: 16, fontSize: 14 }}>{p.description}</Text> : null}
          {stats.data?.matches.length ? (
            <View>
              <SectionTitle>{t("المباريات")}</SectionTitle>
              <Card style={{ padding: 4 }}>
                {stats.data.matches.slice(0, 8).map((m, i) => (
                  <View key={m.id} style={{ flexDirection: "row", alignItems: "center", gap: 9, padding: 10, borderTopWidth: i ? 1 : 0, borderTopColor: colors.border }}>
                    <Crest logo={m.homeLogo} name={m.homeName} size={24} />
                    <Text numberOfLines={1} style={{ flex: 1, color: colors.text, fontSize: 12, fontWeight: "700" }}>{m.homeName} {m.homeScore ?? ""}-{m.awayScore ?? ""} {m.awayName}</Text>
                    <Crest logo={m.awayLogo} name={m.awayName} size={24} />
                    {m.motm ? <Text style={{ color: "#2e7de0", fontSize: 16 }}>★</Text> : null}
                    {m.rating != null ? <Text style={{ color: colors.accent, fontWeight: "900" }}>{m.rating.toFixed(1)}</Text> : null}
                  </View>
                ))}
              </Card>
            </View>
          ) : null}
        </View>
      ) : tab === "stats" ? (
        stats.loading ? <Loading /> : !stats.data?.competitions.length ? <Empty label={t("غير متاح من المصدر المجاني")} /> : (
          <View>
            {stats.data.competitions.map((c) => (
              <View key={c.leagueId}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 9, marginTop: 18, marginBottom: 9 }}>
                  <Crest logo={c.leagueLogo} name={c.leagueNameAr} size={28} />
                  <Text style={{ color: colors.text, fontSize: 16, fontWeight: "900" }}>{t(c.leagueNameAr)}</Text>
                </View>
                {c.seasons.slice(0, 2).map((s) => (
                  <Card key={s.year} style={{ marginBottom: 10 }}>
                    <Text style={{ color: colors.text, fontWeight: "900", marginBottom: 10 }}>{s.label}{s.rating != null ? ` · ${s.rating.toFixed(1)}` : ""}</Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                      {Object.entries(s.stats).slice(0, 18).map(([k, v]) => (
                        <View key={k} style={{ width: "31%", backgroundColor: colors.surface2, borderRadius: 12, padding: 10, alignItems: "center" }}>
                          <Text style={{ color: colors.text, fontWeight: "900", fontSize: 16 }}>{Number.isInteger(v) ? v : v.toFixed(1)}</Text>
                          <Text numberOfLines={2} style={{ color: colors.dim, fontSize: 10, textAlign: "center", marginTop: 3 }}>{t(STAT_LABELS[k] ?? k)}</Text>
                        </View>
                      ))}
                    </View>
                  </Card>
                ))}
              </View>
            ))}
          </View>
        )
      ) : !p?.career ? <Empty label={t("غير متاح من المصدر المجاني")} /> : (
        <View>
          <SectionTitle>{t("المسيرة")}</SectionTitle>
          <Card style={{ padding: 4 }}>
            {p.career.seasons.map((s, i) => (
              <View key={`${s.season}-${s.club}-${i}`} style={{ padding: 11, borderTopWidth: i ? 1 : 0, borderTopColor: colors.border }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                  <Crest logo={s.clubLogo} name={s.club} size={32} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: colors.text, fontWeight: "800" }}>{s.club}</Text>
                    <Text style={{ color: colors.dim, fontSize: 12 }}>{s.season}{s.division ? ` · ${s.division}` : ""}</Text>
                  </View>
                  <Text style={{ color: colors.text, fontWeight: "900" }}>{s.apps ?? "–"} · {s.goals ?? "–"} ⚽</Text>
                </View>
                {s.competitions.map((c) => (
                  <View key={c.name} style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 7, paddingStart: 42 }}>
                    <Crest logo={c.logo} name={c.name} size={20} />
                    <Text style={{ flex: 1, color: colors.dim, fontSize: 12 }}>{t(c.name)}</Text>
                    <Text style={{ color: colors.dim, fontSize: 12 }}>{c.apps ?? "–"} · {c.goals ?? "–"}</Text>
                  </View>
                ))}
              </View>
            ))}
            {p.career.nationalTeams.map((n) => (
              <View key={n.team} style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 11, borderTopWidth: 1, borderTopColor: colors.border }}>
                <Crest logo={n.logo} name={n.team} size={32} />
                <Text style={{ flex: 1, color: colors.text, fontWeight: "900" }}>{n.team}</Text>
                <Text style={{ color: colors.text, fontWeight: "900" }}>{n.apps ?? "–"} · {n.goals ?? "–"} ⚽</Text>
              </View>
            ))}
          </Card>
          {p.career.transfers.length ? (
            <View>
              <SectionTitle>{t("الانتقالات")}</SectionTitle>
              <Card style={{ padding: 4 }}>
                {p.career.transfers.map((tr, i) => (
                  <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 11, borderTopWidth: i ? 1 : 0, borderTopColor: colors.border }}>
                    <Text style={{ width: 48, color: colors.accent, fontWeight: "900" }}>{tr.year}</Text>
                    <Text style={{ flex: 1, color: colors.text, fontSize: 13 }}>{tr.from} ← {tr.to}</Text>
                    <Text style={{ color: colors.gold, fontWeight: "800", fontSize: 12 }}>{tr.fee ?? (tr.kind === "loan" ? t("إعارة") : tr.kind === "free" ? t("مجاني") : t("غير معلنة"))}</Text>
                  </View>
                ))}
              </Card>
            </View>
          ) : null}
        </View>
      )}
    </ScrollView>
  );
}
