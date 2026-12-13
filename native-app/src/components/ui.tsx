import { useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Star } from "lucide-react-native";
import { useApp } from "../core/app-context";

export function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";
}

/** Club crest / league badge with a monogram fallback — never a broken box. */
export function Crest({ logo, name, size = 30 }: { logo: string | null; name: string; size?: number }) {
  const { colors } = useApp();
  const [failed, setFailed] = useState(false);
  if (!logo || failed) {
    return (
      <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.surface2, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ color: colors.dim, fontSize: size * 0.34, fontWeight: "800" }}>{initials(name)}</Text>
      </View>
    );
  }
  return <Image source={{ uri: logo }} onError={() => setFailed(true)} resizeMode="contain" style={{ width: size, height: size }} accessibilityLabel={name} />;
}

/** Circular official player portrait; initials when no free source has one. */
export function Headshot({ photo, name, size = 52 }: { photo: string | null; name: string; size?: number }) {
  const { colors } = useApp();
  const [failed, setFailed] = useState(false);
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.accentSoft, borderWidth: 1, borderColor: colors.border, overflow: "hidden", alignItems: "center", justifyContent: "center" }}>
      {photo && !failed ? (
        <Image source={{ uri: photo }} onError={() => setFailed(true)} resizeMode="cover" style={{ width: size, height: size * 1.18, marginTop: -size * 0.02 }} accessibilityLabel={name} />
      ) : (
        <Text style={{ color: colors.accent, fontSize: size * 0.32, fontWeight: "800" }}>{initials(name)}</Text>
      )}
    </View>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: object }) {
  const { colors } = useApp();
  return <View style={[{ backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, borderRadius: 16, padding: 14 }, style]}>{children}</View>;
}

export function SectionTitle({ children }: { children: ReactNode }) {
  const { colors } = useApp();
  return <Text style={{ color: colors.text, fontSize: 19, fontWeight: "800", marginTop: 18, marginBottom: 10 }}>{children}</Text>;
}

export function Loading({ label }: { label?: string }) {
  const { colors } = useApp();
  return (
    <View style={{ padding: 36, alignItems: "center", gap: 12 }}>
      <ActivityIndicator color={colors.accent} size="large" />
      {label ? <Text style={{ color: colors.dim, textAlign: "center" }}>{label}</Text> : null}
    </View>
  );
}

export function Empty({ label }: { label: string }) {
  const { colors } = useApp();
  return <Text style={{ color: colors.dim, textAlign: "center", padding: 28, fontSize: 15 }}>{label}</Text>;
}

/** Horizontal chip strip (leagues, filters). */
export function Chips<T extends string>({ items, value, onChange }: {
  items: Array<{ id: T; label: string; logo?: string | null }>;
  value: T; onChange: (id: T) => void;
}) {
  const { colors } = useApp();
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingVertical: 4, flexDirection: "row" }}>
      {items.map((item) => {
        const active = item.id === value;
        return (
          <Pressable key={item.id} onPress={() => onChange(item.id)} accessibilityRole="button" accessibilityLabel={item.label}
            style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 13, paddingVertical: 8, borderRadius: 999, backgroundColor: active ? colors.accent : colors.surface, borderWidth: 1, borderColor: active ? colors.accent : colors.border }}>
            {item.logo !== undefined ? <Crest logo={item.logo} name={item.label} size={20} /> : null}
            <Text style={{ color: active ? colors.onAccent : colors.text, fontWeight: "700", fontSize: 13 }}>{item.label}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

export function Segmented<T extends string>({ items, value, onChange }: {
  items: Array<{ id: T; label: string }>; value: T; onChange: (id: T) => void;
}) {
  const { colors } = useApp();
  return (
    <View style={{ flexDirection: "row", backgroundColor: colors.surface2, borderRadius: 999, padding: 4, gap: 4 }}>
      {items.map((item) => {
        const active = item.id === value;
        return (
          <Pressable key={item.id} onPress={() => onChange(item.id)} accessibilityRole="button" accessibilityLabel={item.label}
            style={{ flex: 1, paddingVertical: 9, borderRadius: 999, alignItems: "center", backgroundColor: active ? colors.accent : "transparent" }}>
            <Text numberOfLines={1} style={{ color: active ? colors.onAccent : colors.dim, fontWeight: "800", fontSize: 13 }}>{item.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function FavStar({ team }: { team: string }) {
  const { data, colors, toggleFavorite, t } = useApp();
  const active = data.favorites.includes(team);
  return (
    <Pressable onPress={() => void toggleFavorite(team)} hitSlop={10} accessibilityRole="button" accessibilityLabel={`${t("المفضلة")} ${team}`}>
      <Star size={20} color={active ? colors.gold : colors.dim} fill={active ? colors.gold : "transparent"} />
    </Pressable>
  );
}

export const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, paddingBottom: 36 },
  row: { flexDirection: "row", alignItems: "center" },
});
