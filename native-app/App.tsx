// Native football app shell: language first, then live data, bottom tabs
// and a typed screen stack. All features live in src/features/*, all data
// behind src/data/api.ts — this file only wires them together.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ActivityIndicator, BackHandler, Image, Modal, Pressable, ScrollView,
  Text, useColorScheme, View,
} from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import {
  ArrowLeft, ArrowRight, CalendarDays, ListOrdered, Newspaper, Search,
  Settings2, Star, Target,
} from "lucide-react-native";

import { AppContext, type AppState } from "./src/core/app-context";
import { LANGUAGE_NAMES, translate, type AppLang } from "./src/core/i18n";
import { DARK, LIGHT } from "./src/core/theme";
import { api, type AppData } from "./src/data/api";
import type { Route, Tab } from "./src/navigation/types";
import { Crest } from "./src/components/ui";
import { MatchesScreen } from "./src/features/matches/MatchesScreen";
import { LeagueScreen } from "./src/features/matches/LeagueScreen";
import { StandingsScreen } from "./src/features/standings/StandingsScreen";
import { ScorersScreen } from "./src/features/scorers/ScorersScreen";
import { FavoritesScreen } from "./src/features/favorites/FavoritesScreen";
import { ArticleScreen, NewsScreen } from "./src/features/news/NewsScreen";
import { MatchScreen } from "./src/features/match-detail/MatchScreen";
import { TeamScreen } from "./src/features/team/TeamScreen";
import { PlayerScreen } from "./src/features/player/PlayerScreen";
import { SearchScreen } from "./src/features/search/SearchScreen";

const LANG_KEY = "football-language-v1";
const THEME_KEY = "football-theme-v1";
const ONBOARDED_KEY = "football-onboarded-v1";
const globe = require("./assets/language-globe-ai.png") as number;
const sunIcon = require("./assets/theme-light-ai.png") as number;
const moonIcon = require("./assets/theme-dark-ai.png") as number;

export default function App() {
  const system = useColorScheme();
  const [lang, setLang] = useState<AppLang | null>(null);
  const [theme, setTheme] = useState<"light" | "dark" | null>(null);
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  const [data, setData] = useState<AppData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState<Tab>("matches");
  const [stack, setStack] = useState<Route[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);

  const dark = theme ? theme === "dark" : system === "dark";
  const colors = dark ? DARK : LIGHT;
  const activeLang: AppLang = lang ?? "ar";
  const rtl = activeLang === "ar";
  const t = useCallback((s: string) => translate(s, activeLang), [activeLang]);

  useEffect(() => {
    void (async () => {
      const [l, th, ob] = await Promise.all([
        AsyncStorage.getItem(LANG_KEY), AsyncStorage.getItem(THEME_KEY), AsyncStorage.getItem(ONBOARDED_KEY),
      ]);
      if (l === "ar" || l === "en" || l === "fr") setLang(l);
      if (th === "light" || th === "dark") setTheme(th);
      setOnboarded(ob === "1");
    })();
  }, []);

  const load = useCallback(async () => {
    try {
      const fresh = await api.getAppData();
      setData(fresh);
      setError(null);
      // Cache-first on the phone: stale data paints instantly, then a
      // background refresh replaces it (no server cron in a native app).
      if (fresh.asOf && Date.now() - new Date(fresh.asOf).getTime() > 10 * 60 * 1000) {
        void api.refreshData().then(async () => setData(await api.getAppData())).catch(() => undefined);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => { if (lang) void load(); }, [lang, load]);

  const back = useCallback(() => setStack((s) => s.slice(0, -1)), []);
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (settingsOpen) { setSettingsOpen(false); return true; }
      if (stack.length) { back(); return true; }
      return false;
    });
    return () => sub.remove();
  }, [stack.length, settingsOpen, back]);

  const state: AppState | null = useMemo(() => (data ? {
    data, lang: activeLang, rtl, t, colors, dark,
    go: (route) => setStack((s) => [...s, route]),
    back,
    toggleFavorite: async (team) => {
      const { favorites } = await api.toggleFavorite(team);
      setData((d) => (d ? { ...d, favorites } : d));
    },
    refresh: async () => {
      setRefreshing(true);
      try { await api.refreshData(); setData(await api.getAppData()); } catch { /* keep cache */ }
      setRefreshing(false);
    },
    refreshing,
  } : null), [data, activeLang, rtl, t, colors, dark, back, refreshing]);

  const chooseLanguage = async (next: AppLang) => {
    setLang(next);
    await AsyncStorage.setItem(LANG_KEY, next);
  };
  const chooseTheme = async (next: "light" | "dark") => {
    setTheme(next);
    await AsyncStorage.setItem(THEME_KEY, next);
  };

  const shell = (children: ReactNode) => (
    <SafeAreaProvider>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg, direction: rtl ? "rtl" : "ltr" }} edges={["top", "left", "right"]}>
        <StatusBar style={dark ? "light" : "dark"} />
        {children}
      </SafeAreaView>
    </SafeAreaProvider>
  );

  // 1) Language first, simple and matching the app's own colours.
  if (!lang) {
    return shell(
      <View style={{ flex: 1, justifyContent: "center", padding: 28 }}>
        <Image source={globe} style={{ width: 76, height: 76, alignSelf: "center" }} resizeMode="contain" />
        <Text style={{ color: colors.text, fontSize: 24, fontWeight: "900", textAlign: "center", marginTop: 18 }}>اختر لغتك</Text>
        <Text style={{ color: colors.dim, textAlign: "center", marginTop: 6 }}>Choose your language · Choisissez votre langue</Text>
        <View style={{ gap: 12, marginTop: 30 }}>
          {LANGUAGE_NAMES.map((l) => (
            <Pressable key={l.id} onPress={() => void chooseLanguage(l.id)} accessibilityRole="button" accessibilityLabel={l.label}
              style={{ backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: 16, padding: 18, alignItems: "center" }}>
              <Text style={{ color: colors.text, fontSize: 18, fontWeight: "900" }}>{l.label}</Text>
            </Pressable>
          ))}
        </View>
      </View>,
    );
  }

  if (!data || !state) {
    return shell(
      <View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: 32, gap: 16 }}>
        <ActivityIndicator size="large" color={colors.accent} />
        <Text style={{ color: colors.text, fontSize: 17, fontWeight: "800", textAlign: "center" }}>{t("جارٍ تحميل البيانات الحية…")}</Text>
        <Text style={{ color: colors.dim, textAlign: "center", lineHeight: 21 }}>{error ?? t("أول مرة قد يستغرق التحميل قليلاً، ثم تُحفظ البيانات على هاتفك.")}</Text>
        {error ? (
          <Pressable onPress={() => void load()} accessibilityRole="button" accessibilityLabel={t("إعادة المحاولة")}
            style={{ backgroundColor: colors.accent, borderRadius: 14, paddingHorizontal: 22, paddingVertical: 13 }}>
            <Text style={{ color: colors.onAccent, fontWeight: "900" }}>{t("إعادة المحاولة")}</Text>
          </Pressable>
        ) : null}
      </View>,
    );
  }

  // 2) Favourite teams, once, skippable.
  if (onboarded === false) {
    const teams = data.leagues.flatMap((l) => (data.standings[l.id] ?? []).slice(0, 10).map((r) => ({ ...r, leagueId: l.id })));
    const finish = async (save: boolean) => {
      if (save && picked.length) {
        const { favorites } = await api.saveFollowedTeams({ selected: picked, options: teams.map((x) => x.team) });
        setData((d) => (d ? { ...d, favorites } : d));
      }
      await AsyncStorage.setItem(ONBOARDED_KEY, "1");
      setOnboarded(true);
    };
    return shell(
      <AppContext.Provider value={state}>
        <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40 }}>
          <Text style={{ color: colors.text, fontSize: 23, fontWeight: "900" }}>{t("اختر فرقك المفضلة")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 18 }}>
            {teams.map((team) => {
              const active = picked.includes(team.team);
              return (
                <Pressable key={`${team.leagueId}-${team.team}`}
                  onPress={() => setPicked((p) => (active ? p.filter((x) => x !== team.team) : [...p, team.team]))}
                  accessibilityRole="button" accessibilityLabel={team.team}
                  style={{ width: "31%", alignItems: "center", gap: 7, padding: 12, borderRadius: 16, backgroundColor: active ? colors.accentSoft : colors.surface, borderWidth: active ? 2 : 1, borderColor: active ? colors.accent : colors.border }}>
                  <Crest logo={team.logo} name={team.team} size={44} />
                  <Text numberOfLines={2} style={{ color: colors.text, fontSize: 11, fontWeight: "700", textAlign: "center" }}>{team.team}</Text>
                </Pressable>
              );
            })}
          </View>
          <Pressable onPress={() => void finish(true)} accessibilityRole="button" accessibilityLabel={t("متابعة")}
            style={{ backgroundColor: colors.accent, borderRadius: 16, padding: 16, alignItems: "center", marginTop: 24 }}>
            <Text style={{ color: colors.onAccent, fontWeight: "900", fontSize: 16 }}>{t("متابعة")}</Text>
          </Pressable>
          <Pressable onPress={() => void finish(false)} accessibilityRole="button" accessibilityLabel={t("تخطي")} style={{ padding: 14, alignItems: "center" }}>
            <Text style={{ color: colors.dim, fontWeight: "800" }}>{t("تخطي")}</Text>
          </Pressable>
        </ScrollView>
      </AppContext.Provider>,
    );
  }

  const route = stack[stack.length - 1];
  const BackIcon = rtl ? ArrowRight : ArrowLeft;
  const tabs: Array<{ id: Tab; label: string; Icon: typeof CalendarDays }> = [
    { id: "matches", label: t("المباريات"), Icon: CalendarDays },
    { id: "standings", label: t("الترتيب"), Icon: ListOrdered },
    { id: "scorers", label: t("الهدافون"), Icon: Target },
    { id: "favorites", label: t("فرقي"), Icon: Star },
    { id: "news", label: t("الأخبار"), Icon: Newspaper },
  ];

  return shell(
    <AppContext.Provider value={state}>
      {/* Header: full-width search, one small settings button */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, paddingTop: 10, paddingBottom: 6 }}>
        {route ? (
          <Pressable onPress={back} accessibilityRole="button" accessibilityLabel={t("رجوع")}
            style={{ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border }}>
            <BackIcon size={21} color={colors.text} />
          </Pressable>
        ) : null}
        <Pressable onPress={() => state.go({ name: "search" })} accessibilityRole="button" accessibilityLabel={t("ابحث عن فريق، لاعب، دوري أو منتخب…")}
          style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 9, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: 999, paddingHorizontal: 16, height: 46 }}>
          <Search size={19} color={colors.dim} />
          <Text numberOfLines={1} style={{ flex: 1, color: colors.dim, fontSize: 13 }}>{t("ابحث عن فريق، لاعب، دوري أو منتخب…")}</Text>
        </Pressable>
        <Pressable onPress={() => setSettingsOpen(true)} accessibilityRole="button" accessibilityLabel={t("اللغة والمظهر")}
          style={{ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border }}>
          <Settings2 size={20} color={colors.text} />
        </Pressable>
      </View>

      <View style={{ flex: 1 }}>
        {route?.name === "match" ? <MatchScreen match={route.match} />
          : route?.name === "team" ? <TeamScreen leagueId={route.leagueId} teamId={route.teamId} teamName={route.teamName} />
          : route?.name === "player" ? <PlayerScreen playerName={route.playerName} teamName={route.teamName} leagueId={route.leagueId} espnId={route.espnId} photo={route.photo} />
          : route?.name === "league" ? <LeagueScreen leagueId={route.leagueId} />
          : route?.name === "article" ? <ArticleScreen item={route.item} />
          : route?.name === "search" ? <SearchScreen />
          : tab === "matches" ? <MatchesScreen />
          : tab === "standings" ? <StandingsScreen />
          : tab === "scorers" ? <ScorersScreen />
          : tab === "favorites" ? <FavoritesScreen />
          : <NewsScreen />}
      </View>

      <SafeAreaView edges={["bottom"]} style={{ backgroundColor: colors.surface, borderTopWidth: 1, borderTopColor: colors.border }}>
        <View style={{ flexDirection: "row", paddingHorizontal: 6, paddingTop: 7 }}>
          {tabs.map(({ id, label, Icon }) => {
            const active = tab === id && !route;
            return (
              <Pressable key={id} onPress={() => { setStack([]); setTab(id); }} accessibilityRole="button" accessibilityLabel={label}
                style={{ flex: 1, alignItems: "center", gap: 3, paddingVertical: 6 }}>
                <View style={{ paddingHorizontal: 16, paddingVertical: 4, borderRadius: 999, backgroundColor: active ? colors.accentSoft : "transparent" }}>
                  <Icon size={21} color={active ? colors.accent : colors.dim} />
                </View>
                <Text style={{ color: active ? colors.accent : colors.dim, fontSize: 11, fontWeight: "800" }}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
      </SafeAreaView>

      <Modal visible={settingsOpen} transparent animationType="slide" onRequestClose={() => setSettingsOpen(false)}>
        <Pressable style={{ flex: 1, backgroundColor: "rgba(0,0,0,.45)" }} onPress={() => setSettingsOpen(false)} accessibilityLabel={t("إغلاق")} />
        <View style={{ backgroundColor: colors.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 22, direction: rtl ? "rtl" : "ltr" }}>
          <Text style={{ color: colors.text, fontSize: 18, fontWeight: "900", marginBottom: 16 }}>{t("اللغة والمظهر")}</Text>
          <View style={{ flexDirection: "row", gap: 10 }}>
            {([{ id: "light" as const, icon: sunIcon, label: t("فاتح") }, { id: "dark" as const, icon: moonIcon, label: t("داكن") }]).map((o) => (
              <Pressable key={o.id} onPress={() => void chooseTheme(o.id)} accessibilityRole="button" accessibilityLabel={o.label}
                style={{ flex: 1, alignItems: "center", gap: 8, padding: 14, borderRadius: 16, borderWidth: (dark ? "dark" : "light") === o.id ? 2 : 1, borderColor: (dark ? "dark" : "light") === o.id ? colors.accent : colors.border }}>
                <Image source={o.icon} style={{ width: 44, height: 44 }} resizeMode="contain" />
                <Text style={{ color: colors.text, fontWeight: "800" }}>{o.label}</Text>
              </Pressable>
            ))}
          </View>
          <View style={{ gap: 9, marginTop: 18, marginBottom: 14 }}>
            {LANGUAGE_NAMES.map((l) => (
              <Pressable key={l.id} onPress={() => { void chooseLanguage(l.id); setSettingsOpen(false); }} accessibilityRole="button" accessibilityLabel={l.label}
                style={{ padding: 15, borderRadius: 14, borderWidth: activeLang === l.id ? 2 : 1, borderColor: activeLang === l.id ? colors.accent : colors.border, alignItems: "center" }}>
                <Text style={{ color: colors.text, fontWeight: "900" }}>{l.label}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      </Modal>
    </AppContext.Provider>,
  );
}
