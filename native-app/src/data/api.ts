// The only door between the screens and the data engine.
//
// Every feature imports `api` and the types below — never the engine
// directly. That is what lets a future module (paid predictions, accounts,
// a real backend) be added as one more client beside this one, without
// rewriting any screen.

import AsyncStorage from "@react-native-async-storage/async-storage";
import { Actions } from "./engine";
import { configureStorage, makeCtx } from "./runtime";

configureStorage(AsyncStorage);
const ctx = makeCtx();

export const api = {
  getAppData: () => Actions.getAppData(ctx, {}),
  refreshData: () => Actions.refreshData(ctx, {}),
  getNews: (args: { lang: "ar" | "en" | "fr"; kind: "news" | "transfers" }) => Actions.getNews(ctx, args),
  getTransfers: () => Actions.getTransfers(ctx, {}),
  getMatchDetail: (args: Parameters<typeof Actions.getMatchDetail>[1]) => Actions.getMatchDetail(ctx, args),
  getTeamPage: (args: { leagueId: string; teamId: string; teamName: string }) => Actions.getTeamPage(ctx, args),
  getPlayerPage: (args: { playerName: string; teamName: string }) => Actions.getPlayerPage(ctx, args),
  getPlayerStats: (args: { playerName: string; teamName: string; leagueId: string; espnId: string }) => Actions.getPlayerStats(ctx, args),
  toggleFavorite: (team: string) => Actions.toggleFavorite(ctx, { team }),
  saveFollowedTeams: (args: { selected: string[]; options: string[] }) => Actions.saveFollowedTeams(ctx, args),
  getGoldenBoot: () => Actions.getGoldenBoot(ctx, {}),
  getMoreLeagues: () => Actions.getMoreLeagues(ctx, {}),
  getExtraLeague: (leagueId: string) => Actions.getExtraLeague(ctx, { leagueId }),
  getNationalTeams: () => Actions.getNationalTeams(ctx, {}),
};

export type AppData = Awaited<ReturnType<typeof api.getAppData>>;
export type Match = AppData["matches"][number];
export type League = AppData["leagues"][number];
export type StandingRow = AppData["standings"][string][number];
export type ScorerRow = AppData["scorers"][string][number];
export type NewsItem = AppData["news"][number];
export type MatchDetail = Awaited<ReturnType<typeof api.getMatchDetail>>;
export type TeamPageData = Awaited<ReturnType<typeof api.getTeamPage>>;
export type PlayerPageData = Awaited<ReturnType<typeof api.getPlayerPage>>;
export type PlayerStatsData = Awaited<ReturnType<typeof api.getPlayerStats>>;
export type TransfersData = Awaited<ReturnType<typeof api.getTransfers>>;
export type TransferCard = TransfersData["latest"][number];
export type GoldenBootData = Awaited<ReturnType<typeof api.getGoldenBoot>>;
