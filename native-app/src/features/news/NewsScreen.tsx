import { useState } from "react";
import { Image, Linking, Pressable, ScrollView, Text, View } from "react-native";
import { ArrowLeft, ArrowRight } from "lucide-react-native";
import { useApp } from "../../core/app-context";
import { dateLabel } from "../../core/format";
import { useAsync } from "../../core/use-async";
import { api, type NewsItem, type TransferCard } from "../../data/api";
import { Card, Crest, Empty, Headshot, Loading, Segmented } from "../../components/ui";

function TransferRow({ card }: { card: TransferCard }) {
  const { colors, t, rtl } = useApp();
  const Arrow = rtl ? ArrowLeft : ArrowRight;
  const fee = card.fee ?? (card.kind === "loan" ? t("إعارة") : card.kind === "free" ? t("مجاني") : t("غير معلنة"));
  return (
    <Card style={{ marginBottom: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Headshot photo={card.photo} name={card.player} size={58} />
        <View style={{ flex: 1 }}>
          <Text numberOfLines={1} style={{ color: colors.text, fontSize: 15, fontWeight: "800" }}>{card.player}</Text>
          <Text style={{ color: colors.dim, fontSize: 12, marginTop: 2 }}>{card.date}</Text>
        </View>
        <View style={{ backgroundColor: colors.goldSoft, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5 }}>
          <Text style={{ color: colors.gold, fontWeight: "900", fontSize: 12 }}>{fee}</Text>
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, marginTop: 12 }}>
        <Crest logo={card.from.logo} name={card.from.name} size={30} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.dim, fontSize: 13, fontWeight: "700" }}>{card.from.name}</Text>
        <Arrow size={18} color={colors.accent} />
        <Crest logo={card.to.logo} name={card.to.name} size={30} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.text, fontSize: 13, fontWeight: "800" }}>{card.to.name}</Text>
      </View>
    </Card>
  );
}

function Transfers() {
  const { t } = useApp();
  const { data, loading, error } = useAsync(() => api.getTransfers(), []);
  const [mode, setMode] = useState<"latest" | "top" | "rumors">("latest");
  if (loading) return <Loading label={t("جارٍ تحميل البيانات الحية…")} />;
  if (error || !data) return <Empty label={t("تعذّر التحديث، تحقق من الاتصال وحاول مرة أخرى")} />;
  const rows = data[mode];
  return (
    <View>
      <Segmented value={mode} onChange={setMode} items={[
        { id: "latest", label: t("أحدث الصفقات") }, { id: "top", label: t("الأغلى") }, { id: "rumors", label: t("إشاعات") },
      ]} />
      <View style={{ height: 14 }} />
      {rows.length ? rows.map((c) => <TransferRow key={c.id} card={c} />) : <Empty label={t("لا توجد بيانات بعد")} />}
    </View>
  );
}

export function NewsScreen() {
  const { colors, lang, t, go } = useApp();
  const [mode, setMode] = useState<"news" | "transfers">("news");
  const { data, loading, error } = useAsync(() => api.getNews({ lang, kind: "news" }), [lang]);
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 36 }}>
      <Text style={{ color: colors.text, fontSize: 24, fontWeight: "900", marginBottom: 12 }}>{t("الأخبار")}</Text>
      <Segmented value={mode} onChange={setMode} items={[{ id: "news", label: t("الأخبار") }, { id: "transfers", label: t("الانتقالات") }]} />
      <View style={{ height: 14 }} />
      {mode === "transfers" ? <Transfers /> : loading ? <Loading label={t("جارٍ تحميل الأخبار…")} />
        : error || !data?.news.length ? <Empty label={t("لا توجد أخبار متاحة حالياً.")} />
        : data.news.map((n) => (
          <Pressable key={n.id} onPress={() => go({ name: "article", item: n })} accessibilityRole="button" accessibilityLabel={n.headline}>
            <Card style={{ padding: 0, overflow: "hidden", marginBottom: 14 }}>
              {n.image ? <Image source={{ uri: n.image }} style={{ width: "100%", height: 190 }} resizeMode="cover" accessibilityLabel={n.headline} /> : null}
              <View style={{ padding: 14 }}>
                <Text style={{ color: colors.text, fontSize: 16, fontWeight: "800", lineHeight: 23 }}>{n.headline}</Text>
                <Text style={{ color: colors.dim, fontSize: 12, marginTop: 7 }}>{n.sourceName} · {dateLabel(n.publishedUtc, lang)}</Text>
              </View>
            </Card>
          </Pressable>
        ))}
    </ScrollView>
  );
}

export function ArticleScreen({ item }: { item: NewsItem }) {
  const { colors, lang, t } = useApp();
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
      {item.image ? <Image source={{ uri: item.image }} style={{ width: "100%", height: 230, borderRadius: 16 }} resizeMode="cover" accessibilityLabel={item.headline} /> : null}
      <Text style={{ color: colors.text, fontSize: 22, fontWeight: "900", lineHeight: 31, marginTop: 16 }}>{item.headline}</Text>
      <Text style={{ color: colors.dim, fontSize: 12, marginTop: 8 }}>{item.sourceName} · {dateLabel(item.publishedUtc, lang)}</Text>
      <Text style={{ color: colors.text, fontSize: 16, lineHeight: 27, marginTop: 16 }}>{item.body || item.description}</Text>
      <Pressable onPress={() => void Linking.openURL(item.url)} accessibilityRole="link" accessibilityLabel={t("قراءة الخبر عند المصدر")}
        style={{ marginTop: 22, backgroundColor: colors.accent, borderRadius: 14, padding: 14, alignItems: "center" }}>
        <Text style={{ color: colors.onAccent, fontWeight: "900" }}>{t("قراءة الخبر عند المصدر")}</Text>
      </Pressable>
    </ScrollView>
  );
}
