import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { ChevronLeft, ChevronRight, Search } from "lucide-react-native";
import { leagueName, useApp } from "../../core/app-context";
import { Card, Crest, Empty, Headshot } from "../../components/ui";

/** Accent-insensitive matching, so "mbappe" finds Mbappé. */
export function norm(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[ً-ٰٟ]/g, "").trim();
}

export function SearchScreen() {
  const { data, colors, lang, t, go } = useApp();
  const [q, setQ] = useState("");
  const query = norm(q);
  const results = useMemo(() => {
    if (!query) return { leagues: [], teams: [], players: [] };
    const leagues = data.leagues.filter((l) => norm(`${l.nameAr} ${l.nameEn}`).includes(query));
    const teams = data.leagues.flatMap((l) => (data.standings[l.id] ?? []).map((r) => ({ ...r, leagueId: l.id })))
      .filter((r) => norm(r.team).includes(query)).slice(0, 20);
    const seen = new Set<string>();
    const players = data.leagues.flatMap((l) => [
      ...(data.scorers[l.id] ?? []).map((r) => ({ name: r.player, team: r.team, photo: r.photo, espnId: r.espnId, leagueId: l.id })),
      ...(data.playmakers[l.id] ?? []).map((r) => ({ name: r.player, team: r.team, photo: r.photo, espnId: r.espnId, leagueId: l.id })),
    ]).filter((p) => {
      if (seen.has(p.name) || !norm(p.name).includes(query)) return false;
      seen.add(p.name); return true;
    }).slice(0, 20);
    return { leagues, teams, players };
  }, [data, query]);

  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: 999, paddingHorizontal: 16 }}>
        <Search size={20} color={colors.dim} />
        <TextInput value={q} onChangeText={setQ} autoFocus placeholder={t("ابحث عن فريق، لاعب، دوري أو منتخب…")}
          placeholderTextColor={colors.dim} accessibilityLabel={t("ابحث عن فريق، لاعب، دوري أو منتخب…")}
          style={{ flex: 1, color: colors.text, fontSize: 15, paddingVertical: 14, textAlign: lang === "ar" ? "right" : "left" }} />
      </View>
      {query && !results.leagues.length && !results.teams.length && !results.players.length ? <Empty label={t("لا نتائج")} /> : null}
      {(results.leagues.length || results.teams.length || results.players.length) ? (
        <Card style={{ marginTop: 14, padding: 4 }}>
          {results.leagues.map((l) => (
            <Pressable key={l.id} onPress={() => go({ name: "league", leagueId: l.id })} accessibilityRole="button" accessibilityLabel={leagueName(data, l.id, lang)}
              style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 11 }}>
              <Crest logo={l.logo} name={l.nameEn} size={38} />
              <Text style={{ flex: 1, color: colors.text, fontWeight: "800" }}>{leagueName(data, l.id, lang)}</Text>
              {lang === "ar" ? <ChevronLeft size={18} color={colors.dim} /> : <ChevronRight size={18} color={colors.dim} />}
            </Pressable>
          ))}
          {results.teams.map((r) => (
            <Pressable key={`${r.leagueId}-${r.team}`} onPress={() => go({ name: "team", leagueId: r.leagueId, teamId: r.teamId ?? "", teamName: r.team })}
              accessibilityRole="button" accessibilityLabel={r.team} style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 11 }}>
              <Crest logo={r.logo} name={r.team} size={38} />
              <Text style={{ flex: 1, color: colors.text, fontWeight: "800" }}>{r.team}</Text>
              {lang === "ar" ? <ChevronLeft size={18} color={colors.dim} /> : <ChevronRight size={18} color={colors.dim} />}
            </Pressable>
          ))}
          {results.players.map((p) => (
            <Pressable key={p.name} onPress={() => go({ name: "player", playerName: p.name, teamName: p.team, leagueId: p.leagueId, espnId: p.espnId, photo: p.photo })}
              accessibilityRole="button" accessibilityLabel={p.name} style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 11 }}>
              <Headshot photo={p.photo} name={p.name} size={42} />
              <Text style={{ flex: 1, color: colors.text, fontWeight: "800" }}>{p.name}</Text>
              {lang === "ar" ? <ChevronLeft size={18} color={colors.dim} /> : <ChevronRight size={18} color={colors.dim} />}
            </Pressable>
          ))}
        </Card>
      ) : null}
    </ScrollView>
  );
}
