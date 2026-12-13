import { useState } from "react";
import { Image, Pressable, ScrollView, Text, View } from "react-native";
import { leagueName, useApp } from "../../core/app-context";
import { useAsync } from "../../core/use-async";
import { api } from "../../data/api";
import { Card, Chips, Crest, Empty, Headshot, Loading, Segmented } from "../../components/ui";

const ball = require("../../../assets/goal-ball-ai.png") as number;
const boot = require("../../../assets/assist-boot-ai.png") as number;

export function PlayerRow({ rank, name, team, photo, big, icon, meta, onPress }: {
  rank: number; name: string; team: string; photo: string | null; big: number | string;
  icon: number; meta?: string; onPress: () => void;
}) {
  const { colors } = useApp();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={name}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 9, paddingHorizontal: 10, opacity: pressed ? 0.65 : 1 })}>
      <Text style={{ width: 24, textAlign: "center", color: rank === 1 ? colors.gold : colors.dim, fontWeight: "900", fontSize: 15 }}>{rank}</Text>
      <Headshot photo={photo} name={name} size={54} />
      <View style={{ flex: 1 }}>
        <Text numberOfLines={1} style={{ color: colors.text, fontSize: 15, fontWeight: "800" }}>{name}</Text>
        <Text numberOfLines={1} style={{ color: colors.dim, fontSize: 12, marginTop: 2 }}>{meta ?? team}</Text>
      </View>
      <Image source={icon} style={{ width: 22, height: 22 }} resizeMode="contain" />
      <Text style={{ color: colors.accent, fontSize: 21, fontWeight: "900", minWidth: 34, textAlign: "center" }}>{big}</Text>
    </Pressable>
  );
}

function GoldenBoot() {
  const { colors, t, go } = useApp();
  const { data, loading, error } = useAsync(() => api.getGoldenBoot(), []);
  const [scope, setScope] = useState<"europe" | "world" | "contributions">("europe");
  if (loading) return <Loading label={t("جارٍ تحميل البيانات الحية…")} />;
  if (error || !data) return <Empty label={t("تعذّر التحديث، تحقق من الاتصال وحاول مرة أخرى")} />;
  const rows = scope === "europe" ? data.europe : scope === "world" ? data.world : data.contributions;
  return (
    <View>
      <Segmented value={scope} onChange={setScope} items={[
        { id: "europe", label: t("الحذاء الذهبي") }, { id: "world", label: t("هدافو العالم") }, { id: "contributions", label: t("المساهمات") },
      ]} />
      <View style={{ height: 12 }} />
      <Card style={{ padding: 4 }}>
        {rows.slice(0, 30).map((r, i) => (
          <View key={`${r.player}-${i}`} style={i ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}>
            <PlayerRow rank={i + 1} name={r.player} team={r.team} photo={r.photo} icon={ball}
              big={scope === "contributions" ? r.total : r.goals}
              meta={`${r.team} · ${r.leagueNameAr}${r.points != null && scope === "europe" ? ` · ${r.points} ${t("نقاط")}` : ""}`}
              onPress={() => go({ name: "player", playerName: r.player, teamName: r.team, leagueId: r.leagueId, espnId: r.espnId, photo: r.photo })} />
          </View>
        ))}
      </Card>
      {data.missingEurope.length && scope === "europe" ? (
        <Text style={{ color: colors.dim, fontSize: 12, marginTop: 10 }}>{data.missingEurope.join(" · ")}</Text>
      ) : null}
    </View>
  );
}

export function ScorersScreen() {
  const { data, colors, lang, t, go } = useApp();
  const leagues = data.leagues.filter((l) => (data.scorers[l.id]?.length ?? 0) > 0);
  const [leagueId, setLeagueId] = useState(leagues[0]?.id ?? "eng.1");
  const [mode, setMode] = useState<"goals" | "assists" | "golden">("goals");
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 36 }}>
      <Text style={{ color: colors.text, fontSize: 24, fontWeight: "900", marginBottom: 12 }}>{t("الهدافون")}</Text>
      <Segmented value={mode} onChange={setMode} items={[
        { id: "goals", label: t("الهدافون") }, { id: "assists", label: t("صنّاع الأهداف") }, { id: "golden", label: t("الحذاء الذهبي") },
      ]} />
      <View style={{ height: 12 }} />
      {mode === "golden" ? <GoldenBoot /> : (
        <View>
          <Chips value={leagueId} onChange={setLeagueId} items={leagues.map((l) => ({ id: l.id, label: leagueName(data, l.id, lang), logo: l.logo }))} />
          <View style={{ height: 12 }} />
          <Card style={{ padding: 4 }}>
            {mode === "goals"
              ? (data.scorers[leagueId] ?? []).map((r, i) => (
                <View key={r.player} style={i ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}>
                  <PlayerRow rank={i + 1} name={r.player} team={r.team} photo={r.photo} icon={ball} big={r.goals}
                    meta={`${r.team}${r.matches != null ? ` · ${r.matches} ${t("مباراة")}` : ""}${r.assists != null ? ` · ${r.assists} ${t("تمريرة حاسمة")}` : ""}`}
                    onPress={() => go({ name: "player", playerName: r.player, teamName: r.team, leagueId, espnId: r.espnId, photo: r.photo })} />
                </View>
              ))
              : (data.playmakers[leagueId] ?? []).map((r, i) => (
                <View key={r.player} style={i ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}>
                  <PlayerRow rank={i + 1} name={r.player} team={r.team} photo={r.photo} icon={boot} big={r.assists}
                    meta={`${r.team}${r.goals != null ? ` · ${r.goals} ${t("هدف")}` : ""}`}
                    onPress={() => go({ name: "player", playerName: r.player, teamName: r.team, leagueId, espnId: r.espnId, photo: r.photo })} />
                </View>
              ))}
          </Card>
          <View style={{ flexDirection: "row", gap: 6, marginTop: 10, alignItems: "center" }}>
            <Crest logo={data.leagues.find((l) => l.id === leagueId)?.logo ?? null} name={leagueId} size={18} />
            <Text style={{ color: colors.dim, fontSize: 12 }}>{leagueName(data, leagueId, lang)}</Text>
          </View>
        </View>
      )}
    </ScrollView>
  );
}
