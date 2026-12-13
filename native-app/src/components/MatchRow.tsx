import { memo } from "react";
import { Pressable, Text, View } from "react-native";
import { useApp } from "../core/app-context";
import { isHalftime, timeLabel } from "../core/format";
import type { Match } from "../data/api";
import { Crest } from "./ui";

function TeamLine({ side, dimmed, showScore }: { side: Match["home"]; dimmed: boolean; showScore: boolean }) {
  const { colors } = useApp();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 3 }}>
      <Crest logo={side.logo} name={side.name} size={28} />
      <Text numberOfLines={1} style={{ flex: 1, color: dimmed ? colors.dim : colors.text, fontSize: 15, fontWeight: dimmed ? "500" : "700" }}>{side.name}</Text>
      {showScore ? <Text style={{ color: dimmed ? colors.dim : colors.text, fontSize: 17, fontWeight: "800", minWidth: 22, textAlign: "center" }}>{side.score ?? "–"}</Text> : null}
    </View>
  );
}

export const MatchRow = memo(function MatchRow({ match }: { match: Match }) {
  const { colors, lang, t, go } = useApp();
  const live = match.state === "in";
  const finished = match.state === "post";
  const status = isHalftime(match)
    ? t("استراحة")
    : live ? (match.clock ?? t("مباشر"))
    : finished ? t("انتهت")
    : timeLabel(match.kickoffUtc, lang);
  return (
    <Pressable onPress={() => go({ name: "match", match })} accessibilityRole="button"
      accessibilityLabel={`${match.home.name} - ${match.away.name}`}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10, paddingHorizontal: 12, opacity: pressed ? 0.65 : 1 })}>
      <View style={{ width: 58, alignItems: "center", gap: 3 }}>
        {live ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.live }} /> : null}
        <Text numberOfLines={1} style={{ color: live ? colors.live : colors.dim, fontSize: 12, fontWeight: "800" }}>{status}</Text>
      </View>
      <View style={{ flex: 1 }}>
        <TeamLine side={match.home} showScore={match.state !== "pre"} dimmed={finished && match.away.winner} />
        <TeamLine side={match.away} showScore={match.state !== "pre"} dimmed={finished && match.home.winner} />
      </View>
    </Pressable>
  );
});
