import type { Match, NewsItem } from "../data/api";

// One typed route union for the whole app. Adding a screen later (for
// example a predictions screen) is one line here plus one feature folder.
export type Route =
  | { name: "match"; match: Match }
  | { name: "team"; leagueId: string; teamId: string; teamName: string }
  | { name: "player"; playerName: string; teamName: string; leagueId?: string; espnId?: string | null; photo?: string | null }
  | { name: "league"; leagueId: string }
  | { name: "article"; item: NewsItem }
  | { name: "search" };

export type Tab = "matches" | "standings" | "scorers" | "favorites" | "news";
