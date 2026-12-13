import { createContext, useContext } from "react";
import type { AppData } from "../data/api";
import type { Route } from "../navigation/types";
import type { AppLang } from "./i18n";
import type { Colors } from "./theme";

export interface AppState {
  data: AppData;
  lang: AppLang;
  rtl: boolean;
  t: (arabic: string) => string;
  colors: Colors;
  dark: boolean;
  go: (route: Route) => void;
  back: () => void;
  toggleFavorite: (team: string) => Promise<void>;
  refresh: () => Promise<void>;
  refreshing: boolean;
}

export const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp outside AppContext");
  return value;
}

/** League display name in the chosen language. */
export function leagueName(data: AppData, leagueId: string, lang: AppLang): string {
  const league = data.leagues.find((l) => l.id === leagueId);
  if (!league) return leagueId;
  return lang === "ar" ? league.nameAr : league.nameEn;
}
