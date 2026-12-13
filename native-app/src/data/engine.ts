// Live-data engine for the native football app.
//
// This is the same data logic as the Muse version, running on the phone:
// a native app is not bound by browser CORS, so it calls the free public
// APIs directly and caches snapshot rows on device (see runtime.ts).
// Keep UI code out of this file — features talk to it only through
// `src/data/api.ts`, so a future module (for example paid predictions)
// can be added beside it without touching the screens.
//
// Data comes from two real, free, key-less public APIs, fetched server-side:
//   - ESPN public JSON API (site.api.espn.com): scoreboard (two-week
//     window), standings, top scorers, news and per-match summaries
//     (key events, lineups, venue) for the big five European leagues and
//     the UEFA Champions League.
//   - TheSportsDB free API (public test key 123): the Moroccan Botola,
//     which ESPN does not carry. The free lookuptable only returns the
//     top 5, so the full Botola table is computed here from every round's
//     results (eventsround), which also yields each team's recent form.
// `refreshData` fetches everything and overwrites one snapshot row in
// ctx.db; `getAppData` serves that snapshot and refreshes it inline when
// it is older than 10 minutes, so the app is current whenever it opens.
// `getMatchDetail` fetches one match's summary on demand and caches it in
// the same snapshots table (long TTL for finished matches).

import {
  defineAction,
  eq,
  schema,
  z,
  type ActionsModule,
  type Ctx,
} from "./runtime";

// ---------------------------------------------------------------------------
// Shared payload shapes (also the response contract for getAppData)
// ---------------------------------------------------------------------------

const teamSide = z.object({
  name: z.string(),
  shortName: z.string().nullable(),
  logo: z.string().nullable(),
  score: z.number().nullable(),
  winner: z.boolean(),
  // Source-API team id (ESPN team id / TheSportsDB idTeam), used to open
  // the team page. Defaulted so older snapshots still parse.
  teamId: z.string().nullable().default(null),
});

const matchObj = z.object({
  id: z.string(),
  leagueId: z.string(),
  // Raw event id at the source API, used by getMatchDetail. Defaulted so
  // snapshots written by the previous build still parse.
  sourceId: z.string().default(""),
  kickoffUtc: z.string(),
  state: z.enum(["pre", "in", "post"]),
  statusLabel: z.string(),
  clock: z.string().nullable(),
  round: z.string().nullable(),
  home: teamSide,
  away: teamSide,
});

// Home / away split, only where the source really provides it: the
// Botola table is computed here from every round, so its splits are
// exact; ESPN's standings feed carries no home/away fields at all
// (verified 2026-12-13), so those leagues stay null rather than
// showing a split guessed from the two-week match window.
const standingSplit = z
  .object({
    played: z.number(),
    won: z.number(),
    drawn: z.number(),
    lost: z.number(),
    gf: z.number(),
    ga: z.number(),
    points: z.number(),
  })
  .nullable()
  .default(null);

const standingRow = z.object({
  rank: z.number(),
  team: z.string(),
  teamId: z.string().nullable().default(null),
  logo: z.string().nullable(),
  played: z.number(),
  won: z.number(),
  drawn: z.number(),
  lost: z.number(),
  gf: z.number(),
  ga: z.number(),
  gd: z.number(),
  points: z.number(),
  form: z.string().nullable(),
  home: standingSplit,
  away: standingSplit,
});

// How a player photo is framed, so the client can crop a circle around
// the face with headroom instead of guessing: "portrait" is the Premier
// League's current-season official portrait, "cutout" is TheSportsDB's
// transparent current-kit portrait. "botola" is a Moroccan squad portrait,
// "saudi" a Saudi Pro League squad portrait and "scores365" the current
// club portrait 365Scores carries beside its published team of the round.
// No other player-photo kinds in the app — no press thumbs, no Wikipedia
// pictures (suits, costumes, old kits), no stale ESPN headshots.
const photoKind = z
  .enum(["portrait", "cutout", "botola", "saudi", "scores365"])
  .nullable()
  .default(null);
type PhotoKindT = z.infer<typeof photoKind>;

const scorerRow = z.object({
  player: z.string(),
  team: z.string(),
  goals: z.number(),
  assists: z.number().nullable(),
  matches: z.number().nullable(),
  // Current-season kit portrait owned in ctx.blobs (Premier League
  // official portrait or TheSportsDB cutout at the player's current
  // club); null only when no free source has one, and the UI then shows
  // initials rather than a non-football picture.
  photo: z.string().nullable().default(null),
  photoKind,
  // ESPN athlete id, so the player page can load his real season stats
  // and matches without a name search.
  espnId: z.string().nullable().default(null),
});

// Playmaker (assists) leaders — same ESPN statistics feed, other category.
const playmakerRow = z.object({
  player: z.string(),
  team: z.string(),
  assists: z.number(),
  goals: z.number().nullable(),
  matches: z.number().nullable(),
  photo: z.string().nullable().default(null),
  photoKind,
  espnId: z.string().nullable().default(null),
});

const newsItem = z.object({
  id: z.string(),
  leagueId: z.string().nullable(),
  headline: z.string(),
  description: z.string(),
  publishedUtc: z.string(),
  url: z.string(),
  image: z.string().nullable(),
  // Article language and the publishing source's display name. Defaulted
  // so snapshots cached by the previous build still parse.
  lang: z.enum(["ar", "en", "fr"]).default("en"),
  sourceName: z.string().default("ESPN"),
  // The article text the source itself publishes in its feed, for
  // reading inside the app: the feed's full content where it carries
  // one (fullText), otherwise its whole excerpt, never invented.
  body: z.string().default(""),
  fullText: z.boolean().default(false),
});

const leagueObj = z.object({
  id: z.string(),
  nameAr: z.string(),
  nameEn: z.string(),
  logo: z.string().nullable(),
});

const payloadSchema = z.object({
  leagues: z.array(leagueObj),
  matches: z.array(matchObj),
  standings: z.record(z.string(), z.array(standingRow)),
  scorers: z.record(z.string(), z.array(scorerRow)),
  // Assists leaders per league. Defaulted so older snapshots still parse.
  playmakers: z.record(z.string(), z.array(playmakerRow)).default({}),
  news: z.array(newsItem),
});

type Payload = z.infer<typeof payloadSchema>;
type Match = z.infer<typeof matchObj>;
type StandingRow = z.infer<typeof standingRow>;
type ScorerRow = z.infer<typeof scorerRow>;
type NewsItem = z.infer<typeof newsItem>;

const appDataResponse = payloadSchema.extend({
  asOf: z.string().nullable(),
  hasData: z.boolean(),
  favorites: z.array(z.string()),
});

// ---------------------------------------------------------------------------
// Match detail shapes
// ---------------------------------------------------------------------------

const detailEvent = z.object({
  minute: z.string(),
  kind: z.enum(["goal", "yellow", "red", "sub", "other"]),
  team: z.string().nullable(),
  text: z.string(),
});

const lineupPlayer = z.object({
  name: z.string(),
  // Last / web name shown under the headshot on the pitch.
  shortName: z.string().nullable().default(null),
  jersey: z.string().nullable(),
  position: z.string().nullable(),
  // Real photo owned by the artifact (Premier League / TheSportsDB /
  // ESPN), null only when no free source has one.
  photo: z.string().nullable().default(null),
  cutout: z.boolean().default(false),
  photoKind,
  espnId: z.string().nullable().default(null),
  formationPlace: z.number().nullable().default(null),
  // The source's own pitch place when it publishes one (365Scores
  // yardFormation for the Botola: line 0 at his goal to 100 up front,
  // side 0 on his left flank to 100 on his right). Null elsewhere, and
  // the pitch then keeps deriving rows from the formation as before.
  pitchLine: z.number().nullable().default(null),
  pitchSide: z.number().nullable().default(null),
  goals: z.number().default(0),
  assists: z.number().default(0),
  yellow: z.boolean().default(false),
  red: z.boolean().default(false),
  subbedIn: z.boolean().default(false),
  subbedOut: z.boolean().default(false),
  // Raw per-player match stats (ESPN) and the rating calculated from
  // them. No free source publishes official player ratings for these
  // leagues, so the rating is ours and the UI labels it as calculated.
  played: z.boolean().default(false),
  shots: z.number().default(0),
  shotsOnTarget: z.number().default(0),
  saves: z.number().default(0),
  fouls: z.number().default(0),
  foulsSuffered: z.number().default(0),
  ownGoals: z.number().default(0),
  offsides: z.number().default(0),
  goalsConceded: z.number().default(0),
  rating: z.number().nullable().default(null),
});

const coachObj = z.object({
  name: z.string(),
  photo: z.string().nullable(),
});

// A player the source lists as injured, suspended or doubtful
// (Fantasy Premier League availability feed, Premier League only).
const unavailablePlayer = z.object({
  name: z.string(),
  shortName: z.string().nullable().default(null),
  jersey: z.string().nullable().default(null),
  photo: z.string().nullable().default(null),
  photoKind,
  status: z.enum(["injured", "suspended", "doubtful"]),
  note: z.string().nullable().default(null),
});

const lineupSide = z.object({
  team: z.string(),
  teamId: z.string().nullable().default(null),
  homeAway: z.enum(["home", "away"]).default("home"),
  formation: z.string().nullable(),
  // "official" = the XI the source published for this match;
  // "predicted" = the club's most recent official XI, with known
  // unavailable players replaced from earlier matches.
  kind: z.enum(["official", "predicted"]).default("official"),
  // For a predicted XI: the match it is based on ("Arsenal at
  // Tottenham Hotspur · 2026-12-06"), so the label stays honest.
  basedOn: z.string().nullable().default(null),
  starters: z.array(lineupPlayer),
  subs: z.array(lineupPlayer).default([]),
  coach: coachObj.nullable().default(null),
  unavailable: z.array(unavailablePlayer).default([]),
});

const statRow = z.object({
  label: z.string(),
  home: z.number(),
  away: z.number(),
  percent: z.boolean(),
});

// One past meeting between the two clubs (ESPN seasonseries) or one entry
// of a team's recent-games list (ESPN lastFiveGames).
const miniMatch = z.object({
  dateUtc: z.string(),
  competition: z.string().nullable(),
  homeName: z.string(),
  awayName: z.string(),
  homeLogo: z.string().nullable(),
  awayLogo: z.string().nullable(),
  homeScore: z.number().nullable(),
  awayScore: z.number().nullable(),
});

const h2hBlock = z.object({
  summary: z.string().nullable(),
  homeWins: z.number(),
  draws: z.number(),
  awayWins: z.number(),
  matches: z.array(miniMatch),
});

const lastFiveSide = z.object({
  team: z.string(),
  // The side's own real crest (ESPN sends it on lastFiveGames[].team);
  // defaulted so detail rows cached by the previous build still parse.
  logo: z.string().nullable().default(null),
  games: z.array(
    miniMatch.extend({ result: z.enum(["W", "D", "L"]).nullable() }),
  ),
});

const matchDetailResponse = z.object({
  found: z.boolean(),
  available: z.boolean(),
  venue: z.string().nullable(),
  city: z.string().nullable(),
  events: z.array(detailEvent),
  lineups: z.array(lineupSide),
  // Match statistics (possession, shots, corners…) from the ESPN boxscore.
  // Defaulted so detail rows cached by the previous build still parse.
  stats: z.array(statRow).default([]),
  // Head-to-head: the clubs' recent meetings (ESPN seasonseries).
  h2h: h2hBlock.nullable().default(null),
  // Each side's last five matches across all competitions (ESPN
  // lastFiveGames), with the result from that side's point of view.
  lastFive: z.array(lastFiveSide).default([]),
  // When the lineups were last checked against the source, so the UI
  // can say how fresh a predicted / official XI is.
  lineupCheckedAt: z.string().nullable().default(null),
});

type MatchDetail = z.infer<typeof matchDetailResponse>;
type DetailEvent = z.infer<typeof detailEvent>;

// ---------------------------------------------------------------------------
// Team page shapes
// ---------------------------------------------------------------------------

const squadPlayer = z.object({
  name: z.string(),
  jersey: z.string().nullable(),
  position: z.string().nullable(),
  age: z.number().nullable(),
  nationality: z.string().nullable(),
  photo: z.string().nullable(),
  // True when the photo is a transparent-background cutout.
  cutout: z.boolean().default(false),
  photoKind,
  espnId: z.string().nullable().default(null),
});

const teamPageResponse = z.object({
  found: z.boolean(),
  name: z.string(),
  logo: z.string().nullable(),
  recordSummary: z.string().nullable(),
  standingSummary: z.string().nullable(),
  stadium: z.string().nullable(),
  formedYear: z.number().nullable(),
  lastMatches: z.array(matchObj),
  nextMatches: z.array(matchObj),
  squad: z.array(squadPlayer),
  // Current head coach (Wikipedia infobox, photo from TheSportsDB or
  // Wikimedia) and known unavailable players (Premier League feed).
  coach: coachObj.nullable().default(null),
  unavailable: z.array(unavailablePlayer).default([]),
});

type TeamPage = z.infer<typeof teamPageResponse>;
type SquadPlayer = z.infer<typeof squadPlayer>;

// ---------------------------------------------------------------------------
// Player page shapes (TheSportsDB lookupplayer / searchplayers)
// ---------------------------------------------------------------------------

const playerPageResponse = z.object({
  found: z.boolean(),
  name: z.string(),
  team: z.string().nullable(),
  teamId: z.string().nullable(),
  position: z.string().nullable(),
  nationality: z.string().nullable(),
  born: z.string().nullable(),
  age: z.number().nullable(),
  height: z.string().nullable(),
  weight: z.string().nullable(),
  jersey: z.string().nullable(),
  wage: z.string().nullable(),
  photo: z.string().nullable(),
  photoKind,
  banner: z.string().nullable(),
  description: z.string().nullable(),
  socials: z.array(z.object({ label: z.string(), url: z.string() })),
  // Only for a Golden Shoe / world-scorers player whom the general
  // player sources do not know: the real league and scorer total from
  // the race he was opened from, so his page is useful without
  // inventing a biography or career.
  scorerRace: z
    .object({
      leagueNameAr: z.string(),
      goals: z.number(),
      factor: z.number().nullable(),
      points: z.number().nullable(),
    })
    .nullable()
    .default(null),
  // Season-by-season career statistics from the player's Wikipedia
  // "Appearances and goals" tables (all competitions), plus club and
  // senior-national-team totals. Null when no verified table exists;
  // assists are not published in those tables, so none are invented.
  career: z
    .object({
      seasons: z.array(
        z.object({
          season: z.string(),
          club: z.string(),
          division: z.string().nullable(),
          apps: z.number().nullable(),
          goals: z.number().nullable(),
          leagueApps: z.number().nullable(),
          leagueGoals: z.number().nullable(),
          // Per-competition breakdown exactly as the source table
          // publishes it (league, national cup, Europe…), and the
          // club's crest when TheSportsDB knows the club.
          competitions: z
            .array(
              z.object({
                name: z.string(),
                apps: z.number().nullable(),
                goals: z.number().nullable(),
                // That competition's real badge, owned in ctx.blobs,
                // when the row can be identified exactly.
                logo: z.string().nullable().default(null),
              }),
            )
            .default([]),
          divisionLogo: z.string().nullable().default(null),
          clubLogo: z.string().nullable().default(null),
        }),
      ),
      // First-team club totals only: the source table's own career-total
      // row also counts reserve and youth sides (Sporting CP B,
      // Barcelona B, Bryne 2…), which no senior career total includes.
      clubApps: z.number().nullable(),
      clubGoals: z.number().nullable(),
      // The latest senior national team, plus the summed senior totals
      // below it. Youth and Olympic teams never enter either number.
      nationalTeam: z.string().nullable(),
      nationalApps: z.number().nullable(),
      nationalGoals: z.number().nullable(),
      // Every senior national team on its own line, in source order, so
      // a player who switched countries (Spain then Morocco) never has
      // one country's matches labelled as the other's.
      nationalTeams: z
        .array(
          z.object({
            team: z.string(),
            apps: z.number().nullable(),
            goals: z.number().nullable(),
            logo: z.string().nullable().default(null),
          }),
        )
        .default([]),
      // The senior national team's real badge, owned in ctx.blobs.
      nationalLogo: z.string().nullable().default(null),
      // Senior national-team assists summed from ESPN's per-competition
      // statistics; null when ESPN does not cover the player well enough.
      nationalAssists: z.number().nullable().default(null),
      // Senior club moves from the same verified Wikipedia article's
      // infobox. A fee is present only when the article text states it
      // for that destination and year; otherwise it stays null.
      transfers: z.array(z.object({
        year: z.string(),
        from: z.string(),
        to: z.string(),
        kind: z.enum(["transfer", "loan", "free"]),
        fee: z.string().nullable(),
      })).default([]),
      sourceUrl: z.string(),
    })
    .nullable()
    .default(null),
});

type PlayerPage = z.infer<typeof playerPageResponse>;

// Real per-competition season statistics and recent matches from ESPN's
// core API (sports.core.api.espn.com). Heatmaps, shot maps and xG are
// not published by any free source here, so they are absent by design
// and the UI says so; the rating is calculated from the real stats with
// the same weights as the match ratings, and labelled as calculated.
const playerStatsResponse = z.object({
  found: z.boolean(),
  competitions: z.array(
    z.object({
      leagueId: z.string(),
      leagueNameAr: z.string(),
      // The competition's real badge, owned in ctx.blobs, for the
      // in-app competition-and-season picker.
      leagueLogo: z.string().nullable().default(null),
      seasons: z.array(
        z.object({
          year: z.number(),
          label: z.string(),
          rating: z.number().nullable(),
          stats: z.record(z.string(), z.number()),
        }),
      ),
    }),
  ),
  matches: z.array(
    z.object({
      id: z.string(),
      competition: z.string(),
      // The competition's real badge from the same ESPN summary, owned
      // in ctx.blobs like every other image; null keeps the monogram.
      competitionId: z.string().default(""),
      competitionLogo: z.string().nullable().default(null),
      dateUtc: z.string(),
      state: z.enum(["pre", "in", "post"]).default("post"),
      homeName: z.string(),
      awayName: z.string(),
      homeLogo: z.string().nullable(),
      awayLogo: z.string().nullable(),
      homeScore: z.number().nullable(),
      awayScore: z.number().nullable(),
      starter: z.boolean(),
      goals: z.number(),
      assists: z.number(),
      shots: z.number(),
      yellow: z.boolean(),
      red: z.boolean(),
      rating: z.number().nullable(),
      // Highest calculated rating of both squads, finished matches only.
      motm: z.boolean().default(false),
    }),
  ),
});

type PlayerStats = z.infer<typeof playerStatsResponse>;

// ---------------------------------------------------------------------------
// League catalogue
// ---------------------------------------------------------------------------

interface LeagueDef {
  id: string;
  nameAr: string;
  nameEn: string;
  espn?: string;
  tsdb?: string;
}

const LEAGUES: LeagueDef[] = [
  { id: "botola", nameAr: "البطولة المغربية", nameEn: "Botola Pro", tsdb: "4520" },
  { id: "eng.1", nameAr: "الدوري الإنجليزي", nameEn: "Premier League", espn: "eng.1" },
  { id: "esp.1", nameAr: "الدوري الإسباني", nameEn: "LaLiga", espn: "esp.1" },
  { id: "ita.1", nameAr: "الدوري الإيطالي", nameEn: "Serie A", espn: "ita.1" },
  { id: "ger.1", nameAr: "الدوري الألماني", nameEn: "Bundesliga", espn: "ger.1" },
  { id: "fra.1", nameAr: "الدوري الفرنسي", nameEn: "Ligue 1", espn: "fra.1" },
  { id: "uefa.champions", nameAr: "دوري أبطال أوروبا", nameEn: "Champions League", espn: "uefa.champions" },
  { id: "ksa.1", nameAr: "الدوري السعودي", nameEn: "Saudi Pro League", espn: "ksa.1" },
];

// The «المزيد» catalogue behind the main-leagues strip in the standings
// and season-stars tabs: real ESPN leagues loaded on demand (table,
// scorers, playmakers, badge), never part of the two-week snapshot, so
// the app's own refresh stays as light as it was. Every slug here was
// verified live 2026-12-13 to answer with a full single-table standings
// feed, goals/assists leaders and a real league badge (MLS and Argentina
// are left out: ESPN splits them into conferences, so one table would
// be half a league; Denmark's badge is ESPN's default placeholder).
const EXTRA_LEAGUES: LeagueDef[] = [
  { id: "uefa.europa", nameAr: "الدوري الأوروبي", nameEn: "UEFA Europa League", espn: "uefa.europa" },
  { id: "uefa.europa.conf", nameAr: "دوري المؤتمر الأوروبي", nameEn: "UEFA Conference League", espn: "uefa.europa.conf" },
  { id: "por.1", nameAr: "الدوري البرتغالي", nameEn: "Primeira Liga", espn: "por.1" },
  { id: "ned.1", nameAr: "الدوري الهولندي", nameEn: "Eredivisie", espn: "ned.1" },
  { id: "bel.1", nameAr: "الدوري البلجيكي", nameEn: "Belgian Pro League", espn: "bel.1" },
  { id: "tur.1", nameAr: "الدوري التركي", nameEn: "Süper Lig", espn: "tur.1" },
  { id: "sco.1", nameAr: "الدوري الاسكتلندي", nameEn: "Scottish Premiership", espn: "sco.1" },
  { id: "gre.1", nameAr: "الدوري اليوناني", nameEn: "Greek Super League", espn: "gre.1" },
  { id: "aut.1", nameAr: "الدوري النمساوي", nameEn: "Austrian Bundesliga", espn: "aut.1" },
  { id: "eng.2", nameAr: "دوري التشامبيونشيب", nameEn: "English Championship", espn: "eng.2" },
  { id: "esp.2", nameAr: "الدوري الإسباني الثاني", nameEn: "LaLiga 2", espn: "esp.2" },
  { id: "ita.2", nameAr: "الدوري الإيطالي الثاني", nameEn: "Serie B", espn: "ita.2" },
  { id: "ger.2", nameAr: "الدوري الألماني الثاني", nameEn: "2. Bundesliga", espn: "ger.2" },
  { id: "fra.2", nameAr: "الدوري الفرنسي الثاني", nameEn: "Ligue 2", espn: "fra.2" },
  { id: "mex.1", nameAr: "الدوري المكسيكي", nameEn: "Liga MX", espn: "mex.1" },
  { id: "bra.1", nameAr: "الدوري البرازيلي", nameEn: "Brasileirão", espn: "bra.1" },
  { id: "jpn.1", nameAr: "الدوري الياباني", nameEn: "J1 League", espn: "jpn.1" },
  { id: "aus.1", nameAr: "الدوري الأسترالي", nameEn: "A-League Men", espn: "aus.1" },
];

const ESPN_BASE = "https://site.api.espn.com/apis";
const TSDB_BASE = "https://www.thesportsdb.com/api/v1/json/123";
const SNAPSHOT_KEY = "football_v8";
// Scoreboard window: one week back, one week ahead (FotMob-style calendar).
const DAY_OFFSETS = [-7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7];

// ---------------------------------------------------------------------------
// Fetch helpers
// ---------------------------------------------------------------------------

// A full refresh asks the free APIs for well over a hundred JSON
// documents (six ESPN leagues x 15 scoreboard days plus standings,
// statistics and news, and 30 Botola rounds). Fired all at once they
// time out together and the refresh overwrites a good snapshot with an
// empty one — verified 2026-12-13: a single ESPN request from this
// server answers fine, the unthrottled burst returned zero matches.
// Same requests, same data, at most six in flight.
let jsonActive = 0;
const jsonQueue: Array<() => void> = [];

async function fetchJson(url: string): Promise<unknown> {
  if (jsonActive >= 6) {
    await new Promise<void>((resolve) => jsonQueue.push(resolve));
  }
  jsonActive++;
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Muse football app)",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    jsonActive--;
    jsonQueue.shift()?.();
  }
}

async function safe<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : 0;
}

// ---------------------------------------------------------------------------
// Image ownership (proxy cache)
//
// The phone webview could not render the hotlinked CDN images (ESPN /
// TheSportsDB) reliably, so every image the UI shows is downloaded once
// by the server, stored in ctx.blobs, and served back through the
// artifact's own blob URL. Only allow-listed image hosts are proxied, and
// the original URL stays as a fallback when a download fails.
// ---------------------------------------------------------------------------

const IMAGE_HOSTS = new Set([
  "a.espncdn.com",
  "espncdn.com",
  "r2.thesportsdb.com",
  "www.thesportsdb.com",
  "espnmedia-cdn.akamaized.net",
  "a1.espncdn.com",
  "a2.espncdn.com",
  // News-feed image hosts (BBC, The Guardian, Hesport).
  "ichef.bbci.co.uk",
  "i.guim.co.uk",
  "i1.hesport.com",
  "www.hesport.com",
  "media.foot-national.com",
  "image.20min.ch",
  "images.7sur7.be",
  "f2.hespress.com",
  "www.bing.com",
  "a3.espncdn.com",
  "a4.espncdn.com",
  // Official Premier League player portraits and Wikimedia coach photos.
  "resources.premierleague.com",
  // Official current-season lineup portraits: Ligue 1 and Serie A.
  "s3.eu-west-3.amazonaws.com",
  "media-sdp.legaseriea.it",
  // Botola squad portraits (365Scores image cache).
  "imagecache.365scores.com",
  // Latvian Football Federation Virsliga portraits and crests.
  "lff.lv",
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
]);

function fnv1a(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + s.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function imageKey(url: string): string {
  return `img_${fnv1a(url)}`;
}

// The phone shows crests at 24-64px and headshots at 36-58px, but the
// sources serve 500px crests (~36 KB) and full cutouts (~510 KB) — the
// main reason pictures crawled in. Ask each source for its own resized
// variant instead (verified live: ESPN combiner 160px ~11 KB,
// TheSportsDB /preview cutout 200px ~45 KB, thumb ~18 KB); the original
// is only a fallback when a variant fails.
function smallImageUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname === "a.espncdn.com" && u.pathname.startsWith("/i/")) {
      const w = /headshots/.test(u.pathname) ? 240 : 160;
      return `https://a.espncdn.com/combiner/i?img=${encodeURIComponent(u.pathname)}&w=${w}&h=${w}&scale=crop&cquality=80&location=origin`;
    }
    if (
      u.hostname === "r2.thesportsdb.com" &&
      /\.(png|jpe?g)$/i.test(u.pathname)
    ) {
      return `${url}/preview`;
    }
    if (u.hostname === "ichef.bbci.co.uk") {
      return url.replace(/\/standard\/\d+\//, "/standard/640/");
    }
    if (u.hostname === "i.guim.co.uk" && u.searchParams.has("width")) {
      u.searchParams.set("width", "640");
      return u.toString();
    }
  } catch {
    // keep the original
  }
  return url;
}


// Current official crests where the free source still serves the old
// badge (audited 2026-12-13 across all 26 leagues / 520 clubs in the
// app; every other crest already matches the club's current badge).
// Keyed by ESPN team id in the teamlogo URL so matches, standings,
// team/player pages, career, transfers and search all agree.
// Al Nassr: 2025 crest (crown removed, "NASSR / RIYADH 1955").
// Al Ahli: 2025 shield crest. Al Khaleej: current teardrop sail badge.
const CURRENT_CREST_BY_ESPN_ID: Record<string, string> = {
  "817": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/3f/Nassr_FC_Logo.svg/250px-Nassr_FC_Logo.svg.png",
  "8346": "https://thumb.wikimedia.org/wikipedia/en/thumb/4/45/Al_Ahli_Saudi_FC_logo.svg/250px-Al_Ahli_Saudi_FC_logo.svg.png",
  "21829": "https://thumb.wikimedia.org/wikipedia/en/thumb/3/32/Al-Khaleej_FC_Logo.svg/250px-Al-Khaleej_FC_Logo.svg.png",
};

function currentCrestUrl(url: string): string {
  const m = url.match(/teamlogos\/soccer\/(?:500|\d+)\/(\d+)\.png/);
  return (m && CURRENT_CREST_BY_ESPN_ID[m[1]]) || url;
}

const imgInflight = new Map<string, Promise<string | null>>();

async function ownImage(_ctx: Ctx, url: string): Promise<string | null> {
  // Native build: there is no server blob store, and none is needed.
  // The allow-list still applies, the source's own resized variant is
  // used, React Native's Image caches the bytes on the phone, and the
  // UI falls back to initials/a monogram if a picture ever fails.
  url = currentCrestUrl(url);
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  if (!IMAGE_HOSTS.has(host)) return null;
  return smallImageUrl(url);
}

// Own a batch of image URLs (bounded concurrency); returns url -> owned
// URL for the ones that succeeded.
async function ownImages(
  ctx: Ctx,
  urls: Array<string | null | undefined>,
): Promise<Map<string, string>> {
  const unique = [...new Set(urls.filter((u): u is string => !!u))];
  const out = new Map<string, string>();
  // Eight at a time with no batch barriers: one slow crest no longer
  // holds up every picture queued behind its batch.
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, unique.length) }, async () => {
      while (next < unique.length) {
        const u = unique[next++];
        if (!u) continue;
        const owned = await ownImage(ctx, u);
        if (owned) out.set(u, owned);
      }
    }),
  );
  return out;
}

function swapUrl(
  map: Map<string, string>,
  url: string | null,
): string | null {
  if (!url) return url;
  return map.get(url) ?? url;
}

// Player portraits are only ever the artifact's own blob URL: one that
// failed to download drops to initials instead of a hotlink the phone
// webview may not render.
function ownedOnly(
  map: Map<string, string>,
  url: string | null,
): string | null {
  return url ? (map.get(url) ?? null) : null;
}

// ---------------------------------------------------------------------------
// ESPN parsing
// ---------------------------------------------------------------------------

interface EspnCompetitor {
  homeAway?: string;
  // Scoreboard sends a plain string; the team schedule endpoint sends an
  // object with value/displayValue instead.
  score?: string | { value?: number; displayValue?: string };
  winner?: boolean;
  team?: {
    id?: string;
    displayName?: string;
    shortDisplayName?: string;
    abbreviation?: string;
    logo?: string;
    logos?: Array<{ href?: string }>;
  };
}

interface EspnEvent {
  id?: string;
  date?: string;
  // The all-competitions team schedule names each event's competition
  // and says when a fixture's kick-off time is not set yet.
  league?: { slug?: string; name?: string };
  timeValid?: boolean;
  status?: {
    displayClock?: string;
    type?: {
      state?: string;
      name?: string;
      description?: string;
      shortDetail?: string;
    };
  };
  competitions?: Array<{
    competitors?: EspnCompetitor[];
    notes?: Array<{ headline?: string }>;
    timeValid?: boolean;
    // The team schedule endpoint carries status here, not on the event.
    status?: {
      displayClock?: string;
      type?: {
        state?: string;
        name?: string;
        description?: string;
        shortDetail?: string;
      };
    };
  }>;
}

interface EspnScoreboard {
  leagues?: Array<{ logos?: Array<{ href?: string }> }>;
  events?: EspnEvent[];
}

function parseEspnMatch(leagueId: string, e: EspnEvent): Match | null {
  const comp = e.competitions?.[0];
  const home = comp?.competitors?.find((c) => c.homeAway === "home");
  const away = comp?.competitors?.find((c) => c.homeAway === "away");
  if (!home?.team?.displayName || !away?.team?.displayName || !e.date) {
    return null;
  }
  const status = e.status ?? comp?.status;
  const rawState = status?.type?.state;
  const state: Match["state"] =
    rawState === "in" ? "in" : rawState === "post" ? "post" : "pre";
  // Halftime only when ESPN itself says so (STATUS_HALFTIME / "HT"),
  // never from the clock or the kick-off time: the match stays in play,
  // so the live counters keep counting it, and «استراحة» stands in
  // place of the minute until the source publishes the second half.
  const halftime =
    state === "in" &&
    (status?.type?.name === "STATUS_HALFTIME" ||
      status?.type?.description === "Halftime" ||
      status?.type?.shortDetail === "HT");
  const scoreOf = (c: EspnCompetitor): number | null => {
    if (state === "pre" || c.score == null) return null;
    if (typeof c.score === "object") {
      const v =
        c.score.value ??
        (c.score.displayValue != null ? Number(c.score.displayValue) : NaN);
      return Number.isFinite(v) ? v : null;
    }
    if (c.score === "") return null;
    const n = Number(c.score);
    return Number.isFinite(n) ? n : null;
  };
  const side = (c: EspnCompetitor): Match["home"] => ({
    name: c.team?.displayName ?? "",
    shortName: c.team?.abbreviation ?? c.team?.shortDisplayName ?? null,
    logo: c.team?.logo ?? c.team?.logos?.[0]?.href ?? null,
    score: scoreOf(c),
    winner: c.winner === true,
    teamId: c.team?.id ?? null,
  });
  return {
    id: `espn-${e.id ?? `${leagueId}-${e.date}-${home.team.displayName}`}`,
    leagueId,
    sourceId: e.id ?? "",
    kickoffUtc: e.date,
    state,
    statusLabel:
      state === "post"
        ? (status?.type?.shortDetail ?? "FT")
        : halftime
          ? "استراحة"
          : state === "in"
            ? (status?.displayClock ?? "مباشر")
            : "",
    clock:
      state === "in" && !halftime ? (status?.displayClock ?? null) : null,
    round: comp?.notes?.[0]?.headline ?? null,
    home: side(home),
    away: side(away),
  };
}

interface EspnStandingEntry {
  team?: { id?: string; displayName?: string; logos?: Array<{ href?: string }> };
  stats?: Array<{ name?: string; value?: number }>;
}

function parseEspnStandings(data: unknown): StandingRow[] {
  const root = data as {
    children?: Array<{ standings?: { entries?: EspnStandingEntry[] } }>;
  } | null;
  const entries = root?.children?.[0]?.standings?.entries ?? [];
  const stat = (en: EspnStandingEntry, name: string): number =>
    en.stats?.find((s) => s.name === name)?.value ?? 0;
  return entries
    .filter((en) => en.team?.displayName)
    .map((en) => ({
      rank: stat(en, "rank"),
      team: en.team?.displayName ?? "",
      teamId: en.team?.id ?? null,
      logo: en.team?.logos?.[0]?.href ?? null,
      played: stat(en, "gamesPlayed"),
      won: stat(en, "wins"),
      drawn: stat(en, "ties"),
      lost: stat(en, "losses"),
      gf: stat(en, "pointsFor"),
      ga: stat(en, "pointsAgainst"),
      gd: stat(en, "pointDifferential"),
      points: stat(en, "points"),
      form: null,
      home: null,
      away: null,
    }))
    .sort((a, b) => a.rank - b.rank);
}

interface EspnLeader {
  value?: number;
  shortDisplayValue?: string;
  athlete?: { id?: string; displayName?: string; team?: { displayName?: string } };
}

function parseEspnScorers(data: unknown, limit = 10): ScorerRow[] {
  const root = data as {
    stats?: Array<{ name?: string; leaders?: EspnLeader[] }>;
  } | null;
  const cat = root?.stats?.find((s) => s.name === "goalsLeaders");
  const leaders = cat?.leaders ?? [];
  return leaders.slice(0, limit).map((l) => {
    const sd = l.shortDisplayValue ?? "";
    const m = /M:\s*(\d+)/.exec(sd);
    const a = /A:\s*(\d+)/.exec(sd);
    return {
      player: l.athlete?.displayName ?? "",
      team: l.athlete?.team?.displayName ?? "",
      goals: l.value ?? 0,
      assists: a ? Number(a[1]) : null,
      matches: m ? Number(m[1]) : null,
      photo: null,
      photoKind: null,
      espnId: l.athlete?.id ?? null,
    };
  });
}

function parseEspnPlaymakers(data: unknown, limit = 10): z.infer<typeof playmakerRow>[] {
  const root = data as {
    stats?: Array<{ name?: string; leaders?: EspnLeader[] }>;
  } | null;
  const cat = root?.stats?.find((s) => s.name === "assistsLeaders");
  const leaders = cat?.leaders ?? [];
  return leaders.slice(0, limit).map((l) => {
    const sd = l.shortDisplayValue ?? "";
    const m = /M:\s*(\d+)/.exec(sd);
    const g = /G:\s*(\d+)/.exec(sd);
    return {
      player: l.athlete?.displayName ?? "",
      team: l.athlete?.team?.displayName ?? "",
      assists: l.value ?? 0,
      goals: g ? Number(g[1]) : null,
      matches: m ? Number(m[1]) : null,
      photo: null,
      photoKind: null,
      espnId: l.athlete?.id ?? null,
    };
  });
}

interface EspnArticle {
  id?: number | string;
  headline?: string;
  description?: string;
  published?: string;
  images?: Array<{ url?: string }>;
  links?: { web?: { href?: string } };
}

function parseEspnNews(leagueId: string, data: unknown): NewsItem[] {
  const root = data as { articles?: EspnArticle[] } | null;
  const articles = root?.articles ?? [];
  const out: NewsItem[] = [];
  for (const a of articles) {
    const url = a.links?.web?.href;
    if (!a.headline || !url) continue;
    out.push({
      id: `espn-news-${String(a.id ?? url)}`,
      leagueId,
      headline: a.headline,
      description: a.description ?? "",
      publishedUtc: a.published ?? new Date(0).toISOString(),
      url,
      image: a.images?.[0]?.url ?? null,
      lang: "en",
      sourceName: "ESPN",
      // ESPN's news feed publishes only the excerpt, no article body.
      body: a.description ?? "",
      fullText: false,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// RSS news aggregation: many newspapers, three languages
//
// ESPN's league news (English) is joined by publisher RSS feeds — BBC
// Sport and The Guardian (English), Hesport (Arabic, Moroccan sports
// paper) — and by Google News topic feeds, which aggregate headlines
// from many French and Arabic outlets (RMC Sport, Ouest-France,
// Le Progrès…) whose own feeds block direct fetching. Google News items
// carry the outlet's name as a " - <Source>" headline suffix, which is
// split off into sourceName. Feeds that fail are skipped silently; the
// rest still publish.
// ---------------------------------------------------------------------------

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Muse football app)",
      Accept: "application/rss+xml, application/xml, text/xml",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n: string) =>
      String.fromCodePoint(Number(n)),
    )
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, n: string) =>
      String.fromCodePoint(parseInt(n, 16)),
    )
    .replace(/&amp;/g, "&");
}

function xmlText(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  if (!m) return "";
  const v = (m[1] ?? "").replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>/g,
    "$1",
  );
  return decodeXmlEntities(v).trim();
}

function stripTags(s: string): string {
  return decodeXmlEntities(s.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function rssImage(block: string): string | null {
  // Prefer the widest media:content (The Guardian ships several widths).
  let best: string | null = null;
  let bestW = -1;
  for (const m of block.matchAll(/<media:content[^>]*>/g)) {
    const tag = m[0];
    const url = tag.match(/url="([^"]+)"/)?.[1];
    if (!url) continue;
    const w = Number(tag.match(/width="(\d+)"/)?.[1] ?? 0);
    if (w > bestW) {
      bestW = w;
      best = decodeXmlEntities(url);
    }
  }
  if (best) return best;
  const thumb = block.match(/<media:thumbnail[^>]*url="([^"]+)"/)?.[1];
  if (thumb) return decodeXmlEntities(thumb);
  const enc =
    block.match(/<enclosure[^>]*type="image[^"]*"[^>]*url="([^"]+)"/)?.[1] ??
    block.match(/<enclosure[^>]*url="([^"]+)"[^>]*type="image/)?.[1];
  if (enc) return decodeXmlEntities(enc);
  const bing = block.match(/<News:Image>([^<]+)<\/News:Image>/)?.[1];
  if (bing) return decodeXmlEntities(bing).replace(/^http:\/\//, "https://");
  const img = block.match(/<img[^>]+src="([^"]+)"/)?.[1];
  return img ? decodeXmlEntities(img) : null;
}

interface RssFeedDef {
  url: string;
  lang: "ar" | "en" | "fr";
  // null = per-item source parsed from the headline (Google News).
  sourceName: string | null;
  cap: number;
}

const RSS_FEEDS: RssFeedDef[] = [
  { url: "https://feeds.bbci.co.uk/sport/football/rss.xml", lang: "en", sourceName: "BBC Sport", cap: 64 },
  { url: "https://www.theguardian.com/football/rss", lang: "en", sourceName: "The Guardian", cap: 59 },
  { url: "https://www.hesport.com/feed", lang: "ar", sourceName: "هسبورت", cap: 30 },
  // French publisher feeds checked live 2026-12-13: every item carried
  // a real picture, unlike the old Google News aggregation.
  { url: "https://www.foot-national.com/rss/ligue-1.html", lang: "fr", sourceName: "Foot National", cap: 20 },
  { url: "https://partner-feeds.20min.ch/rss/20minutes/sports/football", lang: "fr", sourceName: "20 Minutes", cap: 30 },
  { url: "https://www.7sur7.be/football/rss.xml", lang: "fr", sourceName: "7sur7", cap: 30 },
  { url: "https://fr.hespress.com/sport/feed", lang: "fr", sourceName: "Hespress", cap: 10 },
];

// Feed HTML to plain paragraphs for the in-app reader: one paragraph
// per block element, tags and scripts dropped, the source's own words
// only.
function feedParagraphs(html: string): string {
  const parts = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .split(/<\/p>|<\/li>|<\/h[1-6]>|<br\s*\/?>/i)
    .map((p) => stripTags(p))
    // The feed plugin's own footer ("L'article … est apparu en
    // premier sur هسبورت") is not the story.
    .filter(
      (p) =>
        p.length > 1 &&
        !/est apparu en premier sur|appeared first on/i.test(p),
    );
  return [...new Set(parts)].join("\n\n").slice(0, 9000);
}

function parseRssItems(xml: string, feed: RssFeedDef): NewsItem[] {
  const out: NewsItem[] = [];
  const blocks = xml.split(/<item>/).slice(1);
  for (const raw of blocks) {
    const block = raw.split("</item>")[0] ?? "";
    let headline = stripTags(xmlText(block, "title"));
    let url = xmlText(block, "link");
    // Bing News wraps the publisher URL in its click link; the story
    // itself is the publisher's, so keep that exact address.
    try {
      const wrapped = new URL(url).searchParams.get("url");
      if (wrapped && /^https?:\/\//.test(wrapped)) url = wrapped;
    } catch { /* ordinary publisher link */ }
    if (!headline || !url) continue;
    let sourceName = feed.sourceName ?? stripTags(xmlText(block, "News:Source"));
    if (!feed.sourceName && !sourceName) {
      const idx = headline.lastIndexOf(" - ");
      if (idx > 10) {
        sourceName = headline.slice(idx + 3).trim();
        headline = headline.slice(0, idx).trim();
      }
      if (!sourceName) sourceName = "Google News";
    }
    const pubRaw = xmlText(block, "pubDate");
    const pub = pubRaw ? new Date(pubRaw) : null;
    let description = stripTags(xmlText(block, "description"))
      .replace(/\s*L['’]article[\s\S]*est apparu en premier sur[\s\S]*$/i, "")
      .replace(/\s*The post[\s\S]*appeared first on[\s\S]*$/i, "")
      .trim();
    if (!description || description.startsWith(headline)) description = "";
    // Hesport's feed carries the whole article in content:encoded
    // (checked live 2026-12-13); BBC, the Guardian and Google News
    // publish an excerpt only, so the reader shows that excerpt whole
    // and says so, with the source link.
    const encoded = feedParagraphs(xmlText(block, "content:encoded"));
    const fullText = encoded.length > description.length + 80;
    out.push({
      id: `rss-${fnv1a(url)}`,
      leagueId: null,
      headline,
      description: description.slice(0, 240),
      publishedUtc:
        pub && Number.isFinite(pub.getTime())
          ? pub.toISOString()
          : new Date(0).toISOString(),
      url,
      image: rssImage(block),
      lang: feed.lang,
      sourceName,
      body: fullText
        ? encoded
        : description
          ? feedParagraphs(xmlText(block, "description"))
          : "",
      fullText,
    });
    if (out.length >= feed.cap) break;
  }
  return out;
}

async function loadRssNews(): Promise<NewsItem[]> {
  const results = await Promise.all(
    RSS_FEEDS.map(async (f) => {
      const xml = await safe(fetchText(f.url));
      return xml ? parseRssItems(xml, f) : [];
    }),
  );
  return results.flat();
}

// One-language news for the News tab. Publisher feeds come first; Bing
// News RSS (checked live 2026-12-13, real News:Image pictures and the
// publisher's own source name) fills Arabic and the transfer wire,
// where a single publisher feed is too thin. A story is shown only
// when its real picture could be owned in ctx.blobs.
type NewsLang = "ar" | "en" | "fr";

const TRANSFER_HEADLINE: Record<NewsLang, RegExp> = {
  ar: /انتقال|صفقة|تعاقد|يوقع|توقيع|إعارة|ميركاتو|يضم|ضمّ|يرحل|رحيل|ينضم|عقد جديد|عرض رسمي|سوق الانتقالات/,
  en: /\b(transfer|transfers|gossip|signs|signing|signed|loan|joins|joined|deal|bid|fee|contract|move to|release clause)\b/i,
  fr: /mercato|transfert|signature|prêt|recrue|rejoint|\bquitte\b|contrat|départ(?!ager)|arrivée|prolonge son contrat|prolongation|signe (?:à|au|en|pour|un contrat)/i,
};

function isTransferStory(n: NewsItem, fromSearch: boolean): boolean {
  if (/newsletter|sign up|podcast|livefoot|actu foot|tous les sites/i.test(`${n.headline} ${n.sourceName}`)) return false;
  if (/signe (?:son|un|le|\d).*but/i.test(n.headline)) return false;
  const re = TRANSFER_HEADLINE[n.lang];
  // Arabic search snippets mention التعاقدات in passing, so Arabic
  // transfer stories must say it in the headline itself.
  return re.test(n.headline) || (fromSearch && n.lang !== "ar" && re.test(`${n.headline} ${n.description}`));
}

function bingNewsFeed(lang: NewsLang, query: string): RssFeedDef {
  const mkt = lang === "ar" ? "ar-MA" : lang === "fr" ? "fr-FR" : "en-US";
  const params = new URLSearchParams({ q: query, setmkt: mkt, first: "1", format: "RSS" });
  return { url: `https://www.bing.com/news/search?${params.toString()}`, lang, sourceName: null, cap: 12 };
}

async function loadLanguageNews(
  ctx: Ctx,
  lang: NewsLang,
  kind: "news" | "transfers",
): Promise<NewsItem[]> {
  const publisherFeeds = RSS_FEEDS.filter((f) => f.lang === lang);
  const searches =
    kind === "transfers"
      ? lang === "ar"
        ? ["سوق الانتقالات كرة القدم", "انتقالات كرة القدم صفقة تعاقد", "ريال مدريد برشلونة صفقة انتقال", "الوداد الرجاء تعاقد لاعب"]
        : lang === "fr"
          ? ["infos mercato football", "mercato football transfert signature"]
          : ["Premier League transfer news", "football transfer signing loan"]
      : lang === "ar"
        ? ["أخبار كرة القدم المغرب", "كرة القدم ريال مدريد برشلونة"]
        : [];
  const [publisher, searched, snapshotRow] = await Promise.all([
    Promise.all(publisherFeeds.map(async (f) => {
      const xml = await safe(fetchText(f.url));
      return xml ? parseRssItems(xml, f) : [];
    })).then((x) => x.flat()),
    Promise.all(searches.map(async (q) => {
      const f = bingNewsFeed(lang, q);
      const xml = await safe(fetchText(f.url));
      return xml ? parseRssItems(xml, f) : [];
    })).then((x) => x.flat()),
    lang === "en" ? readSnapshotRow(ctx, SNAPSHOT_KEY) : Promise.resolve(null),
  ]);
  let snapshot: NewsItem[] = [];
  if (snapshotRow) {
    try {
      snapshot = payloadSchema.parse(JSON.parse(snapshotRow.payload)).news
        .filter((n) => n.lang === "en" && n.sourceName === "ESPN");
    } catch { /* publisher feeds still stand */ }
  }
  const footballFr = /foot|liga|botola|match|but|club|équipe|maroc|psg|real|barça|wydad|raja|mercato|transfert/i;
  const maxAgeMs = (kind === "transfers" ? 45 : 21) * 86_400_000;
  const clean = (items: NewsItem[], fromSearch: boolean) => items.filter((n) =>
    n.lang === lang && !!n.image && n.headline.length >= 18 &&
    Date.now() - Date.parse(n.publishedUtc) < maxAgeMs &&
    n.sourceName !== "PKFoot" &&
    !/ملاكم|ملاكمة|كرة السلة|كرة اليد|التنس|ألعاب القوى|السباحة|الجودو|التيكواندو/.test(`${n.headline} ${n.description}`) &&
    !/newsletter|sign up|podcast/i.test(n.headline) &&
    (n.sourceName !== "Hespress" || footballFr.test(`${n.headline} ${n.description}`)) &&
    (kind === "news" || isTransferStory(n, fromSearch)),
  );
  const seen = new Set<string>();
  const merged = [...clean(publisher, false), ...clean(snapshot, false), ...clean(searched, true)]
    .filter((n) => {
      const key = n.url.replace(/[?#].*$/, "");
      if (seen.has(key) || seen.has(n.headline.toLowerCase())) return false;
      seen.add(key); seen.add(n.headline.toLowerCase());
      return true;
    })
    .sort((a, b) => b.publishedUtc.localeCompare(a.publishedUtc))
    .slice(0, kind === "transfers" ? 28 : 36);
  const owned = await ownImages(ctx, merged.map((n) => n.image));
  return merged
    .map((n) => ({ ...n, image: ownedOnly(owned, n.image) ?? (n.image?.startsWith("blob:") || n.image?.includes("/blobs/") ? n.image : null) }))
    .filter((n) => !!n.image);
}

// ---------------------------------------------------------------------------
// ESPN match summary (detail view)
// ---------------------------------------------------------------------------

interface EspnKeyEvent {
  type?: { type?: string; text?: string };
  clock?: { value?: number; displayValue?: string };
  shortText?: string | null;
  text?: string | null;
  team?: { displayName?: string };
  participants?: Array<{ athlete?: { displayName?: string } }>;
}

interface EspnSummary {
  gameInfo?: {
    venue?: {
      fullName?: string;
      address?: { city?: string; country?: string };
    };
  };
  keyEvents?: EspnKeyEvent[];
  seasonseries?: Array<{
    type?: string;
    summary?: string;
    // These events carry competitors at the top level (not nested in a
    // competitions array like scoreboard events).
    events?: Array<{
      date?: string;
      competitors?: Array<{
        homeAway?: string;
        winner?: boolean;
        score?: string;
        team?: {
          displayName?: string;
          logo?: string;
          logos?: Array<{ href?: string }>;
        };
      }>;
    }>;
  }>;
  lastFiveGames?: Array<{
    team?: {
      id?: string;
      displayName?: string;
      logo?: string;
      logos?: Array<{ href?: string }>;
    };
    events?: Array<{
      gameDate?: string;
      score?: string;
      gameResult?: string;
      competitionName?: string;
      homeTeamScore?: string;
      awayTeamScore?: string;
      homeTeamId?: string;
      opponent?: {
        id?: string;
        displayName?: string;
        logo?: string;
        logos?: Array<{ href?: string }>;
      };
    }>;
  }>;
  boxscore?: {
    teams?: Array<{
      homeAway?: string;
      team?: { displayName?: string };
      statistics?: Array<{ name?: string; displayValue?: string }>;
    }>;
  };
  rosters?: EspnRosterSide[];
}

interface EspnRosterSide {
  homeAway?: string;
  formation?: string;
  team?: { id?: string; displayName?: string };
  roster?: Array<{
    starter?: boolean;
    jersey?: string;
    formationPlace?: string;
    subbedIn?: boolean;
    subbedOut?: boolean;
    position?: { abbreviation?: string };
    athlete?: {
      id?: string;
      displayName?: string;
      lastName?: string;
    };
    stats?: Array<{ name?: string; value?: number; displayValue?: string }>;
  }>;
}

// Curated match statistics, in display order: [ESPN name, Arabic label, %].
const MATCH_STATS: Array<{ name: string; label: string; percent?: boolean }> = [
  { name: "possessionPct", label: "الاستحواذ", percent: true },
  { name: "totalShots", label: "التسديدات" },
  { name: "shotsOnTarget", label: "تسديدات على المرمى" },
  { name: "wonCorners", label: "الركنيات" },
  { name: "totalPasses", label: "التمريرات" },
  { name: "passPct", label: "دقة التمرير", percent: true },
  { name: "foulsCommitted", label: "الأخطاء" },
  { name: "offsides", label: "التسلل" },
  { name: "saves", label: "التصديات" },
  { name: "yellowCards", label: "بطاقات صفراء" },
  { name: "redCards", label: "بطاقات حمراء" },
];

function parseEspnStats(root: EspnSummary | null): MatchDetail["stats"] {
  const teams = root?.boxscore?.teams ?? [];
  const home = teams.find((t) => t.homeAway === "home") ?? teams[0];
  const away = teams.find((t) => t.homeAway === "away") ?? teams[1];
  if (!home || !away) return [];
  const val = (
    t: NonNullable<typeof home>,
    name: string,
  ): number | null => {
    const s = t.statistics?.find((x) => x.name === name);
    if (!s?.displayValue) return null;
    const n = Number(s.displayValue);
    return Number.isFinite(n) ? n : null;
  };
  const out: MatchDetail["stats"] = [];
  for (const def of MATCH_STATS) {
    let h = val(home, def.name);
    let a = val(away, def.name);
    if (h == null || a == null) continue;
    if (def.percent && h <= 1 && a <= 1) {
      // ESPN reports some percentages as fractions (passPct 0.9 = 90%).
      h *= 100;
      a *= 100;
    }
    out.push({
      label: def.label,
      home: Math.round(h * 10) / 10,
      away: Math.round(a * 10) / 10,
      percent: def.percent === true,
    });
  }
  return out;
}

// Head-to-head (seasonseries) and per-team recent games (lastFiveGames)
// from the same summary payload.
function parseEspnExtras(
  root: EspnSummary | null,
  homeName: string,
): { h2h: MatchDetail["h2h"]; lastFive: MatchDetail["lastFive"] } {
  let h2h: MatchDetail["h2h"] = null;
  const series = (root?.seasonseries ?? []).find(
    (s) => s.type === "head-to-head",
  );
  if (series && (series.events?.length ?? 0) > 0) {
    const matches: NonNullable<MatchDetail["h2h"]>["matches"] = [];
    let homeWins = 0;
    let draws = 0;
    let awayWins = 0;
    const parsed: NonNullable<MatchDetail["h2h"]>["matches"] = [];
    for (const e of series.events ?? []) {
      const home = e.competitors?.find((c) => c.homeAway === "home");
      const away = e.competitors?.find((c) => c.homeAway === "away");
      if (!home?.team?.displayName || !away?.team?.displayName || !e.date) {
        continue;
      }
      const hs = home.score != null && home.score !== "" ? Number(home.score) : NaN;
      const as = away.score != null && away.score !== "" ? Number(away.score) : NaN;
      parsed.push({
        dateUtc: e.date,
        competition: null,
        homeName: home.team.displayName,
        awayName: away.team.displayName,
        homeLogo: home.team.logo ?? home.team.logos?.[0]?.href ?? null,
        awayLogo: away.team.logo ?? away.team.logos?.[0]?.href ?? null,
        homeScore: Number.isFinite(hs) ? hs : null,
        awayScore: Number.isFinite(as) ? as : null,
      });
    }
    parsed.sort((a, b) => b.dateUtc.localeCompare(a.dateUtc));
    for (const m of parsed.slice(0, 6)) {
      matches.push(m);
      if (m.homeScore != null && m.awayScore != null) {
        // Wins are counted for the current match's home team, whichever
        // side it played on in that past meeting.
        const hs = m.homeName === homeName ? m.homeScore : m.awayScore;
        const as = m.homeName === homeName ? m.awayScore : m.homeScore;
        if (hs > as) homeWins += 1;
        else if (hs < as) awayWins += 1;
        else draws += 1;
      }
    }
    if (matches.length > 0) {
      h2h = { summary: series.summary ?? null, homeWins, draws, awayWins, matches };
    }
  }
  const lastFive: MatchDetail["lastFive"] = [];
  for (const side of root?.lastFiveGames ?? []) {
    const team = side.team?.displayName;
    if (!team) continue;
    // ESPN carries the side's own crest here too — without reading it
    // the team itself fell back to a letter disc (R for Real Madrid)
    // while every opponent showed its real crest.
    const ownLogo = side.team?.logo ?? side.team?.logos?.[0]?.href ?? null;
    const games: MatchDetail["lastFive"][number]["games"] = [];
    for (const g of side.events ?? []) {
      if (!g.gameDate || !g.opponent?.displayName) continue;
      const isHome = g.homeTeamId != null && g.opponent.id !== g.homeTeamId;
      const hs = g.homeTeamScore != null ? Number(g.homeTeamScore) : NaN;
      const as = g.awayTeamScore != null ? Number(g.awayTeamScore) : NaN;
      const oppLogo = g.opponent.logo ?? g.opponent.logos?.[0]?.href ?? null;
      games.push({
        dateUtc: g.gameDate,
        competition: g.competitionName ?? null,
        homeName: isHome ? team : g.opponent.displayName,
        awayName: isHome ? g.opponent.displayName : team,
        homeLogo: isHome ? ownLogo : oppLogo,
        awayLogo: isHome ? oppLogo : ownLogo,
        homeScore: Number.isFinite(hs) ? hs : null,
        awayScore: Number.isFinite(as) ? as : null,
        result:
          g.gameResult === "W" || g.gameResult === "D" || g.gameResult === "L"
            ? g.gameResult
            : null,
      });
    }
    if (games.length > 0) {
      lastFive.push({ team, logo: ownLogo, games: games.slice(0, 5) });
    }
  }
  return { h2h, lastFive };
}

type LineupSide = MatchDetail["lineups"][number];
type LineupPlayerT = LineupSide["starters"][number];

// One ESPN roster side as a lineup: starters keep their formation place
// and position abbreviation (the pitch layout is derived from them),
// match badges come from the per-player stats ESPN attaches.
function parseEspnRosterSide(
  r: EspnRosterSide,
  kind: LineupSide["kind"],
): LineupSide | null {
  const players = r.roster ?? [];
  if (!r.team?.displayName || players.length === 0) return null;
  const stat = (
    p: NonNullable<EspnRosterSide["roster"]>[number],
    name: string,
  ): number => {
    const s = p.stats?.find((x) => x.name === name);
    return typeof s?.value === "number" ? s.value : num(s?.displayValue);
  };
  const toPlayer = (
    p: NonNullable<EspnRosterSide["roster"]>[number],
  ): LineupPlayerT => {
    const name = p.athlete?.displayName ?? "";
    const place = Number(p.formationPlace);
    return {
      name,
      shortName: p.athlete?.lastName ?? null,
      jersey: p.jersey ?? null,
      position: p.position?.abbreviation ?? null,
      // ESPN headshots are often an old club's kit, so they are never
      // used: the current-kit portrait is attached by enrichLineupSide.
      photo: null,
      cutout: false,
      photoKind: null,
      espnId: p.athlete?.id ?? null,
      formationPlace: Number.isFinite(place) && place > 0 ? place : null,
      pitchLine: null,
      pitchSide: null,
      // A predicted XI is copied from a played match: its goals, cards
      // and substitutions belong to that match, never to this one.
      goals: kind === "official" ? stat(p, "totalGoals") : 0,
      assists: kind === "official" ? stat(p, "goalAssists") : 0,
      yellow: kind === "official" && stat(p, "yellowCards") > 0,
      red: kind === "official" && stat(p, "redCards") > 0,
      subbedIn: kind === "official" && p.subbedIn === true,
      subbedOut: kind === "official" && p.subbedOut === true,
      played: kind === "official" && stat(p, "appearances") > 0,
      shots: kind === "official" ? stat(p, "totalShots") : 0,
      shotsOnTarget: kind === "official" ? stat(p, "shotsOnTarget") : 0,
      saves: kind === "official" ? stat(p, "saves") : 0,
      fouls: kind === "official" ? stat(p, "foulsCommitted") : 0,
      foulsSuffered: kind === "official" ? stat(p, "foulsSuffered") : 0,
      ownGoals: kind === "official" ? stat(p, "ownGoals") : 0,
      offsides: kind === "official" ? stat(p, "offsides") : 0,
      goalsConceded: kind === "official" ? stat(p, "goalsConceded") : 0,
      rating: null,
    };
  };
  const starters = players
    .filter((p) => p.starter)
    .map(toPlayer)
    .filter((p) => p.name);
  if (starters.length === 0) return null;
  return {
    team: r.team.displayName,
    teamId: r.team.id ?? null,
    homeAway: r.homeAway === "away" ? "away" : "home",
    formation: r.formation ?? null,
    kind,
    basedOn: null,
    starters,
    // A predicted side keeps the old bench only long enough to replace
    // unavailable starters; it is cleared before the side is returned.
    subs: players
      .filter((p) => !p.starter)
      .map(toPlayer)
      .filter((p) => p.name),
    coach: null,
    unavailable: [],
  };
}

function parseEspnSummary(
  data: unknown,
  homeName: string,
): Omit<MatchDetail, "found"> {
  const root = data as EspnSummary | null;
  const tagged: Array<{ order: number; ev: DetailEvent }> = [];
  for (const e of root?.keyEvents ?? []) {
    const t = e.type?.type ?? "";
    let kind: DetailEvent["kind"] | null = null;
    // ESPN names a converted penalty "penalty---scored" and an own goal
    // "own-goal", neither of which starts with "goal": without them a
    // player who scored twice (one from the spot) showed only once in
    // the scorers list, and whole goals vanished from the timeline.
    if (t.startsWith("goal") || t === "penalty---scored" || t === "own-goal")
      kind = "goal";
    else if (t === "yellow-card") kind = "yellow";
    else if (t === "red-card" || t === "yellow-red-card") kind = "red";
    else if (t === "substitution") kind = "sub";
    if (!kind) continue;
    const text = e.shortText ?? e.text ?? e.type?.text ?? "";
    if (!text) continue;
    tagged.push({
      order: e.clock?.value ?? 0,
      ev: {
        minute: e.clock?.displayValue ?? "",
        kind,
        team: e.team?.displayName ?? null,
        text,
      },
    });
  }
  tagged.sort((a, b) => a.order - b.order);
  const lineups: MatchDetail["lineups"] = [];
  for (const r of root?.rosters ?? []) {
    const side = parseEspnRosterSide(r, "official");
    if (side) lineups.push(side);
  }
  const venue = root?.gameInfo?.venue;
  const extras = parseEspnExtras(root, homeName);
  return {
    available: true,
    venue: venue?.fullName ?? null,
    city: venue?.address?.city ?? null,
    events: tagged.map((t) => t.ev),
    lineups,
    stats: parseEspnStats(root),
    h2h: extras.h2h,
    lastFive: extras.lastFive,
    lineupCheckedAt: null,
  };
}

// ---------------------------------------------------------------------------
// TheSportsDB parsing (Botola)
// ---------------------------------------------------------------------------

interface TsdbEvent {
  idEvent?: string;
  idHomeTeam?: string | null;
  idAwayTeam?: string | null;
  strHomeTeam?: string;
  strAwayTeam?: string;
  intHomeScore?: string | number | null;
  intAwayScore?: string | number | null;
  dateEvent?: string;
  strTime?: string | null;
  strStatus?: string | null;
  strProgress?: string | null;
  strHomeTeamBadge?: string | null;
  strAwayTeamBadge?: string | null;
  intRound?: string | null;
  strVenue?: string | null;
  strHomeGoalDetails?: string | null;
  strAwayGoalDetails?: string | null;
  strHomeLineupGoalkeeper?: string | null;
  strHomeLineupDefense?: string | null;
  strHomeLineupMidfield?: string | null;
  strHomeLineupForward?: string | null;
  strHomeLineupSubstitutes?: string | null;
  strAwayLineupGoalkeeper?: string | null;
  strAwayLineupDefense?: string | null;
  strAwayLineupMidfield?: string | null;
  strAwayLineupForward?: string | null;
  strAwayLineupSubstitutes?: string | null;
}

const TSDB_FINISHED = ["FT", "AET", "PEN", "FINISHED"];

function parseTsdbMatch(e: TsdbEvent, now: Date): Match | null {
  if (!e.strHomeTeam || !e.strAwayTeam || !e.dateEvent) return null;
  const time =
    e.strTime && e.strTime !== "00:00:00" ? e.strTime : "19:00:00";
  const kickoff = new Date(`${e.dateEvent}T${time}Z`);
  const status = (e.strStatus ?? "").toUpperCase();
  const hasScore =
    e.intHomeScore != null && e.intHomeScore !== "" &&
    e.intAwayScore != null && e.intAwayScore !== "";
  const finished = TSDB_FINISHED.includes(status);
  const state: Match["state"] = finished
    ? "post"
    : !hasScore
      ? "pre"
      : kickoff.getTime() <= now.getTime()
        ? "in"
        : "pre";
  // The source's own halftime status only; the 365Scores read on every
  // app-data load has the final word for a Botola match in play.
  const halftime = state === "in" && (status === "HT" || status === "HALFTIME");
  const side = (
    name: string,
    badge: string | null | undefined,
    score: unknown,
    other: unknown,
    teamId: string | null | undefined,
  ): Match["home"] => {
    const s = state === "pre" ? null : hasScore ? num(score) : null;
    const o = hasScore ? num(other) : null;
    return {
      name,
      shortName: null,
      logo: badge ?? null,
      score: s,
      winner: state === "post" && s != null && o != null && s > o,
      teamId: teamId ?? null,
    };
  };
  return {
    id: `tsdb-${e.idEvent ?? `${e.dateEvent}-${e.strHomeTeam}`}`,
    leagueId: "botola",
    sourceId: e.idEvent ?? "",
    kickoffUtc: kickoff.toISOString(),
    state,
    statusLabel:
      state === "post"
        ? "FT"
        : halftime
          ? "استراحة"
          : state === "in"
            ? (e.strProgress ?? "مباشر")
            : "",
    clock: state === "in" && !halftime ? (e.strProgress ?? null) : null,
    round: e.intRound ? `الجولة ${e.intRound}` : null,
    home: side(e.strHomeTeam, e.strHomeTeamBadge, e.intHomeScore, e.intAwayScore, e.idHomeTeam),
    away: side(e.strAwayTeam, e.strAwayTeamBadge, e.intAwayScore, e.intHomeScore, e.idAwayTeam),
  };
}

interface TsdbTableRow {
  intRank?: string;
  idTeam?: string | null;
  strTeam?: string;
  strTeamBadge?: string | null;
  intPlayed?: string;
  intWin?: string;
  intDraw?: string;
  intLoss?: string;
  intGoalsFor?: string;
  intGoalsAgainst?: string;
  intGoalDifference?: string;
  intPoints?: string;
  strForm?: string | null;
}

function parseTsdbTable(
  data: unknown,
  badgeByTeam: Map<string, string>,
): StandingRow[] {
  const root = data as { table?: TsdbTableRow[] } | null;
  const rows = root?.table ?? [];
  return rows
    .filter((r) => r.strTeam)
    .map((r) => ({
      rank: num(r.intRank),
      team: r.strTeam ?? "",
      teamId: r.idTeam ?? null,
      logo: r.strTeamBadge ?? badgeByTeam.get(r.strTeam ?? "") ?? null,
      played: num(r.intPlayed),
      won: num(r.intWin),
      drawn: num(r.intDraw),
      lost: num(r.intLoss),
      gf: num(r.intGoalsFor),
      ga: num(r.intGoalsAgainst),
      gd: num(r.intGoalDifference),
      points: num(r.intPoints),
      form: r.strForm ?? null,
      home: null,
      away: null,
    }))
    .sort((a, b) => a.rank - b.rank);
}

// Full Botola table computed from every finished match of the season —
// the free lookuptable endpoint only returns the top 5 rows.
function computeTable(events: TsdbEvent[]): StandingRow[] {
  interface Agg {
    team: string;
    teamId: string | null;
    logo: string | null;
    played: number;
    won: number;
    drawn: number;
    lost: number;
    gf: number;
    ga: number;
    points: number;
    results: Array<{ date: string; res: "W" | "D" | "L" }>;
    home: SplitAgg;
    away: SplitAgg;
  }
  interface SplitAgg {
    played: number; won: number; drawn: number; lost: number;
    gf: number; ga: number; points: number;
  }
  const newSplit = (): SplitAgg => ({
    played: 0, won: 0, drawn: 0, lost: 0, gf: 0, ga: 0, points: 0,
  });
  const byTeam = new Map<string, Agg>();
  const agg = (
    name: string,
    badge: string | null | undefined,
    teamId: string | null | undefined,
  ): Agg => {
    let a = byTeam.get(name);
    if (!a) {
      a = {
        team: name,
        teamId: teamId ?? null,
        logo: badge ?? null,
        played: 0, won: 0, drawn: 0, lost: 0,
        gf: 0, ga: 0, points: 0, results: [],
        home: newSplit(), away: newSplit(),
      };
      byTeam.set(name, a);
    }
    if (!a.logo && badge) a.logo = badge;
    if (!a.teamId && teamId) a.teamId = teamId;
    return a;
  };
  for (const e of events) {
    if (!e.strHomeTeam || !e.strAwayTeam || !e.dateEvent) continue;
    const status = (e.strStatus ?? "").toUpperCase();
    const hasScore =
      e.intHomeScore != null && e.intHomeScore !== "" &&
      e.intAwayScore != null && e.intAwayScore !== "";
    if (!TSDB_FINISHED.includes(status) || !hasScore) continue;
    const hs = num(e.intHomeScore);
    const as = num(e.intAwayScore);
    const h = agg(e.strHomeTeam, e.strHomeTeamBadge, e.idHomeTeam);
    const a = agg(e.strAwayTeam, e.strAwayTeamBadge, e.idAwayTeam);
    h.played += 1; a.played += 1;
    h.gf += hs; h.ga += as; a.gf += as; a.ga += hs;
    h.home.played += 1; a.away.played += 1;
    h.home.gf += hs; h.home.ga += as; a.away.gf += as; a.away.ga += hs;
    const date = e.dateEvent;
    if (hs > as) {
      h.won += 1; h.points += 3; a.lost += 1;
      h.home.won += 1; h.home.points += 3; a.away.lost += 1;
      h.results.push({ date, res: "W" }); a.results.push({ date, res: "L" });
    } else if (hs < as) {
      a.won += 1; a.points += 3; h.lost += 1;
      a.away.won += 1; a.away.points += 3; h.home.lost += 1;
      h.results.push({ date, res: "L" }); a.results.push({ date, res: "W" });
    } else {
      h.drawn += 1; a.drawn += 1; h.points += 1; a.points += 1;
      h.home.drawn += 1; a.away.drawn += 1;
      h.home.points += 1; a.away.points += 1;
      h.results.push({ date, res: "D" }); a.results.push({ date, res: "D" });
    }
  }
  return [...byTeam.values()]
    .sort(
      (x, y) =>
        y.points - x.points ||
        y.gf - y.ga - (x.gf - x.ga) ||
        y.gf - x.gf ||
        x.team.localeCompare(y.team),
    )
    .map((a, i) => ({
      rank: i + 1,
      team: a.team,
      teamId: a.teamId,
      logo: a.logo,
      played: a.played,
      won: a.won,
      drawn: a.drawn,
      lost: a.lost,
      gf: a.gf,
      ga: a.ga,
      gd: a.gf - a.ga,
      points: a.points,
      form:
        a.results
          .sort((p, q) => p.date.localeCompare(q.date))
          .slice(-5)
          .map((r) => r.res)
          .join("") || null,
      home: a.home,
      away: a.away,
    }));
}

function tsdbSeason(d: Date): string {
  const y = d.getUTCFullYear();
  return d.getUTCMonth() >= 6 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}

function parseTsdbGoalDetails(
  raw: string | null | undefined,
  team: string,
): DetailEvent[] {
  if (!raw) return [];
  return raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => {
      const m = /^(.*?)\s+(\d+(?:\+\d+)?)'?$/.exec(s);
      return {
        minute: m?.[2] ? `${m[2]}'` : "",
        kind: "goal" as const,
        team,
        text: m?.[1] ? `${m[1]} — هدف` : s,
      };
    });
}

function parseTsdbLineup(
  e: TsdbEvent,
  side: "Home" | "Away",
): MatchDetail["lineups"][number] | null {
  const team = side === "Home" ? e.strHomeTeam : e.strAwayTeam;
  if (!team) return null;
  const parts =
    side === "Home"
      ? [e.strHomeLineupGoalkeeper, e.strHomeLineupDefense, e.strHomeLineupMidfield, e.strHomeLineupForward]
      : [e.strAwayLineupGoalkeeper, e.strAwayLineupDefense, e.strAwayLineupMidfield, e.strAwayLineupForward];
  const blank = (name: string, position: string | null): LineupPlayerT => ({
    name,
    shortName: null,
    jersey: null,
    position,
    photo: null,
    cutout: false,
    photoKind: null,
    espnId: null,
    formationPlace: null,
    pitchLine: null,
    pitchSide: null,
    goals: 0,
    assists: 0,
    yellow: false,
    red: false,
    subbedIn: false,
    subbedOut: false,
    played: false,
    shots: 0,
    shotsOnTarget: 0,
    saves: 0,
    fouls: 0,
    foulsSuffered: 0,
    ownGoals: 0,
    offsides: 0,
    goalsConceded: 0,
    rating: null,
  });
  const linePositions = ["G", "CD", "CM", "F"];
  const starters: LineupPlayerT[] = [];
  const counts: number[] = [];
  parts.forEach((part, i) => {
    const names = (part ?? "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    counts.push(names.length);
    for (const n of names) starters.push(blank(n, linePositions[i] ?? null));
  });
  if (starters.length === 0) return null;
  const subsRaw =
    side === "Home" ? e.strHomeLineupSubstitutes : e.strAwayLineupSubstitutes;
  const subs = (subsRaw ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((n) => blank(n, null));
  return {
    team,
    teamId: (side === "Home" ? e.idHomeTeam : e.idAwayTeam) ?? null,
    homeAway: side === "Home" ? "home" : "away",
    formation:
      counts.slice(1).every((n) => n > 0) ? counts.slice(1).join("-") : null,
    kind: "official",
    basedOn: null,
    starters,
    subs,
    coach: null,
    unavailable: [],
  };
}

function parseTsdbDetail(data: unknown, match: Match): Omit<MatchDetail, "found"> {
  const root = data as { events?: TsdbEvent[] } | null;
  const e = root?.events?.[0];
  if (!e) {
    return { available: false, venue: null, city: null, events: [], lineups: [], stats: [], h2h: null, lastFive: [], lineupCheckedAt: null };
  }
  const events = [
    ...parseTsdbGoalDetails(e.strHomeGoalDetails, match.home.name),
    ...parseTsdbGoalDetails(e.strAwayGoalDetails, match.away.name),
  ];
  const lineups = [
    parseTsdbLineup(e, "Home"),
    parseTsdbLineup(e, "Away"),
  ].filter((l): l is NonNullable<typeof l> => l != null);
  return {
    available: true,
    venue: e.strVenue ?? null,
    city: null,
    events,
    lineups,
    stats: [],
    h2h: null,
    lastFive: [],
    lineupCheckedAt: null,
  };
}

// ---------------------------------------------------------------------------
// Team page: info, season fixtures/results, squad with photos
// ---------------------------------------------------------------------------

function normName(s: string): string {
  return s
    .replace(/ø/gi, "o")
    .replace(/đ/gi, "d")
    .replace(/ł/gi, "l")
    .replace(/æ/gi, "ae")
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

interface TsdbTeamInfo {
  idTeam?: string;
  strTeam?: string;
  strStadium?: string | null;
  intFormedYear?: string | null;
  strBadge?: string | null;
  idESPN?: string | null;
}

interface TsdbPlayer {
  strPlayer?: string;
  strPosition?: string | null;
  strNumber?: string | null;
  strNationality?: string | null;
  strCutout?: string | null;
  strThumb?: string | null;
}

// ESPN club names TheSportsDB's fuzzy team search gets wrong, verified
// live: "Alavés" returns the women's Alavés Gloriosas, "Athletic Club"
// the Brazilian Athletic Club-MG, "Paris Saint-Germain" nothing at all,
// "FC Porto" the women's side, "Bodo/Glimt" nothing.
const TEAM_SEARCH_ALIASES: Record<string, string[]> = {
  alaves: ["Deportivo Alavés"],
  "athletic club": ["Athletic Bilbao"],
  "paris saint germain": ["Paris Saint Germain"],
  "fc porto": ["Porto"],
  "bodo glimt": ["Bodo Glimt"],
  "fc cologne": ["Köln"],
  internazionale: ["Inter Milan"],
  "stade rennais": ["Rennes"],
};

// Saudi Pro League clubs by their verified TheSportsDB id (checked live
// 2026-12-13). Its fuzzy team search cannot be trusted here: "Al Hilal"
// returns Al Hilal Wau in South Sudan, "Al Ahli" a Jordanian club,
// "Al Ittihad" the basketball side and "Al Shabab" a Palestinian club —
// which would put another club's fixtures, stadium and photos on the
// page. A club not listed here (a future promoted side) still goes
// through the normal search below.
const TSDB_SAUDI_TEAM_IDS: Record<string, string> = {
  "al hilal": "136013",
  "al nassr": "136022",
  "al qadsiah": "136015",
  "al ahli": "137721",
  "al ittihad": "136018",
  "neom sc": "150637",
  neom: "150637",
  "al ettifaq": "136017",
  "al shabab": "136020",
  "al kholood": "149112",
  "al diriyah": "152917",
  "al khaleej": "139080",
  "al fayha": "136014",
  "al faisaly": "136021",
  "al hazem": "136200",
  "al riyadh": "147445",
  "al taawoun": "136012",
  "al fateh": "136011",
  abha: "137855",
};

async function loadTsdbTeamInfoUncached(
  teamName: string,
  espnId?: string | null,
): Promise<TsdbTeamInfo | null> {
  const saudiId = TSDB_SAUDI_TEAM_IDS[normName(teamName)];
  if (saudiId) {
    const data = await tsdbSearchJson(
      `${TSDB_BASE}/lookupteam.php?id=${saudiId}`,
    );
    const team = (data as { teams?: TsdbTeamInfo[] } | null)?.teams?.[0];
    // Never fall through to the fuzzy search for these names: a failed
    // lookup means no club info this time, not another country's club.
    return team?.idTeam === saudiId ? team : null;
  }
  // ESPN and TheSportsDB do not always spell a club the same way, and
  // the fuzzy search can land on the women's team ("AFC Bournemouth"
  // returns AFC Bournemouth Women, while the men's side is stored as
  // "Bournemouth") — that silently broke every photo for such clubs.
  // Try spelling variants, drop women's/youth sides, and trust the
  // ESPN cross-reference id whenever one is known.
  const stripped = teamName
    .replace(/^(AFC|FC|CA|AC|AS|RC|SC|CD|UD|SD|RB|VfL|VfB|TSG|1\.)\s+/i, "")
    .replace(/\s+(FC|AFC|CF|AC)$/i, "")
    .trim();
  const queries = [
    ...new Set([
      ...(TEAM_SEARCH_ALIASES[normName(teamName)] ?? []),
      teamName,
      stripped,
    ].filter(Boolean)),
  ];
  const found: TsdbTeamInfo[] = [];
  for (const q of queries) {
    const data = await tsdbSearchJson(
      `${TSDB_BASE}/searchteams.php?t=${encodeURIComponent(q)}`,
    );
    const teams = (data as { teams?: TsdbTeamInfo[] } | null)?.teams ?? [];
    for (const t of teams) {
      if (!t.strTeam || /\b(women|femeni|femenino|gloriosas|youth|basket|u\d{2})\b/i.test(t.strTeam)) {
        continue;
      }
      if (!found.some((x) => x.idTeam === t.idTeam)) found.push(t);
    }
    if (espnId && found.some((t) => t.idESPN === espnId)) break;
    if (
      found.some(
        (t) =>
          normName(t.strTeam ?? "") === normName(teamName) ||
          normName(t.strTeam ?? "") === normName(stripped),
      )
    ) {
      break;
    }
  }
  if (found.length === 0) return null;
  if (espnId) {
    const byId = found.find((t) => t.idESPN === espnId);
    if (byId) return byId;
  }
  const wanted = normName(teamName);
  const wantedStripped = normName(stripped);
  return (
    found.find((t) => normName(t.strTeam ?? "") === wanted) ??
    found.find((t) => normName(t.strTeam ?? "") === wantedStripped) ??
    found.find((t) => tokenSubset(t.strTeam ?? "", teamName)) ??
    found[0] ??
    null
  );
}

// The same club is resolved again and again inside one page load (team
// info, player photo, career crests); keep the answer, and the in-flight
// request, for half an hour instead of re-searching TheSportsDB.
const tsdbTeamInfoCache = new Map<string, { at: number; job: Promise<TsdbTeamInfo | null> }>();

function loadTsdbTeamInfo(
  teamName: string,
  espnId?: string | null,
): Promise<TsdbTeamInfo | null> {
  const key = `${normName(teamName)}|${espnId ?? ""}`;
  const hit = tsdbTeamInfoCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.job;
  const job = loadTsdbTeamInfoUncached(teamName, espnId).then((info) => {
    if (!info) tsdbTeamInfoCache.delete(key); // a miss may be throttling
    return info;
  });
  tsdbTeamInfoCache.set(key, { at: Date.now(), job });
  return job;
}

async function loadTsdbPhotos(
  tsdbTeamId: string,
): Promise<{
  map: Map<string, { photo: string; cutout: boolean; player: TsdbPlayer }>;
  players: TsdbPlayer[];
}> {
  const data = await safe(
    fetchJson(`${TSDB_BASE}/lookup_all_players.php?id=${tsdbTeamId}`),
  );
  const players = (data as { player?: TsdbPlayer[] } | null)?.player ?? [];
  const map = new Map<string, { photo: string; cutout: boolean; player: TsdbPlayer }>();
  for (const p of players) {
    // Cutouts only: a transparent portrait in the club's kit. The
    // press thumb can be a suit, a costume or an old shirt.
    const photo = p.strCutout ?? null;
    if (!p.strPlayer || !photo) continue;
    map.set(normName(p.strPlayer), {
      photo,
      cutout: p.strCutout != null,
      player: p,
    });
  }
  return { map, players };
}

// The free lookup_all_players returns only the first ~10 squad members
// (alphabetically), so the stars a fan looks for (Mbappé, Bellingham…)
// never got a photo from it, and ESPN's roster carries a headshot for
// almost nobody. TheSportsDB's per-player search does carry cutouts for
// those players, so fill the gaps with it. A hit is accepted only when
// the returned player's name is the same name (same words, any order —
// "Son Heung-Min" vs "Heung-min Son") and it actually has a photo, which
// keeps namesakes out (a search for Mohamed Salah returns an unrelated
// Petrojet player whose name does not match exactly, so he is skipped).
function samePlayerName(a: string, b: string): boolean {
  const ta = normName(a).split(" ").filter(Boolean).sort();
  const tb = normName(b).split(" ").filter(Boolean).sort();
  return ta.length > 0 && ta.join(" ") === tb.join(" ");
}

interface TsdbSearchPlayer extends TsdbPlayer {
  idTeam?: string;
  idPlayer?: string;
  strTeam?: string;
}

function stripDiacritics(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

// Query spellings tried for one player, most precise first: the name as
// given, the name without diacritics, first+last token (dropping middle
// names), then each single token. TheSportsDB's search is a fuzzy
// best-match that returns ONE result, and it indexes players under
// alternate names too (searching "Pablo Gavira" returns "Gavi"), so
// variants find players the plain name misses.
function nameVariants(name: string): string[] {
  const out: string[] = [];
  const push = (v: string) => {
    const t = v.trim();
    if (t && !out.includes(t)) out.push(t);
  };
  push(name);
  push(stripDiacritics(name));
  const tokens = name.split(/\s+/).filter(Boolean);
  if (tokens.length >= 3) {
    push(`${tokens[0]} ${tokens[tokens.length - 1]}`);
  }
  if (tokens.length >= 2) {
    push(tokens[tokens.length - 1] ?? "");
    push(tokens[0] ?? "");
  }
  return out;
}

// Full legal names for famous players the sources list under a short
// name or mononym. TheSportsDB indexes them under these names, and its
// fuzzy search then returns the player stored under the short name.
// Every entry was verified live against the API (the search returns the
// player, with a photo, at the right club) — no unverified aliases.
const PLAYER_NAME_ALIASES: Record<string, string[]> = {
  pedri: ["Pedro González López"],
  gavi: ["Pablo Martín Páez Gavira", "Pablo Gavira"],
  rodri: ["Rodrigo Hernández Cascante"],
  "gerard martin": ["Gerard Martín Langreo"],
  alisson: ["Alisson Becker"],
  ederson: ["Ederson Moraes"],
  casemiro: ["Carlos Henrique Casemiro"],
  fabinho: ["Fabio Henrique Tavares"],
  marquinhos: ["Marcos Aoas Correa"],
  estevao: ["Estevao Willian"],
  // Verified live 2026-12-13: the plain name finds a namesake or
  // nobody, the full name finds the player at his current club (the
  // club check in pickAcceptedPhoto keeps these from ever supplying a
  // different club's player).
  wesley: ["Wesley França"],
  "luis suarez": ["Luis Javier Suárez"],
  "roberto fernandez": ["Roberto Fernández Jaén"],
  // Verified live 2026-12-13 (cutout at the current club): ESPN's
  // "Rômulo" is Rômulo Cardoso at RB Leipzig, "Javier Guerra" is
  // stored as Javi Guerra at Valencia, and Chelsea's "João Pedro"
  // otherwise finds a Penafiel namesake.
  romulo: ["Rômulo Cardoso"],
  "javier guerra": ["Javier Guerra Moreno"],
  "joao pedro": ["Joao Pedro Junqueira"],
};

// All query spellings for a player: generated variants plus any
// verified legal-name aliases for short/mononym listings.
function searchNamesFor(name: string): string[] {
  const out = nameVariants(name);
  for (const alias of PLAYER_NAME_ALIASES[normName(name)] ?? []) {
    if (!out.includes(alias)) out.push(alias);
  }
  return out;
}

// True when one name's word set is a subset of the other's ("Fermín" ⊂
// "Fermín López"; "Javier Navarro" ⊂ "Javier Navarro Rodríguez").
function tokenSubset(a: string, b: string): boolean {
  const ta = new Set(normName(a).split(" ").filter(Boolean));
  const tb = new Set(normName(b).split(" ").filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return false;
  const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  return [...small].every((t) => big.has(t));
}

// TheSportsDB's free search throttles bursts: eight parallel player
// searches during a refresh silently dropped real photos (Arda Güler,
// Amine Gouiri…) and the misses were then cached. Searches now run at
// most three at a time, retry once, and report errors as null so a
// throttled lookup is never cached as "no photo".
let tsdbSearchActive = 0;
const tsdbSearchQueue: Array<() => void> = [];

// Every TheSportsDB search (players AND clubs) goes through the same
// five-at-a-time gate with one retry. Club searches used to run
// unthrottled in the leader-photo burst, the shared free key dropped
// some, and the wrong/empty club id was then cached — which is how
// Felix Nmecha, Michael Olise, Michael Gregoritsch and Said El Mala
// ended up as initials in الهدافون while their current-club cutouts
// exist (all four verified live 2026-12-13).
async function tsdbSearchJson(url: string): Promise<unknown | null> {
  if (tsdbSearchActive >= 5) {
    await new Promise<void>((resolve) => tsdbSearchQueue.push(resolve));
  }
  tsdbSearchActive++;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const data = await safe(fetchJson(url));
      if (data) return data;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 700));
      }
    }
    return null;
  } finally {
    tsdbSearchActive--;
    tsdbSearchQueue.shift()?.();
  }
}

async function searchTsdbPlayers(
  query: string,
): Promise<TsdbSearchPlayer[] | null> {
  const data = await tsdbSearchJson(
    `${TSDB_BASE}/searchplayers.php?p=${encodeURIComponent(query)}`,
  );
  if (!data) return null;
  return (data as { player?: TsdbSearchPlayer[] }).player ?? [];
}

// ESPN and TheSportsDB spell plenty of clubs differently ("FC Cologne"
// vs "Köln", "Internazionale" vs "Inter Milan", "Stade Rennais" vs
// "Rennes", "AS Roma" vs "Roma", "FC Augsburg" vs "Augsburg"… — all
// seen live in the 2026-12-13 leader lists). A player search result
// carries its club name, so the current-club check accepts a club-id
// match OR one of these name equivalences; relying on the resolved id
// alone is what lost real portraits when that resolution was throttled
// or landed on another spelling.
const CLUB_NAME_ALIASES: Record<string, string> = {
  "fc cologne": "koln",
  cologne: "koln",
  internazionale: "inter milan",
  "athletic club": "athletic bilbao",
  "stade rennais": "rennes",
  "paris saint germain": "paris sg",
  deportivo: "deportivo de a coruna",
  "lask linz": "lask",
  "hamburg sv": "hamburg",
  "viking fk": "viking",
};

function clubTokens(name: string): Set<string> {
  const norm = normName(name);
  const canonical = CLUB_NAME_ALIASES[norm] ?? norm;
  return new Set(
    canonical.split(" ").filter((t) => t && t !== "and" && t !== "de"),
  );
}

function sameClubName(wanted: string, theirs: string | undefined): boolean {
  if (!wanted || !theirs) return false;
  const a = clubTokens(wanted);
  const b = clubTokens(theirs);
  if (a.size === 0 || b.size === 0) return false;
  // Equal, or one spelling inside the other ("Roma" in "AS Roma",
  // "Augsburg" in "FC Augsburg", "Freiburg" in "SC Freiburg",
  // "Alavés" in "Deportivo Alavés"). Keeping FC/AS/SC as tokens is
  // what stops "Paris FC" matching Paris Saint-Germain.
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  return [...small].every((t) => big.has(t));
}

type PhotoHit = { url: string; kind: "portrait" | "cutout" | "saudi" };

function photoOf(p: TsdbSearchPlayer): PhotoHit | null {
  return p.strCutout ? { url: p.strCutout, kind: "cutout" } : null;
}

// Find a photo for one player across the name variants. Two acceptance
// rules, both guarding against namesakes:
//  A) an exact same-name hit (same words, any order) — preferring the
//     hit whose club matches this team;
//  B) a hit TheSportsDB places at this very club (idTeam match) whose
//     name is a token-subset of the wanted name or vice versa — this is
//     how mononym-stored players ("Fermín") fill their full-name squad
//     entries, while a namesake at another club stays rejected.
async function searchTsdbPlayerPhoto(
  name: string,
  tsdbTeamId: string | null,
  teamName = "",
): Promise<PhotoHit | null | undefined> {
  const candidates: TsdbSearchPlayer[] = [];
  const seenIds = new Set<string>();
  let errored = false;
  for (const variant of searchNamesFor(name)) {
    const players = await searchTsdbPlayers(variant);
    if (players == null) {
      errored = true;
      continue;
    }
    for (const p of players) {
      if (!p.strPlayer || !p.strCutout) continue;
      const key = p.idPlayer ?? p.strPlayer;
      if (seenIds.has(key)) continue;
      seenIds.add(key);
      candidates.push(p);
    }
    const accepted = pickAcceptedPhoto(candidates, name, tsdbTeamId, teamName);
    if (accepted) return accepted;
  }
  const accepted = pickAcceptedPhoto(candidates, name, tsdbTeamId, teamName);
  return accepted ?? (errored ? undefined : null);
}

function pickAcceptedPhoto(
  candidates: TsdbSearchPlayer[],
  name: string,
  tsdbTeamId: string | null,
  teamName = "",
): PhotoHit | null {
  // When the club is known the portrait must be that club's: an exact
  // name at another club is a namesake (Luis Suárez of Inter Miami for
  // Sporting CP's Luis Suárez) or last season's shirt (a transferred
  // player TheSportsDB has not moved yet), and the user asked for this
  // season's kit only. No club match, no photo — initials instead.
  const clubKnown = tsdbTeamId != null || teamName.length > 0;
  const pool = clubKnown
    ? candidates.filter(
        (p) =>
          (tsdbTeamId != null && p.idTeam === tsdbTeamId) ||
          sameClubName(teamName, p.strTeam),
      )
    : candidates;
  const exact = pool.find(
    (p) => p.strPlayer && samePlayerName(p.strPlayer, name),
  );
  if (exact) return photoOf(exact);
  if (clubKnown) {
    const clubMate = pool.find(
      (p) => p.strPlayer && tokenSubset(p.strPlayer, name),
    );
    if (clubMate) return photoOf(clubMate);
    // Short first names at the same club ("Álex Grimaldo" for ESPN's
    // "Alejandro Grimaldo"): same surname, first names sharing a
    // three-letter prefix.
    const wanted = normName(name).split(" ").filter(Boolean);
    const surname = wanted[wanted.length - 1] ?? "";
    const first = wanted[0] ?? "";
    if (surname.length >= 4 && first.length >= 3) {
      const short = pool.find((p) => {
        const theirs = normName(p.strPlayer ?? "").split(" ").filter(Boolean);
        return (
          theirs[theirs.length - 1] === surname &&
          (theirs[0] ?? "").slice(0, 3) === first.slice(0, 3)
        );
      });
      if (short) return photoOf(short);
    }
  }
  return null;
}

// Fill missing squad photos via per-player search, in parallel batches
// so a first (uncached) team-page load stays responsive. Every missing
// player is tried (no cap): the common case resolves on the first
// variant, and only stubborn names cost extra lookups.
async function writeSnapshot(
  ctx: Ctx,
  key: string,
  payload: unknown,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const json = JSON.stringify(payload);
  const fetchedAt = new Date();
  await db
    .insert(schema.snapshots)
    .values({ key, payload: json, fetchedAt })
    .onConflictDoUpdate({
      target: schema.snapshots.key,
      set: { payload: json, fetchedAt },
    });
}

// Per-player photo lookups are the slow part of a lineup or squad page,
// so their result (hit or honest miss) is cached in the snapshots table.
function playerPhotoKey(name: string, teamName: string): string {
  return `photo_v4_${fnv1a(`${normName(teamName)}|${normName(name)}`)}`;
}

async function cachedPlayerPhoto(
  ctx: Ctx,
  name: string,
  teamName: string,
  tsdbTeamId: string | null,
): Promise<PhotoHit | null> {
  const key = playerPhotoKey(name, teamName);
  const row = await readSnapshotRow(ctx, key);
  if (row) {
    try {
      const cached = JSON.parse(row.payload) as {
        url: string | null;
        kind: "portrait" | "cutout";
      };
      // A week, so a new season or a transfer picks up the new kit.
      const ttl = cached.url ? 7 * 24 * 3600 * 1000 : 6 * 3600 * 1000;
      if (Date.now() - row.fetchedAt.getTime() < ttl) {
        return cached.url ? { url: cached.url, kind: cached.kind } : null;
      }
    } catch {
      // refetch below
    }
  }
  const hit = await searchTsdbPlayerPhoto(name, tsdbTeamId, teamName);
  if (hit === undefined) return null; // throttled lookup: retry next time
  await writeSnapshot(ctx, key, {
    url: hit?.url ?? null,
    kind: hit?.kind ?? "cutout",
  });
  return hit;
}

async function fillSquadPhotos(
  ctx: Ctx,
  squad: Array<{
    name: string;
    photo: string | null;
    cutout: boolean;
    photoKind: PhotoKindT;
  }>,
  tsdbTeamId: string | null,
  teamName = "",
): Promise<void> {
  // All at once: the TheSportsDB search gate (five) and the JSON gate
  // (six) already bound the real concurrency, and cached photos answer
  // from the database — batch barriers only added straggler waits.
  await Promise.all(
    squad
      .filter((p) => !p.photo)
      .map(async (p) => {
        const hit = await cachedPlayerPhoto(ctx, p.name, teamName, tsdbTeamId);
        if (hit) {
          p.photo = hit.url;
          p.cutout = hit.kind === "cutout";
          p.photoKind = hit.kind;
        }
      }),
  );
}

// ---------------------------------------------------------------------------
// Calculated player ratings
//
// ESPN publishes per-player match stats (goals, assists, shots, saves,
// fouls, cards, goals conceded) but no rating, and no other free source
// has one for these leagues. The rating below is therefore calculated
// here from those real stats, on the familiar 4-10 scale, and the UI
// says so. Formula: 6.5 for a starter (6.4 for a used substitute),
// +1.1 a goal, +0.7 an assist, +0.12 a shot on target, +0.04 a shot,
// +0.18 a save, clean-sheet and result bonuses by position, minus
// goals conceded, cards, own goals, fouls and offsides.
// ---------------------------------------------------------------------------

function calculatedRating(
  p: LineupPlayerT,
  starter: boolean,
  mine: number | null,
  theirs: number | null,
): number | null {
  if (!p.played) return null;
  const result =
    mine == null || theirs == null ? 0 : mine > theirs ? 0.3 : mine < theirs ? -0.2 : 0;
  const pos = p.position ?? "";
  const keeper = pos === "G" || pos === "GK";
  const defender = /^(RB|LB|CD|SW|D)/.test(pos);
  let r = starter ? 6.5 : 6.4;
  r += result;
  r += p.goals * 1.1 + p.assists * 0.7;
  r += p.shotsOnTarget * 0.12 + p.shots * 0.04;
  r += p.saves * 0.18;
  r += p.foulsSuffered * 0.04;
  if (p.goalsConceded === 0 && starter) r += keeper || defender ? 0.5 : 0.15;
  r -= p.goalsConceded * (keeper || defender ? 0.25 : 0.1);
  r -= p.ownGoals * 1.0;
  if (p.yellow) r -= 0.3;
  if (p.red) r -= 1.2;
  r -= p.fouls * 0.05 + p.offsides * 0.08;
  return Math.round(Math.min(10, Math.max(4, r)) * 100) / 100;
}

function computeRatings(detail: Omit<MatchDetail, "found">, match: Match): void {
  if (match.state === "pre") return;
  for (const side of detail.lineups) {
    if (side.kind !== "official") continue;
    const mine = side.homeAway === "home" ? match.home.score : match.away.score;
    const theirs = side.homeAway === "home" ? match.away.score : match.home.score;
    side.starters.forEach((p) => (p.rating = calculatedRating(p, true, mine, theirs)));
    side.subs.forEach((p) => (p.rating = calculatedRating(p, false, mine, theirs)));
  }
}

// ---------------------------------------------------------------------------
// Premier League official feed (Fantasy Premier League bootstrap):
// current-kit player portraits for every Premier League player plus the
// availability list (injured / suspended / doubtful, with the expected
// return the league publishes). Free, no key. ESPN's own soccer injuries
// endpoint is empty for every league here, so injuries are Premier
// League only and simply absent elsewhere.
// ---------------------------------------------------------------------------

interface PlPlayer {
  name: string;
  webName: string;
  teamId: number;
  status: string;
  news: string;
  photo: string;
}

interface PlData {
  teams: Array<{ id: number; name: string }>;
  players: PlPlayer[];
}

const PL_TEAM_NAMES: Record<string, string> = {
  "AFC Bournemouth": "Bournemouth",
  "Brighton & Hove Albion": "Brighton",
  "Leeds United": "Leeds",
  "Manchester City": "Man City",
  "Manchester United": "Man Utd",
  "Newcastle United": "Newcastle",
  "Nottingham Forest": "Nott'm Forest",
  "Tottenham Hotspur": "Spurs",
  "West Ham United": "West Ham",
  "Wolverhampton Wanderers": "Wolves",
  "Sheffield United": "Sheffield Utd",
  "Luton Town": "Luton",
};

async function loadPremierLeague(ctx: Ctx): Promise<PlData | null> {
  const row = await readSnapshotRow(ctx, "fpl_v3");
  if (row && Date.now() - row.fetchedAt.getTime() < 30 * 60 * 1000) {
    try {
      return JSON.parse(row.payload) as PlData;
    } catch {
      // refetch below
    }
  }
  const data = await safe(
    fetchJson("https://fantasy.premierleague.com/api/bootstrap-static/"),
  );
  const root = data as {
    teams?: Array<{ id?: number; name?: string }>;
    elements?: Array<{
      first_name?: string;
      second_name?: string;
      web_name?: string;
      team?: number;
      status?: string;
      news?: string;
      photo?: string;
    }>;
  } | null;
  if (!root?.teams || !root.elements) return null;
  const pl: PlData = {
    teams: root.teams
      .filter((t) => t.id != null && t.name)
      .map((t) => ({ id: t.id ?? 0, name: t.name ?? "" })),
    players: root.elements
      .filter((e) => e.team != null && e.status !== "u" && e.photo)
      .map((e) => ({
        name: `${e.first_name ?? ""} ${e.second_name ?? ""}`.trim(),
        webName: e.web_name ?? "",
        teamId: e.team ?? 0,
        status: e.status ?? "a",
        news: e.news ?? "",
        // This season's official portrait on the league's own CDN.
        // The season-numbered path (premierleague25) now answers 403,
        // which silently dropped every Premier League face; the
        // unnumbered path is the current season (verified 200,
        // 220x280, current kit).
        // The bootstrap photo field is "223094.jpg"; the CDN file is
        // "p223094.png" (without the p it answers 403).
        photo: `https://resources.premierleague.com/premierleague/photos/players/110x140/p${(e.photo ?? "").replace(/^p/i, "").replace(/\.jpg$/i, ".png")}`,
      })),
  };
  await writeSnapshot(ctx, "fpl_v3", pl);
  return pl;
}

function plPlayersFor(pl: PlData | null, teamName: string): PlPlayer[] {
  if (!pl) return [];
  const wanted = PL_TEAM_NAMES[teamName] ?? teamName;
  const team =
    pl.teams.find((t) => t.name === wanted) ??
    pl.teams.find((t) => normName(t.name) === normName(wanted));
  return team ? pl.players.filter((p) => p.teamId === team.id) : [];
}

// Match an ESPN name to a Premier League player of the same club. The
// feeds spell players differently ("Gabriel Magalhães" vs "Gabriel dos
// Santos Magalhães", "Ben White" vs "Benjamin White", mononyms like
// "Rayan"), so a hit needs the surname (or two shared words, or a
// mononym) and a unique best score — a shared first name never matches.
function matchPlPlayer(players: PlPlayer[], name: string): PlPlayer | null {
  const tokens = normName(name).split(" ").filter(Boolean);
  if (tokens.length === 0) return null;
  const last = tokens[tokens.length - 1] ?? "";
  let best: PlPlayer | null = null;
  let bestScore = 0;
  let tied = false;
  for (const p of players) {
    const theirs = new Set(
      normName(`${p.name} ${p.webName}`).split(" ").filter(Boolean),
    );
    const shared = tokens.filter((t) => theirs.has(t));
    if (shared.length === 0) continue;
    if (
      tokens.length > 1 &&
      shared.length < 2 &&
      !shared.includes(last)
    ) {
      continue;
    }
    if (!shared.some((t) => t.length >= 3)) continue;
    const score =
      shared.length * 20 +
      (shared.includes(last) ? 8 : 0) +
      (normName(p.name) === normName(name) ? 30 : 0) +
      shared.reduce((n, t) => n + Math.min(t.length, 8), 0);
    if (score > bestScore) {
      best = p;
      bestScore = score;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

// Only a league portrait whose bytes actually download: the CDN file
// answers 403 for plenty of current players (verified Alisson Becker,
// Ronald Araujo, Florian Wirtz), and taking the URL on trust blocked
// the current-club cutout that would have filled the circle.
async function applyPlPhotos(
  ctx: Ctx,
  players: Array<{
    name: string;
    photo: string | null;
    cutout: boolean;
    photoKind: PhotoKindT;
  }>,
  plPlayers: PlPlayer[],
): Promise<void> {
  if (plPlayers.length === 0) return;
  await Promise.all(
    players.map(async (p) => {
      const hit = matchPlPlayer(plPlayers, p.name);
      if (hit && (await ownImage(ctx, hit.photo))) {
        p.photo = hit.photo;
        p.cutout = false;
        p.photoKind = "portrait";
      }
    }),
  );
}
const INJURY_NOTE_AR: Array<[RegExp, string]> = [
  [/anterior cruciate ligament/i, "إصابة في الرباط الصليبي الأمامي"],
  [/cruciate ligament injury/i, "إصابة في الرباط الصليبي"],
  [/hamstring injury/i, "إصابة في العضلة الخلفية"],
  [/leg injury/i, "إصابة في الساق"],
  [/abdominal injury/i, "إصابة في البطن"],
  [/thigh injury/i, "إصابة في الفخذ"],
  [/ankle injury/i, "إصابة في الكاحل"],
  [/knee injury/i, "إصابة في الركبة"],
  [/groin injury/i, "إصابة في العضلة الضامة"],
  [/calf injury/i, "إصابة في ربلة الساق"],
  [/shoulder injury/i, "إصابة في الكتف"],
  [/back injury/i, "إصابة في الظهر"],
  [/hip injury/i, "إصابة في الورك"],
  [/foot injury/i, "إصابة في القدم"],
  [/head injury/i, "إصابة في الرأس"],
  [/muscle injury/i, "إصابة عضلية"],
  [/illness/i, "مرض"],
  [/suspended/i, "موقوف"],
  [/expected back/i, "العودة المتوقعة"],
  [/unknown return date/i, "تاريخ العودة غير معروف"],
  [/chance of playing/i, "احتمال اللعب"],
  [/late fitness test/i, "اختبار لياقة أخير"],
  [/knock/i, "كدمة"],
];

function injuryNoteAr(raw: string): string | null {
  let note = raw.trim();
  if (!note) return null;
  for (const [re, ar] of INJURY_NOTE_AR) note = note.replace(re, ar);
  return note.replace(/\s+-\s+/g, " · ");
}

function unavailableFromPl(
  plPlayers: PlPlayer[],
): LineupSide["unavailable"] {
  return plPlayers
    .filter((p) => p.status === "i" || p.status === "s" || p.status === "d")
    .map((p) => {
      const parts = p.name.split(/\s+/).filter(Boolean);
      const shortName = parts[1] ?? parts[0] ?? p.webName;
      return {
        name:
          parts.length >= 2 ? `${parts[0]} ${parts[1]}` : p.name,
        shortName: shortName ?? null,
        jersey: null,
        photo: p.photo,
        photoKind: "portrait" as const,
        status:
          p.status === "s"
            ? ("suspended" as const)
            : p.status === "d"
              ? ("doubtful" as const)
              : ("injured" as const),
        note: injuryNoteAr(p.news),
      };
    });
}

// ---------------------------------------------------------------------------
// Head coach: the current manager from the club's Wikipedia infobox
// (ESPN's coach field is years stale — it still lists Arsène Wenger at
// Arsenal — and TheSportsDB's free team lookup has no manager). The
// photo comes from TheSportsDB, then Wikimedia.
// ---------------------------------------------------------------------------

async function loadCoach(
  ctx: Ctx,
  teamName: string,
  tsdbTeamId: string | null,
): Promise<{ name: string; photo: string | null } | null> {
  const key = `coach_v1_${fnv1a(normName(teamName))}`;
  const row = await readSnapshotRow(ctx, key);
  if (row) {
    try {
      const cached = JSON.parse(row.payload) as {
        name: string | null;
        photo: string | null;
      };
      const ttl = cached.name ? 7 * 24 * 3600 * 1000 : 24 * 3600 * 1000;
      if (Date.now() - row.fetchedAt.getTime() < ttl) {
        return cached.name ? { name: cached.name, photo: cached.photo } : null;
      }
    } catch {
      // refetch below
    }
  }
  let coach: { name: string; photo: string | null } | null = null;
  const search = await safe(
    fetchJson(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=5&srsearch=${encodeURIComponent(`${teamName} football club`)}`,
    ),
  );
  const titles = (
    (search as { query?: { search?: Array<{ title?: string }> } } | null)
      ?.query?.search ?? []
  )
    .map((x) => x.title ?? "")
    .filter(
      (t) =>
        t &&
        !/women|femení|femenino|youth|season|reserves|castilla|basketball|list of/i.test(
          t,
        ),
    );
  const distinctive = normName(teamName)
    .split(" ")
    .filter((t) => t.length >= 3 && !["club", "real", "city"].includes(t));
  const title =
    titles.find((t) =>
      distinctive.some((d) => normName(t).split(" ").includes(d)),
    ) ?? titles[0];
  if (title) {
    const page = await safe(
      fetchJson(
        `https://en.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&rvsection=0&format=json&formatversion=2&titles=${encodeURIComponent(title)}`,
      ),
    );
    const content =
      (
        page as {
          query?: {
            pages?: Array<{
              revisions?: Array<{ slots?: { main?: { content?: string } } }>;
            }>;
          };
        } | null
      )?.query?.pages?.[0]?.revisions?.[0]?.slots?.main?.content ?? "";
    const line = /^\s*\|\s*manager\s*=\s*(.+)$/m.exec(content)?.[1] ?? "";
    const link = /\[\[([^\]|#]+)(?:\|[^\]]*)?\]\]/.exec(line)?.[1]?.trim();
    if (link) {
      let photo: string | null = null;
      const tsdb = await cachedPlayerPhoto(ctx, link, teamName, tsdbTeamId);
      photo = tsdb?.url ?? null;
      if (!photo) {
        const img = await safe(
          fetchJson(
            `https://en.wikipedia.org/w/api.php?action=query&prop=pageimages&pithumbsize=400&format=json&formatversion=2&titles=${encodeURIComponent(link)}`,
          ),
        );
        photo =
          (
            img as {
              query?: {
                pages?: Array<{ thumbnail?: { source?: string } }>;
              };
            } | null
          )?.query?.pages?.[0]?.thumbnail?.source ?? null;
      }
      coach = { name: link, photo };
    }
  }
  await writeSnapshot(ctx, key, {
    name: coach?.name ?? null,
    photo: coach?.photo ?? null,
  });
  return coach;
}

// ---------------------------------------------------------------------------
// Predicted lineups and lineup enrichment
//
// No free source publishes a predicted XI for these leagues, so the
// prediction is the club's most recent official starting XI in this
// competition — labelled as predicted, with the match it came from —
// and, in the Premier League, players the league lists as injured or
// suspended are replaced by the last player who started in that place
// (or a bench player). The moment ESPN publishes this match's real
// roster (usually about an hour before kick-off) the official XI takes
// over; the detail cache tightens to a minute near kick-off.
// ---------------------------------------------------------------------------

async function loadPredictedSide(
  league: LeagueDef,
  teamId: string,
  teamName: string,
  homeAway: "home" | "away",
  kickoffUtc: string,
  plPlayers: PlPlayer[],
): Promise<LineupSide | null> {
  if (!league.espn || !teamId) return null;
  const sched = await safe(
    fetchJson(
      `${ESPN_BASE}/site/v2/sports/soccer/${league.espn}/teams/${teamId}/schedule`,
    ),
  );
  const events = (sched as EspnSchedule | null)?.events ?? [];
  const played = events
    .map((e) => parseEspnMatch(league.id, e))
    .filter(
      (m): m is Match =>
        m != null &&
        m.state === "post" &&
        m.sourceId !== "" &&
        m.kickoffUtc < kickoffUtc,
    )
    .sort((a, b) => b.kickoffUtc.localeCompare(a.kickoffUtc));
  const sideOf = async (m: Match): Promise<LineupSide | null> => {
    const data = await safe(
      fetchJson(
        `${ESPN_BASE}/site/v2/sports/soccer/${league.espn}/summary?event=${m.sourceId}`,
      ),
    );
    const rosters = (data as EspnSummary | null)?.rosters ?? [];
    const r =
      rosters.find((x) => x.team?.id === teamId) ??
      rosters.find((x) => x.team?.displayName === teamName);
    return r ? parseEspnRosterSide(r, "predicted") : null;
  };
  let side: LineupSide | null = null;
  let basedOnMatch: Match | null = null;
  let index = 0;
  for (; index < Math.min(played.length, 3); index += 1) {
    const m = played[index];
    if (!m) break;
    side = await sideOf(m);
    if (side && side.starters.length >= 10) {
      basedOnMatch = m;
      break;
    }
    side = null;
  }
  if (!side || !basedOnMatch) return null;
  side.homeAway = homeAway;
  side.team = teamName;
  side.teamId = teamId;
  side.basedOn = `${basedOnMatch.home.name} × ${basedOnMatch.away.name} · ${basedOnMatch.kickoffUtc.slice(0, 10)}`;

  const isOut = (name: string): boolean => {
    const p = matchPlPlayer(plPlayers, name);
    return p?.status === "i" || p?.status === "s";
  };
  const holes = side.starters.filter((p) => isOut(p.name));
  if (holes.length > 0) {
    const earlier: LineupSide[] = [];
    for (
      let i = index + 1;
      i < Math.min(played.length, index + 4);
      i += 1
    ) {
      const m = played[i];
      if (!m) break;
      const s = await sideOf(m);
      if (s) earlier.push(s);
    }
    for (const hole of holes) {
      const taken = new Set(side.starters.map((p) => normName(p.name)));
      const usable = (p: LineupPlayerT) =>
        !taken.has(normName(p.name)) && !isOut(p.name);
      let replacement: LineupPlayerT | null = null;
      for (const s of earlier) {
        replacement =
          s.starters.find(
            (p) =>
              usable(p) &&
              hole.formationPlace != null &&
              p.formationPlace === hole.formationPlace,
          ) ??
          s.starters.find((p) => usable(p) && p.position === hole.position) ??
          null;
        if (replacement) break;
      }
      replacement ??=
        side.subs.find((p) => usable(p) && p.position !== "SUB") ??
        side.subs.find(usable) ??
        null;
      if (replacement) {
        const at = side.starters.indexOf(hole);
        side.starters[at] = {
          ...replacement,
          position: hole.position,
          formationPlace: hole.formationPlace,
        };
      }
    }
  }
  side.subs = [];
  return side;
}

// A European fixture opened from a team page can come from TheSportsDB
// (ESPN's team schedule stops at the last played match), and that source
// has no lineups. Find the same match on ESPN's scoreboard for that day
// so the predicted / official XI works from team pages too.
async function resolveEspnMatch(
  league: LeagueDef,
  match: Match,
): Promise<Match | null> {
  if (!league.espn) return null;
  const sameTeam = (a: string, b: string) =>
    normName(a) === normName(b) || tokenSubset(a, b);
  const day = new Date(match.kickoffUtc);
  const stamps = [-1, 0, 1].map((off) => {
    const d = new Date(day);
    d.setUTCDate(d.getUTCDate() + off);
    return d.toISOString().slice(0, 10).replace(/-/g, "");
  });
  const boards = await Promise.all(
    stamps.map((stamp) =>
      safe(
        fetchJson(
          `${ESPN_BASE}/site/v2/sports/soccer/${league.espn}/scoreboard?dates=${stamp}`,
        ),
      ),
    ),
  );
  for (const board of boards) {
    const events = (board as { events?: EspnEvent[] } | null)?.events ?? [];
    for (const e of events) {
      const m = parseEspnMatch(league.id, e);
      if (
        m &&
        sameTeam(m.home.name, match.home.name) &&
        sameTeam(m.away.name, match.away.name)
      ) {
        return m;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Missing lineup photos only
//
// The normal lineup pass above is unchanged (Premier League portraits,
// then a current-club TheSportsDB cutout). This second pass runs only
// for match-lineup players who would still show initials: the official
// current-season Ligue 1 / Serie A portrait for their own club, then a
// slightly wider current-club TheSportsDB name match. It is deliberately
// not used by squads, leaders or player pages, and it still rejects
// press thumbs, other clubs, default silhouettes and stale kits.
// ---------------------------------------------------------------------------

function photoNorm(s: string): string {
  return normName(
    s
      .replace(/þ/gi, "th")
      .replace(/ð/gi, "d")
      .replace(/œ/gi, "oe")
      .replace(/['’`]/g, ""),
  );
}

function photoTokens(s: string): string[] {
  return photoNorm(s).split(" ").filter(Boolean);
}

function sameJersey(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && x > 0 && x === y;
}

// Short or transliterated first names ("Dani" / "Daniel", "Illia" /
// "Ilya"). This is only ever combined with the same club and surname.
function closeFirstName(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) >= 3 && a.slice(0, 3) === b.slice(0, 3)) {
    return true;
  }
  if (Math.min(a.length, b.length) < 4) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = next;
  }
  return (prev[b.length] ?? 99) <= 2;
}

interface OfficialLineupPhoto {
  teams: string[];
  names: string[];
  jersey: string | null;
  photo: string;
  kind: "cutout" | "scores365" | null;
}

async function cachedLineupData<T>(
  ctx: Ctx,
  key: string,
  load: () => Promise<T | null>,
): Promise<T | null> {
  const row = await readSnapshotRow(ctx, key);
  let stale: T | null = null;
  if (row) {
    try {
      stale = JSON.parse(row.payload) as T;
      if (Date.now() - row.fetchedAt.getTime() < 3 * 24 * 3600 * 1000) {
        return stale;
      }
    } catch {
      // refetch below
    }
  }
  const fresh = await load();
  if (fresh) {
    await writeSnapshot(ctx, key, fresh);
    return fresh;
  }
  return stale;
}

// Ligue 1's own public site feed (no key): the active current-season
// clubs, then one club summary whose squad carries each player's
// official current-season face picture and shirt number. Players the
// league itself only has a default silhouette for are dropped.
interface Ligue1Club {
  id: string;
  names: string[];
}

let ligue1ClubsInflight: Promise<Ligue1Club[] | null> | null = null;

function loadLigue1Clubs(ctx: Ctx): Promise<Ligue1Club[] | null> {
  ligue1ClubsInflight ??= cachedLineupData<Ligue1Club[]>(
    ctx,
    "ligue1_lineup_clubs_v1",
    async () => {
      const data = await safe(
        fetchJson("https://ma-api.ligue1.fr/championship-clubs"),
      );
      const clubs = (
        data as {
          championshipsClubs?: Record<
            string,
            {
              id?: string;
              name?: string;
              officialName?: string;
              shortName?: string;
              displayName?: string;
              knownNames?: string[] | null;
              championships?: Record<string, { active?: number }>;
            }
          >;
        } | null
      )?.championshipsClubs;
      if (!clubs) return null;
      const out = Object.values(clubs)
        .filter((c) => c.id && c.championships?.["1"]?.active)
        .map((c) => ({
          id: c.id ?? "",
          names: [
            ...new Set(
              [
                c.name,
                c.officialName,
                c.shortName,
                c.displayName,
                ...(c.knownNames ?? []),
              ].filter((n): n is string => !!n),
            ),
          ],
        }));
      return out.length >= 10 ? out : null;
    },
  ).finally(() => {
    ligue1ClubsInflight = null;
  });
  return ligue1ClubsInflight;
}

async function loadLigue1LineupPhotos(
  ctx: Ctx,
  teamName: string,
): Promise<OfficialLineupPhoto[]> {
  const clubs = await loadLigue1Clubs(ctx);
  const club = clubs?.find((c) =>
    c.names.some(
      (n) => photoNorm(n) === photoNorm(teamName) || sameClubName(teamName, n),
    ),
  );
  if (!club) return [];
  const photos = await cachedLineupData<OfficialLineupPhoto[]>(
    ctx,
    `ligue1_lineup_club_v1_${fnv1a(club.id)}`,
    async () => {
      const data = await safe(
        fetchJson(
          `https://ma-api.ligue1.fr/championship-club-summary/${encodeURIComponent(club.id)}`,
        ),
      );
      const players = (
        data as {
          squad?: {
            players?: Record<
              string,
              {
                firstName?: string;
                lastName?: string;
                jerseyNumber?: number;
                assets?: {
                  facePictures?: { large?: string; medium?: string };
                };
              }
            >;
          };
        } | null
      )?.squad?.players;
      if (!players) return null;
      const out = Object.values(players).flatMap((p) => {
        const photo =
          p.assets?.facePictures?.large ?? p.assets?.facePictures?.medium;
        const name = `${p.firstName ?? ""} ${p.lastName ?? ""}`.trim();
        if (!name || !photo || photo.includes("defaultAssets")) return [];
        return [
          {
            teams: club.names,
            names: [name],
            jersey: p.jerseyNumber ? String(p.jerseyNumber) : null,
            photo,
            // Already a tight square face picture: the client's plain
            // cover framing is the right one, no cutout scaling.
            kind: null,
          } satisfies OfficialLineupPhoto,
        ];
      });
      return out.length >= 10 ? out : null;
    },
  );
  return photos ?? [];
}

// Lega Serie A's own public site feed (no key): the current season is
// discovered, never hard-coded, and its player list is stripped to
// club, name spellings, shirt number and the official home-kit portrait
// before caching. The full list is asked for at most once every three
// days, and only when a Serie A (or Italian Champions League) lineup
// still has a player without a photo.
let serieALineupInflight: Promise<OfficialLineupPhoto[] | null> | null = null;

function loadSerieALineupPhotos(
  ctx: Ctx,
): Promise<OfficialLineupPhoto[] | null> {
  serieALineupInflight ??= cachedLineupData<OfficialLineupPhoto[]>(
    ctx,
    "seriea_lineup_photos_v1",
    async () => {
      const base = "https://api-sdp.legaseriea.it/v1/serie-a/football";
      const competitions = await safe(
        fetchJson(`${base}/competitions?locale=en-GB`),
      );
      const competition = (
        competitions as {
          competitions?: Array<{
            competitionId?: string;
            name?: string;
            officialName?: string;
          }>;
        } | null
      )?.competitions?.find((c) =>
        /^Serie A\b/i.test(c.officialName ?? c.name ?? ""),
      );
      if (!competition?.competitionId) return null;
      const seasons = await safe(
        fetchJson(
          `${base}/competitions/${encodeURIComponent(competition.competitionId)}/seasons?locale=en-GB`,
        ),
      );
      const seasonId = (
        seasons as { seasons?: Array<{ seasonId?: string }> } | null
      )?.seasons?.[0]?.seasonId;
      if (!seasonId) return null;

      interface SerieAPlayer {
        team?: {
          shortName?: string;
          officialName?: string;
          mediaName?: string;
        };
        bibNumber?: string;
        mediaFirstName?: string;
        mediaLastName?: string;
        shirtName?: string;
        shortName?: string;
        displayName?: string;
        imagery?: { playerImage_home_middle?: string };
      }
      const page = async (n: number) =>
        (await safe(
          fetchJson(
            `${base}/seasons/${encodeURIComponent(seasonId)}/stats/players?category=General&page=${n}&locale=en-GB`,
          ),
        )) as {
          players?: SerieAPlayer[];
          pagination?: { totalPages?: number };
        } | null;
      const first = await page(1);
      const total = Math.min(first?.pagination?.totalPages ?? 0, 30);
      if (!first?.players || total < 1) return null;
      const rest = await Promise.all(
        Array.from({ length: total - 1 }, (_, i) => page(i + 2)),
      );
      if (rest.some((p) => !p?.players)) return null;
      const out = [first, ...rest].flatMap((p) =>
        (p?.players ?? []).flatMap((player) => {
          const image = player.imagery?.playerImage_home_middle;
          const names = [
            ...new Set(
              [
                player.shirtName,
                player.shortName,
                player.displayName,
                `${player.mediaFirstName ?? ""} ${player.mediaLastName ?? ""}`.trim(),
              ].filter((n): n is string => !!n?.trim()),
            ),
          ];
          const teams = [
            ...new Set(
              [
                player.team?.officialName,
                player.team?.shortName,
                player.team?.mediaName,
              ].filter((n): n is string => !!n),
            ),
          ];
          if (!image || names.length === 0 || teams.length === 0) return [];
          return [
            {
              teams,
              names,
              jersey: player.bibNumber?.trim() || null,
              photo: image.startsWith("http")
                ? image
                : `https://media-sdp.legaseriea.it/${image.replace(/^\//, "")}`,
              kind: "cutout",
            } satisfies OfficialLineupPhoto,
          ];
        }),
      );
      return out.length >= 300 ? out : null;
    },
  ).finally(() => {
    serieALineupInflight = null;
  });
  return serieALineupInflight;
}

// One official portrait inside the player's own club. A full name (or
// the wanted name inside the league's fuller spelling) wins; a weaker
// hit needs the same shirt number plus a distinctive shared word, which
// is how "Otavio" and "Zabi Gueu" find Otavio Ataide Da Silva and
// Patrick Zabi without ever taking a team-mate's face. Ties stay empty.
function officialLineupPhotoFor(
  player: { name: string; jersey: string | null },
  pool: OfficialLineupPhoto[],
): OfficialLineupPhoto | null {
  const wanted = photoTokens(player.name);
  if (wanted.length === 0) return null;
  const surname = wanted[wanted.length - 1] ?? "";
  let best: OfficialLineupPhoto | null = null;
  let bestScore = 0;
  let tied = false;
  for (const candidate of pool) {
    const aliases = candidate.names.filter(Boolean);
    const combined = new Set(aliases.flatMap(photoTokens));
    const shared = wanted.filter((t) => combined.has(t));
    const jersey = sameJersey(player.jersey, candidate.jersey);
    let score = 0;
    if (aliases.some((a) => photoNorm(a) === photoNorm(player.name))) {
      score = 130;
    } else if (wanted.length >= 2 && shared.length === wanted.length) {
      score = 115;
    } else if (
      aliases.some((a) => {
        const tokens = photoTokens(a);
        return tokens.length >= 2 && tokens.every((t) => wanted.includes(t));
      })
    ) {
      score = 110;
    } else if (
      surname.length >= 4 &&
      combined.has(surname) &&
      aliases.some((a) =>
        closeFirstName(wanted[0] ?? "", photoTokens(a)[0] ?? ""),
      )
    ) {
      score = 105;
    } else if (shared.length >= 2) {
      score = 90 + shared.length * 5;
    } else if (
      jersey &&
      shared.some((t) => t.length >= 4 || wanted.length === 1)
    ) {
      score = 95;
    }
    if (score && jersey) score += 15;
    else if (score && player.jersey && candidate.jersey) score -= 8;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
      tied = false;
    } else if (score > 0 && score === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

const FRENCH_LINEUP_CLUBS = new Set([
  "paris saint germain", "paris fc", "marseille", "lyon", "lille",
  "as monaco", "monaco", "lens", "nice", "stade rennais", "rennes",
  "strasbourg", "toulouse", "brest", "lorient", "aj auxerre", "auxerre",
  "angers", "le havre ac", "le havre", "le mans", "troyes", "nantes",
  "montpellier", "reims", "saint etienne",
]);
const ITALIAN_LINEUP_CLUBS = new Set([
  "internazionale", "inter milan", "ac milan", "milan", "juventus",
  "napoli", "as roma", "roma", "lazio", "atalanta", "bologna",
  "fiorentina", "torino", "udinese", "genoa", "cagliari", "como",
  "parma", "lecce", "sassuolo", "venezia", "monza", "frosinone",
  "empoli", "hellas verona", "verona", "salernitana",
]);

interface LineupTsdbCandidate {
  name: string;
  photo: string;
  position: string | null;
  jersey: string | null;
}

function relaxedTsdbLineupPhoto(
  player: LineupPlayerT,
  candidates: LineupTsdbCandidate[],
  lineup: LineupPlayerT[],
): string | null {
  const wanted = photoTokens(player.name);
  if (wanted.length === 0) return null;
  const surname = wanted[wanted.length - 1] ?? "";
  let best: LineupTsdbCandidate | null = null;
  let bestScore = 0;
  let tied = false;
  for (const candidate of candidates) {
    const theirs = photoTokens(candidate.name);
    const shared = wanted.filter((t) => theirs.includes(t));
    const jersey = sameJersey(player.jersey, candidate.jersey);
    let score = 0;
    if (photoNorm(candidate.name) === photoNorm(player.name)) score = 130;
    else if (
      Math.min(wanted.length, theirs.length) >= 2 &&
      (shared.length === wanted.length || shared.length === theirs.length)
    ) {
      score = 115;
    } else if (
      surname.length >= 4 &&
      theirs.includes(surname) &&
      closeFirstName(wanted[0] ?? "", theirs[0] ?? "")
    ) {
      score = 105;
    } else if (shared.length >= 2) score = 95 + shared.length * 5;
    else if (wanted.length === 1 && surname.length >= 4 && theirs.includes(surname)) {
      score = 100;
    } else if (jersey && shared.some((t) => t.length >= 4)) score = 100;
    if (score && jersey) score += 10;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
      tied = false;
    } else if (score > 0 && score === bestScore) {
      tied = true;
    }
  }
  if (best && !tied) return best.photo;
  if (tied || surname.length < 4) return null;
  // The sources sometimes use different given names for the same man
  // ("Kouakou Gadou" / "Joane Gadou"). Take that only when he is the
  // club's one candidate with the surname, nobody else in this lineup
  // shares it, and the goalkeeper/outfield roles do not conflict.
  if (
    lineup.some(
      (p) =>
        p !== player &&
        (photoTokens(p.name)[photoTokens(p.name).length - 1] ?? "") === surname,
    )
  ) {
    return null;
  }
  const surnameHits = candidates.filter((c) =>
    photoTokens(c.name).includes(surname),
  );
  const only = surnameHits.length === 1 ? surnameHits[0] : undefined;
  if (!only) return null;
  const pos = (player.position ?? "").toUpperCase();
  const keeper = pos === "G" || pos === "GK";
  const candidateKeeper = /goalkeeper/i.test(only.position ?? "");
  if (pos && pos !== "SUB" && only.position && keeper !== candidateKeeper) {
    return null;
  }
  return only.photo;
}

async function fillMissingLineupPhotos(
  ctx: Ctx,
  league: LeagueDef,
  side: LineupSide,
  tsdbTeamId: string | null,
): Promise<void> {
  const lineup = [...side.starters, ...side.subs];
  if (lineup.every((p) => p.photo)) return;
  const teamKey = photoNorm(side.team);
  const pools: OfficialLineupPhoto[][] = [];
  if (
    league.id === "fra.1" ||
    (league.id === "uefa.champions" && FRENCH_LINEUP_CLUBS.has(teamKey))
  ) {
    pools.push(await loadLigue1LineupPhotos(ctx, side.team));
  }
  if (
    league.id === "ita.1" ||
    (league.id === "uefa.champions" && ITALIAN_LINEUP_CLUBS.has(teamKey))
  ) {
    const serieA = (await loadSerieALineupPhotos(ctx)) ?? [];
    pools.push(
      serieA.filter((p) =>
        p.teams.some(
          (t) => photoNorm(t) === teamKey || sameClubName(side.team, t),
        ),
      ),
    );
  }
  for (const pool of pools) {
    if (pool.length === 0) continue;
    await Promise.all(
      lineup
        .filter((p) => !p.photo)
        .map(async (p) => {
          const hit = officialLineupPhotoFor(p, pool);
          // Only a portrait whose bytes actually download, so a dead
          // official file can still fall through to the club cutout.
          if (hit && (await ownImage(ctx, hit.photo))) {
            p.photo = hit.photo;
            p.cutout = hit.kind === "cutout";
            p.photoKind = hit.kind;
          }
        }),
    );
  }

  let clubPromise: Promise<LineupTsdbCandidate[]> | null = null;
  const clubCandidates = () => {
    clubPromise ??= tsdbTeamId
      ? loadTsdbPhotos(tsdbTeamId).then(({ players }) =>
          players.flatMap((p) =>
            p.strPlayer && p.strCutout
              ? [
                  {
                    name: p.strPlayer,
                    photo: p.strCutout,
                    position: p.strPosition ?? null,
                    jersey: p.strNumber ?? null,
                  },
                ]
              : [],
          ),
        )
      : Promise.resolve([]);
    return clubPromise;
  };

  await Promise.all(
    lineup
      .filter((p) => !p.photo)
      .map(async (p) => {
        const key = `lineup_photo_v1_${fnv1a(`${photoNorm(side.team)}|${photoNorm(p.name)}|${p.jersey ?? ""}`)}`;
        const row = await readSnapshotRow(ctx, key);
        if (row) {
          try {
            const cached = JSON.parse(row.payload) as { url: string | null };
            const ttl = cached.url ? 7 * 24 * 3600 * 1000 : 6 * 3600 * 1000;
            if (Date.now() - row.fetchedAt.getTime() < ttl) {
              if (cached.url) {
                p.photo = cached.url;
                p.cutout = true;
                p.photoKind = "cutout";
              }
              return;
            }
          } catch {
            // refetch below
          }
        }
        const byPhoto = new Map<string, LineupTsdbCandidate>();
        for (const c of await clubCandidates()) byPhoto.set(c.photo, c);
        let errored = false;
        const variants = [
          ...new Set([...searchNamesFor(p.name), photoNorm(p.name)]),
        ].filter(Boolean);
        for (const variant of variants) {
          const players = await searchTsdbPlayers(variant);
          if (players == null) {
            errored = true;
            continue;
          }
          for (const candidate of players) {
            if (!candidate.strPlayer || !candidate.strCutout) continue;
            const sameClub =
              (tsdbTeamId != null && candidate.idTeam === tsdbTeamId) ||
              sameClubName(side.team, candidate.strTeam);
            if (!sameClub) continue;
            byPhoto.set(candidate.strCutout, {
              name: candidate.strPlayer,
              photo: candidate.strCutout,
              position: candidate.strPosition ?? null,
              jersey: candidate.strNumber ?? null,
            });
          }
        }
        const url = relaxedTsdbLineupPhoto(p, [...byPhoto.values()], lineup);
        if (!errored || url) await writeSnapshot(ctx, key, { url });
        if (url) {
          p.photo = url;
          p.cutout = true;
          p.photoKind = "cutout";
        }
      }),
  );
}


// ---------------------------------------------------------------------------
// Big-five missing photos (2026-12-13): only players still showing
// initials after the Premier League portrait and the current-club
// TheSportsDB cutout. Ligue 1 / Serie A squads first get the same
// official current-season league portrait their lineups already use,
// then every big-five club gets 365Scores' current squad portrait --
// the same public feed and image cache as the Botola and Saudi squads,
// with the player listed at this very club. Checked by eye before
// wiring: Mamardashvili and Victor Munoz (Liverpool), Gerard Martin
// (Barcelona), Carlos Espi (Real Madrid), Gadou and Konstantelias
// (Dortmund), Ezequiel Fernandez (Leverkusen), Luis Henrique (Inter),
// Comotto (Milan), Kenan Yildiz (Juventus), Zabarnyi (PSG), Emerson
// and Egan-Riley (Marseille) and Detourbet (Monaco) all wear the
// current club shirt with its crest. A portrait the feed does not
// have answers 404 and the player keeps initials; no other club, no
// press photo and no silhouette is ever taken. Club ids come from the
// competition's own current standings feed, never hard-coded.

const BIG_FIVE_365: Record<string, number> = {
  "eng.1": 7,
  "esp.1": 11,
  "ita.1": 17,
  "ger.1": 25,
  "fra.1": 35,
};

// ESPN spellings the feed names differently (verified live 2026-12-13).
const BIG_FIVE_365_ALIASES: Record<string, string> = {
  "athletic club": "athletic bilbao",
  internazionale: "inter milan",
  "fc cologne": "1 fc koln",
  "hamburg sv": "hamburger sv",
  "stade rennais": "rennes",
  "paris saint germain": "psg",
};

// The next stage (2026-12-13), big clubs first: the same bulk pass for
// every other league the app covers — the Champions League in the
// snapshot and the whole «المزيد» catalogue. The Botola and Saudi
// Arabia already have their own squad portraits above, so they are not
// here. Competition ids are the ones the search index verified live
// the same day, each re-checked for this stage to answer its standings
// feed with that league's full current club list (36 Champions League /
// Europa / Conference, 18 Portugal / Netherlands / Belgium / Turkey /
// Ligue 2 / 2. Bundesliga / Mexico, 12 Scotland / Austria / Australia,
// 14 Greece, 24 Championship, 22 LaLiga 2, 20 Serie B / Brazil /
// Japan). Eye-checked before wiring, six men spread over each of
// Shakhtar, Dinamo Zagreb, Red Star, Benfica, Ajax, Club Brugge,
// Galatasaray, Celtic, Olympiacos, Salzburg, Wolves, Mallorca,
// Sampdoria, Hertha, Saint-Étienne, América, Flamengo, Vissel Kobe and
// Sydney FC: every portrait the feed has is a full face in that club's
// current shirt with its crest, new signings and youth included, and
// the men it has none for answer 404 and keep initials. A club is
// claimed only by an exact or verified-alias spelling, or a unique
// same-club match, so Sydney FC can never take the Wanderers' squad.
const OTHER_365: Record<string, number> = {
  "uefa.champions": 572,
  "uefa.europa": 573,
  "uefa.europa.conf": 7685,
  "por.1": 73,
  "ned.1": 57,
  "bel.1": 98,
  "tur.1": 78,
  "sco.1": 61,
  "gre.1": 84,
  "aut.1": 111,
  "eng.2": 1,
  "esp.2": 12,
  "ita.2": 18,
  "ger.2": 26,
  "fra.2": 36,
  "mex.1": 141,
  "bra.1": 113,
  "jpn.1": 147,
  "aus.1": 151,
};

// ESPN spellings in those leagues no token rule can reach, checked
// against the live club lists (2026-12-13); the rest of the feed's own
// spellings are the search index's verified SEARCH_CLUB_ALIASES.
const OTHER_365_ALIASES: Record<string, string> = {
  "hapoel be er": "hapoel beer sheva",
  "borac banja luka": "borac banjaluka",
  "amed sfk": "amed sk",
  "fc andorra": "andorra cf",
  "red bull bragantino": "rb bragantino",
  "western sydney wanderers fc": "western sydney wanderers",
};

async function load365SquadPhotos(
  ctx: Ctx,
  leagueId: string,
  teamName: string,
): Promise<OfficialLineupPhoto[]> {
  const competition = BIG_FIVE_365[leagueId] ?? OTHER_365[leagueId];
  if (!competition) return [];
  const clubs = await cachedLineupData<Array<{ id: number; name: string }>>(
    ctx,
    `bigfive_365_clubs_v1_${competition}`,
    async () => {
      const data = await safe(
        fetchJson(
          `https://webws.365scores.com/web/standings/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&competitions=${competition}`,
        ),
      );
      const rows =
        (
          data as {
            standings?: Array<{
              rows?: Array<{ competitor?: { id?: number; name?: string } }>;
            }>;
          } | null
        )?.standings?.[0]?.rows ?? [];
      const out = rows.flatMap((r) =>
        r.competitor?.id != null && r.competitor.name
          ? [{ id: r.competitor.id, name: r.competitor.name }]
          : [],
      );
      return out.length >= 10 ? out : null;
    },
  );
  if (!clubs) return [];
  // The big five keep the exact matching they were approved with; the
  // other leagues also read the feed's verified search spellings
  // ("STVV" for Sint-Truidense, "Hearts", "Chivas", "Wolves"…).
  const other = !BIG_FIVE_365[leagueId];
  const wanted =
    (other ? OTHER_365_ALIASES[normName(teamName)] : undefined) ??
    BIG_FIVE_365_ALIASES[normName(teamName)] ??
    normName(teamName);
  const exact = clubs.filter((c) => normName(c.name) === wanted);
  const aliased =
    exact.length > 0 || !other
      ? exact
      : clubs.filter(
          (c) =>
            (SEARCH_CLUB_ALIASES[normName(c.name)] ?? normName(c.name)) ===
            normName(teamName),
        );
  const near =
    aliased.length > 0
      ? aliased
      : clubs.filter((c) => sameClubName(teamName, c.name));
  const club = near.length === 1 ? near[0] : undefined;
  if (!club) return [];
  const photos = await cachedLineupData<OfficialLineupPhoto[]>(
    ctx,
    `bigfive_365_squad_v1_${club.id}`,
    async () => {
      const data = await safe(
        fetchJson(
          `https://webws.365scores.com/web/squads/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&competitors=${club.id}`,
        ),
      );
      const athletes =
        (
          data as {
            squads?: Array<{
              competitorId?: number;
              athletes?: Scores365Athlete[];
            }>;
          } | null
        )?.squads?.find((x) => x.competitorId === club.id)?.athletes ?? [];
      const out = athletes.flatMap((a) =>
        a.name &&
        a.id != null &&
        a.clubId === club.id &&
        a.position?.id != null &&
        a.position.id >= 1 &&
        a.position.id <= 4
          ? [
              {
                teams: [club.name],
                names: [a.name],
                jersey:
                  a.jerseyNum != null && a.jerseyNum > 0
                    ? String(a.jerseyNum)
                    : null,
                photo: `https://imagecache.365scores.com/image/upload/f_png,w_200,h_200,c_limit,q_auto:eco,dpr_2/v${a.imageVersion ?? 1}/Athletes/${a.id}`,
                kind: "scores365",
              } satisfies OfficialLineupPhoto,
            ]
          : [],
      );
      return out.length >= 10 ? out : null;
    },
  );
  return photos ?? [];
}

type PhotoTarget = {
  name: string;
  jersey: string | null;
  photo: string | null;
  cutout: boolean;
  photoKind: PhotoKindT;
};

async function applyPhotoPool(
  ctx: Ctx,
  players: PhotoTarget[],
  pool: OfficialLineupPhoto[],
): Promise<void> {
  if (pool.length === 0) return;
  const nameCounts = new Map<string, number>();
  for (const p of players) {
    const name = photoNorm(p.name);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const claims = players
    .filter((p) => !p.photo)
    .flatMap((p) => {
      const hit = officialLineupPhotoFor(p, pool);
      if (!hit) return [];
      // Two team-mates can carry one name (Shakhtar's two Pedrinhos,
      // 13 and 10, checked live 2026-12-13): a namesake takes the
      // portrait only when the shirt number agrees, never his
      // team-mate's face. A one-word name gets the same guard even
      // when his namesake is not in this list — the pool held only
      // Pedrinho 10, and a lineup with 13 alone took his face.
      if (
        ((nameCounts.get(photoNorm(p.name)) ?? 0) > 1 ||
          photoTokens(p.name).length === 1) &&
        p.jersey &&
        hit.jersey &&
        !sameJersey(p.jersey, hit.jersey)
      ) {
        return [];
      }
      return [{ player: p, hit }];
    });
  // One portrait, one man: when two different players claim the same
  // file, the shirt number decides and an undecided claim keeps
  // initials. The same man twice (a scorer who is also a playmaker)
  // is one identity and keeps it on both rows.
  const byPhoto = new Map<string, typeof claims>();
  for (const claim of claims) {
    const arr = byPhoto.get(claim.hit.photo) ?? [];
    arr.push(claim);
    byPhoto.set(claim.hit.photo, arr);
  }
  const accepted = [...byPhoto.values()].flatMap((group) => {
    const identities = new Set(
      group.map((c) => `${photoNorm(c.player.name)}|${c.player.jersey ?? ""}`),
    );
    if (identities.size <= 1) return group;
    const numbered = group.filter((c) =>
      sameJersey(c.player.jersey, c.hit.jersey),
    );
    const numberedIdentities = new Set(
      numbered.map(
        (c) => `${photoNorm(c.player.name)}|${c.player.jersey ?? ""}`,
      ),
    );
    return numberedIdentities.size === 1 ? numbered : [];
  });
  await Promise.all(
    accepted.map(async ({ player: p, hit }) => {
      // Only a portrait whose bytes actually download into the
      // artifact's own blobs; a 404 keeps the honest initials.
      if (await ownImage(ctx, hit.photo)) {
        p.photo = hit.photo;
        p.cutout = hit.kind != null;
        p.photoKind = hit.kind;
      }
    }),
  );
}

// Players of a big-five or other-league club who would still show
// initials, from one cached bulk squad request per club, the portraits
// downloaded in parallel before any is accepted.
async function fillMissingSquadPhotos(
  ctx: Ctx,
  leagueId: string,
  teamName: string,
  players: PhotoTarget[],
  officialLeaguePool = true,
): Promise<void> {
  if (
    (!BIG_FIVE_365[leagueId] && !OTHER_365[leagueId]) ||
    players.every((p) => p.photo)
  ) {
    return;
  }
  if (officialLeaguePool && leagueId === "fra.1") {
    await applyPhotoPool(ctx, players, await loadLigue1LineupPhotos(ctx, teamName));
  }
  if (officialLeaguePool && leagueId === "ita.1") {
    const serieA = (await loadSerieALineupPhotos(ctx)) ?? [];
    await applyPhotoPool(
      ctx,
      players,
      serieA.filter((p) =>
        p.teams.some(
          (t) => photoNorm(t) === photoNorm(teamName) || sameClubName(teamName, t),
        ),
      ),
    );
  }
  if (players.some((p) => !p.photo)) {
    await applyPhotoPool(ctx, players, await load365SquadPhotos(ctx, leagueId, teamName));
  }
}

// Attach real photos, the coach and the unavailable list to one side.
async function enrichLineupSide(
  ctx: Ctx,
  league: LeagueDef,
  side: LineupSide,
  plPlayers: PlPlayer[],
): Promise<void> {
  const tsdbInfo = league.tsdb
    ? null
    : await loadTsdbTeamInfo(side.team, side.teamId);
  const tsdbId = league.tsdb ? side.teamId : (tsdbInfo?.idTeam ?? null);
  const saudiPhotos =
    league.id === "ksa.1" &&
    (await applySaudiPhotos(ctx, side.team, [
      ...side.starters,
      ...side.subs,
    ]));
  if (!saudiPhotos) {
    await applyPlPhotos(ctx, [...side.starters, ...side.subs], plPlayers);
    await fillSquadPhotos(
      ctx,
      [...side.starters, ...side.subs],
      tsdbId,
      side.team,
    );
    // Lineup initials only: official Ligue 1 / Serie A portraits, then a
    // wider current-club cutout match. Botola is left exactly as it was.
    if (!league.tsdb) await fillMissingLineupPhotos(ctx, league, side, tsdbId);
    await fillMissingSquadPhotos(
      ctx,
      league.id,
      side.team,
      [...side.starters, ...side.subs],
      false,
    );
  }
  // A side whose own source published its coach and absentees (the
  // Botola's 365Scores lineup) keeps them; only a side without a coach
  // asks the Wikipedia loader.
  side.coach ??= await loadCoach(ctx, side.team, tsdbId);
  // Premier League portraits also serve English Champions League
  // lineups, but its unavailable list stays a Premier League feature.
  if (league.id === "eng.1") side.unavailable = unavailableFromPl(plPlayers);
  // Shirt numbers for the unavailable list when the lineup knows them.
  const jerseys = new Map(
    [...side.starters, ...side.subs].map((p) => [normName(p.name), p.jersey]),
  );
  for (const u of side.unavailable) {
    u.jersey = jerseys.get(normName(u.name)) ?? u.jersey;
  }
}

interface EspnRosterAthlete {
  id?: string;
  displayName?: string;
  jersey?: string;
  age?: number;
  position?: { abbreviation?: string };
}

interface EspnSchedule {
  team?: {
    displayName?: string;
    logo?: string;
    recordSummary?: string;
    standingSummary?: string;
  };
  events?: EspnEvent[];
}

// ---------------------------------------------------------------------------
// Botola squads (365Scores public web feed, no key)
//
// TheSportsDB's free tier stops at ten players per Moroccan club and
// usually has no photo for them, so Raja showed a handful of names.
// The official routes were checked first on 2026-12-13: the LNFP site
// (lnfp.ma) publishes no squads, frmf.ma answers 403, and the big clubs
// have no usable squad page (Raja/Wydad unreachable, AS FAR a shell).
// 365Scores' own web feed carries the current Botola Pro squads —
// competition 557, all 16 clubs, verified live 2026-12-13: 576 players
// with shirt number, line, age and nationality, and 559 of them with a
// real current-kit portrait on its image cache (checked by eye across
// clubs; the rest answer 404 and keep initials, never a silhouette or
// another player's face). Staff rows (coach/assistant) are excluded, a
// shirt number the source does not know (-1) stays empty, and each
// club's stripped squad is one primary-keyed snapshot row (6 h, stale
// copy served when the feed fails) so transfers land the same day.
// Club ids are the feed's competitor ids, mapped from the TheSportsDB
// team id the rest of the Botola data uses, with the club name as a
// fallback when a page is opened by name only.

const BOTOLA_365_BY_TSDB: Record<string, number> = {
  "153100": 30489, // Amal Tiznit
  "136417": 8677, // CODM de Meknès
  "137426": 8203, // Difaâ Hassani El Jadidi
  "136403": 5455, // FAR Rabat
  "136410": 8206, // FUS Rabat
  "136409": 8323, // Hassania Agadir
  "136414": 14596, // IR Tanger
  "136407": 8209, // Kawkab Marrakech
  "136405": 8321, // Maghreb Fez
  "136408": 8322, // Moghreb Tétouan
  "137428": 49266, // RCA Zemamra
  "137425": 9974, // RS Berkane
  "136404": 8204, // Raja Casablanca
  "140801": 14597, // Union Touarga Sport
  "138846": 21192, // Widad Temara
  "136402": 8326, // Wydad Casablanca
};

const BOTOLA_365_BY_NAME: Record<string, number> = {
  "amal tiznit": 30489,
  "codm de meknes": 8677,
  "codm meknes": 8677,
  "difaa hassani el jadidi": 8203,
  "el jadida": 8203,
  "far rabat": 5455,
  "as far rabat": 5455,
  "fus rabat": 8206,
  "hassania agadir": 8323,
  "ir tanger": 14596,
  "ittihad tanger": 14596,
  "kawkab marrakech": 8209,
  "maghreb fez": 8321,
  "maghreb fes": 8321,
  "moghreb tetouan": 8322,
  "maghreb tetouan": 8322,
  "rca zemamra": 49266,
  "cr khemis zemamra": 49266,
  "rs berkane": 9974,
  "rsb berkane": 9974,
  "raja casablanca": 8204,
  "union touarga sport": 14597,
  "us touarga": 14597,
  "widad temara": 21192,
  "wydad temara": 21192,
  "wydad casablanca": 8326,
  "wydad ac": 8326,
};

function botola365Id(tsdbId: string | null, teamName: string): number | null {
  return (
    (tsdbId ? BOTOLA_365_BY_TSDB[tsdbId] : undefined) ??
    BOTOLA_365_BY_NAME[normName(teamName)] ??
    null
  );
}

interface Scores365Athlete {
  id?: number;
  name?: string;
  clubId?: number;
  jerseyNum?: number;
  age?: number;
  nationalityId?: number;
  imageVersion?: number;
  position?: { id?: number; name?: string };
}

async function loadBotolaSquad(
  ctx: Ctx,
  tsdbId: string | null,
  teamName: string,
): Promise<SquadPlayer[]> {
  const clubId = botola365Id(tsdbId, teamName);
  if (!clubId) return [];
  const key = `botola_squad_v1_${clubId}`;
  const row = await readSnapshotRow(ctx, key);
  let stale: SquadPlayer[] = [];
  if (row) {
    try {
      stale = z.array(squadPlayer).parse(JSON.parse(row.payload));
      if (Date.now() - row.fetchedAt.getTime() < 6 * 3600 * 1000) {
        return stale;
      }
    } catch {
      stale = [];
    }
  }
  const data = await safe(
    fetchJson(
      `https://webws.365scores.com/web/squads/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&competitors=${clubId}`,
    ),
  );
  const feed = data as {
    squads?: Array<{ competitorId?: number; athletes?: Scores365Athlete[] }>;
    countries?: Array<{ id?: number; name?: string; isNotReal?: boolean }>;
  } | null;
  const athletes =
    feed?.squads?.find((x) => x.competitorId === clubId)?.athletes ?? [];
  const countries = new Map(
    (feed?.countries ?? [])
      .filter((c) => c.id != null && c.name && !c.isNotReal)
      .map((c) => [c.id, c.name] as const),
  );
  const squad: SquadPlayer[] = athletes
    .filter(
      (a) =>
        a.name &&
        a.clubId === clubId &&
        a.position?.id != null &&
        a.position.id >= 1 &&
        a.position.id <= 4,
    )
    .map((a) => ({
      name: a.name ?? "",
      jersey:
        a.jerseyNum != null && a.jerseyNum > 0 ? String(a.jerseyNum) : null,
      position: a.position?.name ?? null,
      age: a.age != null && a.age > 0 ? a.age : null,
      nationality:
        a.nationalityId != null
          ? (countries.get(a.nationalityId) ?? null)
          : null,
      // A player the feed has no portrait for answers 404 here, and
      // the owned-image pass drops him to initials.
      photo:
        a.id != null
          ? `https://imagecache.365scores.com/image/upload/f_png,w_200,h_200,c_limit,q_auto:eco,dpr_2/v${a.imageVersion ?? 1}/Athletes/${a.id}`
          : null,
      cutout: true,
      photoKind: "botola" as const,
      espnId: null,
    }));
  if (squad.length === 0) return stale;
  await writeSnapshot(ctx, key, squad);
  return squad;
}

// One Botola player's current squad entry, so his page keeps the real
// current-kit photo and club facts the squad list showed.
async function botolaSquadPlayer(
  ctx: Ctx,
  playerName: string,
  teamName: string,
): Promise<SquadPlayer | null> {
  if (!playerName || !botola365Id(null, teamName)) return null;
  const squad = await loadBotolaSquad(ctx, null, teamName);
  return (
    squad.find((p) => normName(p.name) === normName(playerName)) ?? null
  );
}

async function applyBotolaPlayer(
  ctx: Ctx,
  page: PlayerPage,
  entry: SquadPlayer | null,
  teamName: string,
): Promise<void> {
  if (!entry) return;
  page.found = true;
  page.name = entry.name;
  page.team = teamName || page.team;
  page.position = entry.position ?? page.position;
  page.nationality = entry.nationality ?? page.nationality;
  page.age = entry.age ?? page.age;
  page.jersey = entry.jersey ?? page.jersey;
  const owned = entry.photo ? await ownImage(ctx, entry.photo) : null;
  if (owned) {
    page.photo = owned;
    page.photoKind = "botola";
  }
}

// ---------------------------------------------------------------------------
// Current match state on read (365Scores for the Botola, ESPN otherwise)
//
// The stored snapshot is the heavy copy — tables, scorers, news — so it
// can be minutes old while a match ends inside it. Verified live
// 2026-12-13: Wydad–Maghreb Fès had finished 0–0 (TheSportsDB strStatus
// "FT", 365Scores statusGroup 4 "Just Ended") while the snapshot still
// said in play, so the home card, the match list, the league page and
// every live counter kept it «مباشر» with «الدقيقة» and no number, the
// old clock-only overlay having nothing live left to attach. The same
// trap waited for every ESPN league at full time.
//
// So the matches that can have moved — in play in the stored copy, or
// scheduled with kick-off just passed — are re-read from the real source
// on every app-data read: the Botola from the same 365Scores web feed
// its squads, lineups and live minute come from (statusGroup 3 in play
// with the source's own display minute, 4 "Ended"/"Just Ended"), the
// other leagues from ESPN's scoreboard for that league and day (the
// source's own state, displayClock and score). Only a state the source
// really publishes is taken: a match the feed does not carry, or a feed
// that does not answer in five seconds, keeps the stored copy untouched,
// and no end, minute or score is ever derived from the kick-off time.
// Applied on read, never stored in the snapshot; the client re-reads the
// app data every minute, so home, list, match page, league page and the
// counters — all read off this one copy — move together.

function matchNeedsCurrentState(match: Match, nowMs: number): boolean {
  if (match.state === "in") return true;
  if (match.state !== "pre") return false;
  const kickoffMs = new Date(match.kickoffUtc).getTime();
  // Kick-off just passed (or minutes away, when the source may already
  // have it in play); a fixture still marked scheduled long after its
  // date is one the source never resolved, not a live match.
  return (
    Number.isFinite(kickoffMs) &&
    kickoffMs <= nowMs + 30 * 60_000 &&
    kickoffMs >= nowMs - 8 * 3600_000
  );
}

function setCurrentScore(
  match: Match,
  homeScore: number | null,
  awayScore: number | null,
): void {
  if (homeScore != null) match.home.score = homeScore;
  if (awayScore != null) match.away.score = awayScore;
  const h = match.home.score;
  const a = match.away.score;
  match.home.winner = match.state === "post" && h != null && a != null && h > a;
  match.away.winner = match.state === "post" && h != null && a != null && a > h;
}

// Direct fetch, not the shared JSON gate: this rides on the app-data
// read, so it must never queue behind a full snapshot refresh, and a
// hanging feed gives up in five seconds and leaves the stored copy.
async function fetchCurrentJson(url: string): Promise<unknown> {
  return safe(
    (async () => {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Muse football app)",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as unknown;
    })(),
  );
}

interface BotolaCurrentGame {
  homeId: number;
  awayId: number;
  startMs: number;
  state: "in" | "post";
  clock: string | null;
  halftime: boolean;
  homeScore: number | null;
  awayScore: number | null;
}

const botolaCurrentGamesSchema = z.array(
  z.object({
    homeId: z.number(),
    awayId: z.number(),
    startMs: z.number(),
    state: z.enum(["in", "post"]),
    clock: z.string().nullable(),
    halftime: z.boolean(),
    homeScore: z.number().nullable(),
    awayScore: z.number().nullable(),
  }),
);

async function botolaCurrentGames(
  ctx: Ctx,
): Promise<BotolaCurrentGame[] | null> {
  const key = "botola_current_games_v3";
  const row = await readSnapshotRow(ctx, key);
  if (row && Date.now() - row.fetchedAt.getTime() < 25_000) {
    try {
      return botolaCurrentGamesSchema.parse(JSON.parse(row.payload));
    } catch {
      // fall through to a fresh read
    }
  }
  const stamp = (d: Date) =>
    `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
  const now = Date.now();
  const data = await fetchCurrentJson(
    `https://webws.365scores.com/web/games/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&competitions=557&startDate=${stamp(new Date(now - 3 * 86400_000))}&endDate=${stamp(new Date(now + 86400_000))}`,
  );
  const feed = data as {
    games?: Array<{
      startTime?: string;
      statusGroup?: number;
      statusText?: string;
      gameTimeDisplay?: string;
      homeCompetitor?: { id?: number; score?: number };
      awayCompetitor?: { id?: number; score?: number };
    }>;
  } | null;
  if (!feed?.games) return null;
  const scoreOf = (v: number | undefined): number | null =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const games: BotolaCurrentGame[] = [];
  for (const g of feed.games) {
    // statusGroup 3 is in play (1st/2nd half, halftime); 4 with the
    // source's own "Ended"/"Just Ended" is finished — anything else
    // (scheduled, postponed) never moves a stored match.
    const state: BotolaCurrentGame["state"] | null =
      g.statusGroup === 3
        ? "in"
        : g.statusGroup === 4 && /ended/i.test(g.statusText ?? "")
          ? "post"
          : null;
    const clock = (g.gameTimeDisplay ?? "").trim();
    // The feed's own halftime status, never the minute or the kick-off
    // time: at the break the match stays in play and «استراحة» stands
    // in place of the minute until the second half is published.
    const halftime =
      state === "in" && (g.statusText ?? "").trim().toLowerCase() === "halftime";
    const startMs = g.startTime ? new Date(g.startTime).getTime() : NaN;
    if (
      !state ||
      g.homeCompetitor?.id == null ||
      g.awayCompetitor?.id == null ||
      !Number.isFinite(startMs)
    ) {
      continue;
    }
    games.push({
      homeId: g.homeCompetitor.id,
      awayId: g.awayCompetitor.id,
      startMs,
      state,
      // The display minute verbatim, and only when it really is one;
      // at halftime there is no minute to show.
      clock:
        state === "in" && !halftime && /^\d{1,3}('?\+\d{1,2})?'$/.test(clock)
          ? clock
          : null,
      halftime,
      homeScore: scoreOf(g.homeCompetitor.score),
      awayScore: scoreOf(g.awayCompetitor.score),
    });
  }
  await writeSnapshot(ctx, key, games);
  return games;
}

async function applyBotolaCurrentState(
  ctx: Ctx,
  matches: Match[],
  nowMs: number,
): Promise<void> {
  const targets = matches.filter(
    (m) => m.leagueId === "botola" && matchNeedsCurrentState(m, nowMs),
  );
  if (targets.length === 0) return;
  const games = await botolaCurrentGames(ctx);
  if (!games || games.length === 0) return;
  for (const match of targets) {
    const homeId = botola365Id(match.home.teamId, match.home.name);
    const awayId = botola365Id(match.away.teamId, match.away.name);
    if (!homeId || !awayId) continue;
    const kickoffMs = new Date(match.kickoffUtc).getTime();
    // Same two clubs, same fixture: the pair can meet again in another
    // round, so the kick-off must agree too (the sources occasionally
    // differ by an hour on a rescheduled game, never by half a day).
    const game = games
      .filter(
        (g) =>
          g.homeId === homeId &&
          g.awayId === awayId &&
          Math.abs(g.startMs - kickoffMs) <= 12 * 3600_000,
      )
      .sort(
        (a, b) =>
          Math.abs(a.startMs - kickoffMs) - Math.abs(b.startMs - kickoffMs),
      )[0];
    if (!game) continue;
    match.state = game.state;
    match.clock = game.state === "in" ? game.clock : null;
    match.statusLabel =
      game.state === "post"
        ? "FT"
        : game.halftime
          ? "استراحة"
          : (game.clock ?? "مباشر");
    setCurrentScore(match, game.homeScore, game.awayScore);
  }
}

async function applyEspnCurrentState(
  matches: Match[],
  nowMs: number,
): Promise<void> {
  // One scoreboard per league and day that really has a match able to
  // have moved — usually a handful, all asked at once.
  const boards = new Map<
    string,
    { league: LeagueDef; stamp: string; targets: Match[] }
  >();
  for (const match of matches) {
    if (match.leagueId === "botola" || !matchNeedsCurrentState(match, nowMs)) {
      continue;
    }
    const league = [...LEAGUES, ...EXTRA_LEAGUES].find(
      (lg) => lg.id === match.leagueId && lg.espn,
    );
    const stamp = match.kickoffUtc.slice(0, 10).replace(/-/g, "");
    if (!league || !/^\d{8}$/.test(stamp)) continue;
    const key = `${league.id}_${stamp}`;
    const board = boards.get(key) ?? { league, stamp, targets: [] };
    board.targets.push(match);
    boards.set(key, board);
  }
  await Promise.all(
    [...boards.values()].map(async ({ league, stamp, targets }) => {
      const data = await fetchCurrentJson(
        `${ESPN_BASE}/site/v2/sports/soccer/${league.espn}/scoreboard?dates=${stamp}`,
      );
      const events =
        (data as { events?: EspnEvent[] } | null)?.events ?? [];
      const current = events.flatMap((e) => {
        const m = parseEspnMatch(league.id, e);
        return m ? [m] : [];
      });
      for (const target of targets) {
        const kickoffMs = new Date(target.kickoffUtc).getTime();
        const found =
          current.find(
            (m) => target.sourceId.length > 0 && m.sourceId === target.sourceId,
          ) ??
          // A fixture a team page took from TheSportsDB carries that
          // source's id, so the same two clubs at the same kick-off
          // are the match — never a namesake pair from another round.
          current.find(
            (m) =>
              sameClubName(target.home.name, m.home.name) &&
              sameClubName(target.away.name, m.away.name) &&
              Math.abs(new Date(m.kickoffUtc).getTime() - kickoffMs) <=
                12 * 3600_000,
          );
        // Only a match the source has in play or finished moves the
        // stored copy; a scheduled answer changes nothing.
        if (!found || found.state === "pre") continue;
        target.state = found.state;
        target.clock = found.state === "in" ? found.clock : null;
        target.statusLabel = found.statusLabel;
        setCurrentScore(target, found.home.score, found.away.score);
        if (found.state === "post") {
          // ESPN's own winner, so a shoot-out winner stays the winner.
          target.home.winner = found.home.winner;
          target.away.winner = found.away.winner;
        }
      }
    }),
  );
}

async function applyCurrentMatchState(
  ctx: Ctx,
  matches: Match[],
): Promise<void> {
  const nowMs = Date.now();
  if (!matches.some((m) => matchNeedsCurrentState(m, nowMs))) return;
  await Promise.all([
    applyBotolaCurrentState(ctx, matches, nowMs),
    applyEspnCurrentState(matches, nowMs),
  ]);
}

// A team page is cached for an hour, so its «المباراة القادمة» can be
// the match that just ended. The same current-state read runs over its
// matches and the lists are split again, so a finished match lands in
// the results instead of staying live under the wrong heading.
async function withCurrentTeamMatches(
  ctx: Ctx,
  page: TeamPage,
): Promise<TeamPage> {
  const matches = [...page.lastMatches, ...page.nextMatches];
  await applyCurrentMatchState(ctx, matches);
  // The same fixture can arrive twice under two ids (ESPN's schedule
  // plus TheSportsDB's next-events once it has just finished), which
  // showed Real Madrid 5-0 Osasuna twice in the results. One copy per
  // fixture and day, preferring the ESPN copy.
  const byFixture = new Map<string, Match>();
  for (const m of matches) {
    const key = `${m.leagueId}|${normName(m.home.name)}|${normName(m.away.name)}|${m.kickoffUtc.slice(0, 10)}`;
    const kept = byFixture.get(key);
    if (!kept || (kept.id.startsWith("tsdb-") && !m.id.startsWith("tsdb-"))) {
      byFixture.set(key, m);
    }
  }
  const all = [...byFixture.values()].sort((a, b) =>
    a.kickoffUtc.localeCompare(b.kickoffUtc),
  );
  return {
    ...page,
    lastMatches: all
      .filter((m) => m.state === "post")
      .slice(-8)
      .reverse(),
    nextMatches: all.filter((m) => m.state !== "post").slice(0, 8),
  };
}

// ---------------------------------------------------------------------------
// Botola match lineups, events and statistics (365Scores, no key)
//
// TheSportsDB's free tier leaves a Botola event's lineup and goal fields
// empty, so Wydad's match page said «التشكيلة غير متوفرة» with nothing
// under «التفاصيل» either. The same 365Scores web feed the squads and
// the live minute come from publishes the whole match: the games
// endpoint finds the fixture, /web/game/ carries each side's lineup
// (Confirmed or NotConfirmed, formation, the eleven with the source's
// own pitch places, bench, missing and doubtful players and the coach,
// every man with his current club portrait) and the events (goals with
// the assist, penalties, own goals, cards, substitutions, missed
// penalties), and /web/game/stats/ the team statistics. Verified live
// 2026-12-13: Wydad–Maghreb Fès Confirmed 4-2-3-1 against 4-3-3,
// eleven plus nine substitutes each, the 45+4' red card and every
// substitution, 66% possession and 12 shots to 4; Ittihad Tanger–RS
// Berkane the same in full, all 94 portraits across the two matches
// answering 200. A NotConfirmed eleven is the source's probable team
// and is labelled predicted, a match with no lineup published yet
// shows none, and nothing is invented. Its per-player numbers are only
// minutes, goals and assists (goalkeeper saves read 0 across the
// sampled round), far too thin for the calculated rating the ESPN
// leagues earn, so a Botola lineup carries no rating.

interface Scores365GameMember {
  id?: number;
  athleteId?: number;
  name?: string;
  shortName?: string;
  jerseyNumber?: number;
  imageVersion?: number;
}

interface Scores365LineupMember {
  id?: number;
  // 1 starting, 2 substitute, 3 missing, 4 management, 5 doubtful.
  status?: number;
  position?: { id?: number; name?: string };
  formation?: { id?: number; name?: string };
  yardFormation?: {
    fieldPosition?: number;
    fieldLine?: number;
    fieldSide?: number;
  };
  stats?: Array<{ type?: number; value?: string }>;
  injury?: { reason?: string };
  suspension?: { name?: string };
  isDoubtful?: boolean;
}

interface Scores365GameSide {
  id?: number;
  lineups?: {
    status?: string;
    formation?: string;
    members?: Scores365LineupMember[];
  };
}

interface Scores365Game {
  id?: number;
  competitionId?: number;
  statusGroup?: number;
  statusId?: number;
  hasStats?: boolean;
  venue?: { name?: string };
  members?: Scores365GameMember[];
  events?: Array<{
    competitorId?: number;
    order?: number;
    gameTime?: number;
    addedTime?: number;
    gameTimeDisplay?: string;
    playerId?: number;
    extraPlayers?: number[];
    // 1 goal (subType 1 field, 2 own, 3 penalty), 2 yellow, 3 red
    // (subType 21 second yellow), 6 missed penalty, 1000 substitution.
    eventType?: { id?: number; subTypeId?: number };
  }>;
  homeCompetitor?: Scores365GameSide;
  awayCompetitor?: Scores365GameSide;
}

// The pitch derives rows from these abbreviations when a side has no
// published pitch places, exactly as it does for an ESPN roster.
const BOTOLA_365_POSITIONS: Record<string, string> = {
  Goalkeeper: "G",
  "Right Back": "RB",
  "Left Back": "LB",
  "Centre Back": "CD",
  "Right Midfield": "RM",
  "Left Midfield": "LM",
  "Central Midfield": "CM",
  "Defensive Midfield": "CM",
  "Attacking Midfield": "AM",
  "Right Forward": "RF",
  "Left Forward": "LF",
  "Centre Forward": "CF",
  "Secondary striker": "CF",
};

function botola365Position(m: Scores365LineupMember): string | null {
  const named = m.formation?.name
    ? BOTOLA_365_POSITIONS[m.formation.name]
    : undefined;
  if (named) return named;
  return m.position?.id === 1
    ? "G"
    : m.position?.id === 2
      ? "CD"
      : m.position?.id === 3
        ? "CM"
        : m.position?.id === 4
          ? "F"
          : null;
}

// Team statistics the feed publishes for a Botola match, in display
// order: [365Scores statistic id, Arabic label, percent].
const BOTOLA_365_STATS: Array<{
  id: number;
  label: string;
  percent?: boolean;
}> = [
  { id: 10, label: "الاستحواذ", percent: true },
  { id: 3, label: "التسديدات" },
  { id: 4, label: "تسديدات على المرمى" },
  { id: 5, label: "تسديدات خارج المرمى" },
  { id: 6, label: "تسديدات مُعترضة" },
  { id: 8, label: "الركنيات" },
  { id: 9, label: "التسلل" },
  { id: 11, label: "الهجمات" },
  { id: 13, label: "الركلات الحرة" },
  { id: 15, label: "رميات التماس" },
  { id: 14, label: "ركلات المرمى" },
  { id: 1, label: "بطاقات صفراء" },
  { id: 2, label: "بطاقات حمراء" },
];

async function loadBotola365Detail(match: Match): Promise<{
  venue: string | null;
  events: DetailEvent[];
  lineups: LineupSide[];
  stats: MatchDetail["stats"];
  complete: boolean;
} | null> {
  const homeId = botola365Id(match.home.teamId, match.home.name);
  const awayId = botola365Id(match.away.teamId, match.away.name);
  const kickoffMs = new Date(match.kickoffUtc).getTime();
  if (!homeId || !awayId || !Number.isFinite(kickoffMs)) return null;
  const feed = "https://webws.365scores.com/web";
  const q =
    "appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1";
  const stamp = (d: Date) =>
    `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
  // The two clubs meet home and away once each a season, so the exact
  // pair inside a few days of TheSportsDB's kick-off is this fixture
  // even when the sources disagree on a rescheduled hour or day.
  const list = (await safe(
    fetchJson(
      `${feed}/games/?${q}&competitions=557&startDate=${stamp(new Date(kickoffMs - 3 * 86400_000))}&endDate=${stamp(new Date(kickoffMs + 3 * 86400_000))}`,
    ),
  )) as {
    games?: Array<{
      id?: number;
      competitionId?: number;
      startTime?: string;
      homeCompetitor?: { id?: number };
      awayCompetitor?: { id?: number };
    }>;
  } | null;
  const candidate = (list?.games ?? [])
    .flatMap((g) => {
      const startMs = g.startTime ? new Date(g.startTime).getTime() : NaN;
      return g.id != null &&
        (g.competitionId == null || g.competitionId === 557) &&
        g.homeCompetitor?.id === homeId &&
        g.awayCompetitor?.id === awayId &&
        Number.isFinite(startMs) &&
        Math.abs(startMs - kickoffMs) <= 4 * 86400_000
        ? [{ id: g.id, startMs }]
        : [];
    })
    .sort(
      (a, b) =>
        Math.abs(a.startMs - kickoffMs) - Math.abs(b.startMs - kickoffMs),
    )[0];
  if (!candidate) return null;
  const data = (await safe(
    fetchJson(`${feed}/game/?${q}&gameId=${candidate.id}`),
  )) as { game?: Scores365Game } | null;
  const game = data?.game;
  if (
    !game ||
    game.id !== candidate.id ||
    game.homeCompetitor?.id !== homeId ||
    game.awayCompetitor?.id !== awayId
  ) {
    return null;
  }
  // In play, or ended (statusId 3); a postponed game also sits in
  // statusGroup 4 and has neither events nor statistics to show.
  const started = game.statusGroup === 3 || game.statusId === 3;
  const members = new Map<number, Scores365GameMember>();
  for (const m of game.members ?? []) {
    if (m.id != null) members.set(m.id, m);
  }
  const photoOf = (a: Scores365GameMember): string | null =>
    a.athleteId != null
      ? `https://imagecache.365scores.com/image/upload/f_png,w_200,h_200,c_limit,q_auto:eco,dpr_2/v${a.imageVersion ?? 1}/Athletes/${a.athleteId}`
      : null;
  // The feed's short name is a real surname, except the odd lower-case
  // stub ("nym" for Youssef Mehri); those fall back to the full name.
  const shortOf = (a: Scores365GameMember): string | null => {
    const s = a.shortName?.trim();
    return s && /[A-ZÀ-Þ]/.test(s) ? s : null;
  };
  const playerByMember = new Map<number, LineupPlayerT>();
  const lineups: LineupSide[] = [];
  const wanted = [
    { homeAway: "home" as const, team: match.home, source: game.homeCompetitor },
    { homeAway: "away" as const, team: match.away, source: game.awayCompetitor },
  ];
  for (const w of wanted) {
    const published = w.source?.lineups;
    if (!published?.members?.length) continue;
    const kind =
      published.status === "Confirmed"
        ? ("official" as const)
        : published.status === "NotConfirmed"
          ? ("predicted" as const)
          : null;
    if (!kind) continue;
    const toPlayer = (m: Scores365LineupMember): LineupPlayerT | null => {
      const a = m.id != null ? members.get(m.id) : undefined;
      if (!a?.name) return null;
      const stat = (type: number): number => {
        const raw = m.stats?.find((s) => s.type === type)?.value;
        const n = raw ? parseInt(raw, 10) : NaN;
        return Number.isFinite(n) ? n : 0;
      };
      const yard = m.yardFormation;
      const player: LineupPlayerT = {
        name: a.name,
        shortName: shortOf(a),
        jersey:
          a.jerseyNumber != null && a.jerseyNumber > 0
            ? String(a.jerseyNumber)
            : null,
        position: botola365Position(m),
        // His current club portrait, owned in ctx.blobs by the detail
        // pass; a man the feed has none for answers 404 and keeps
        // initials, never a silhouette or another player's face.
        photo: photoOf(a),
        cutout: true,
        photoKind: "botola",
        espnId: null,
        formationPlace:
          yard?.fieldPosition != null && yard.fieldPosition > 0
            ? yard.fieldPosition
            : null,
        pitchLine:
          yard?.fieldLine != null && yard.fieldSide != null
            ? yard.fieldLine
            : null,
        pitchSide:
          yard?.fieldLine != null && yard.fieldSide != null
            ? yard.fieldSide
            : null,
        goals: started && kind === "official" ? stat(27) : 0,
        assists: started && kind === "official" ? stat(26) : 0,
        yellow: false,
        red: false,
        subbedIn: false,
        subbedOut: false,
        played: started && (m.status === 1 || stat(30) > 0),
        shots: 0,
        shotsOnTarget: 0,
        saves: 0,
        fouls: 0,
        foulsSuffered: 0,
        ownGoals: 0,
        offsides: 0,
        goalsConceded: 0,
        rating: null,
      };
      if (m.id != null) playerByMember.set(m.id, player);
      return player;
    };
    const starters = published.members
      .filter((m) => m.status === 1)
      .slice()
      .sort(
        (a, b) =>
          (a.yardFormation?.fieldPosition ?? 99) -
          (b.yardFormation?.fieldPosition ?? 99),
      )
      .map(toPlayer)
      .filter((p): p is LineupPlayerT => p != null);
    if (starters.length === 0) continue;
    const staff = published.members.filter((m) => m.status === 4);
    const coachMember =
      staff.find(
        (m) =>
          m.formation?.name === "Coach" || m.formation?.name === "Manager",
      ) ?? staff[0];
    const coachAthlete =
      coachMember?.id != null ? members.get(coachMember.id) : undefined;
    lineups.push({
      // The app's own club name and TheSportsDB id, so the crest, the
      // favourite star and the player pages keep matching; only the
      // lineup itself is 365Scores'.
      team: w.team.name,
      teamId: w.team.teamId,
      homeAway: w.homeAway,
      formation: published.formation?.trim() || null,
      kind,
      basedOn: null,
      starters,
      subs: published.members
        .filter((m) => m.status === 2)
        .map(toPlayer)
        .filter((p): p is LineupPlayerT => p != null),
      coach: coachAthlete?.name
        ? { name: coachAthlete.name, photo: photoOf(coachAthlete) }
        : null,
      unavailable: published.members
        .filter((m) => m.status === 3 || m.status === 5)
        .flatMap((m) => {
          const a = m.id != null ? members.get(m.id) : undefined;
          if (!a?.name) return [];
          const reason = m.injury?.reason?.trim();
          return [
            {
              name: a.name,
              shortName: shortOf(a),
              jersey:
                a.jerseyNumber != null && a.jerseyNumber > 0
                  ? String(a.jerseyNumber)
                  : null,
              photo: photoOf(a),
              photoKind: "botola" as const,
              status:
                m.status === 5 || m.isDoubtful
                  ? ("doubtful" as const)
                  : m.suspension
                    ? ("suspended" as const)
                    : ("injured" as const),
              note: m.suspension
                ? m.suspension.name === "Red Card"
                  ? "بطاقة حمراء"
                  : m.suspension.name === "Yellow Cards"
                    ? "تراكم البطاقات الصفراء"
                    : null
                : reason && reason !== "-"
                  ? injuryNoteAr(reason)
                  : null,
            },
          ];
        }),
    });
  }

  const events: DetailEvent[] = [];
  const eventCounts = new Map<number, { goals: number; assists: number }>();
  const count = (id: number | undefined, field: "goals" | "assists") => {
    if (id == null) return;
    const c = eventCounts.get(id) ?? { goals: 0, assists: 0 };
    c[field]++;
    eventCounts.set(id, c);
  };
  if (started) {
    const ordered = [...(game.events ?? [])].sort(
      (a, b) =>
        (a.order ?? 0) - (b.order ?? 0) ||
        (a.gameTime ?? 0) - (b.gameTime ?? 0),
    );
    for (const e of ordered) {
      const team =
        e.competitorId === homeId
          ? match.home.name
          : e.competitorId === awayId
            ? match.away.name
            : null;
      const athlete =
        e.playerId != null ? members.get(e.playerId) : undefined;
      if (!team || !athlete?.name) continue;
      const player =
        e.playerId != null ? playerByMember.get(e.playerId) : undefined;
      const extraId = e.extraPlayers?.[0];
      const extra = extraId != null ? members.get(extraId) : undefined;
      const base = e.gameTime != null ? Math.round(e.gameTime) : null;
      const minute =
        base != null
          ? e.addedTime && e.addedTime > 0
            ? `${base}+${Math.round(e.addedTime)}'`
            : `${base}'`
          : (e.gameTimeDisplay ?? "");
      const type = e.eventType?.id;
      const subType = e.eventType?.subTypeId;
      if (type === 1) {
        // An own goal is filed under the club it counts for, with the
        // man who scored it from the other side.
        if (subType === 2) {
          if (player) player.ownGoals++;
          events.push({
            minute,
            kind: "goal",
            team,
            text: `${athlete.name} — هدف عكسي`,
          });
        } else {
          count(e.playerId, "goals");
          if (subType !== 3 && extra?.name) count(extraId, "assists");
          events.push({
            minute,
            kind: "goal",
            team,
            text:
              subType === 3
                ? `${athlete.name} — هدف من ضربة جزاء`
                : extra?.name
                  ? `${athlete.name} — هدف · تمريرة حاسمة: ${extra.name}`
                  : `${athlete.name} — هدف`,
          });
        }
      } else if (type === 2) {
        if (player) player.yellow = true;
        events.push({
          minute,
          kind: "yellow",
          team,
          text: `${athlete.name} — بطاقة صفراء`,
        });
      } else if (type === 3) {
        if (player) player.red = true;
        events.push({
          minute,
          kind: "red",
          team,
          text:
            subType === 21
              ? `${athlete.name} — بطاقة حمراء (صفراء ثانية)`
              : `${athlete.name} — بطاقة حمراء`,
        });
      } else if (type === 6) {
        events.push({
          minute,
          kind: "other",
          team,
          text: `${athlete.name} — ضربة جزاء ضائعة`,
        });
      } else if (type === 1000) {
        if (player) {
          player.subbedIn = true;
          player.played = true;
        }
        const out = extraId != null ? playerByMember.get(extraId) : undefined;
        if (out) out.subbedOut = true;
        events.push({
          minute,
          kind: "sub",
          team,
          text: extra?.name
            ? `دخل ${athlete.name} بدل ${extra.name}`
            : `دخل ${athlete.name}`,
        });
      }
    }
    // The events and the per-player numbers are the same feed; keep
    // whichever of the two really carries a goal or an assist, so a
    // live match (no player numbers yet) still badges its scorers.
    for (const [id, c] of eventCounts) {
      const p = playerByMember.get(id);
      if (!p) continue;
      p.goals = Math.max(p.goals, c.goals);
      p.assists = Math.max(p.assists, c.assists);
    }
  }

  let stats: MatchDetail["stats"] = [];
  let complete = true;
  if (started) {
    const data = (await safe(
      fetchJson(`${feed}/game/stats/?${q}&games=${candidate.id}`),
    )) as {
      statistics?: Array<{
        id?: number;
        competitorId?: number;
        value?: string;
      }>;
    } | null;
    const rows = data?.statistics ?? [];
    stats = BOTOLA_365_STATS.flatMap((def) => {
      const value = (clubId: number): number | null => {
        const raw = rows.find(
          (r) => r.id === def.id && r.competitorId === clubId,
        )?.value;
        const n = raw != null ? Number(raw.replace("%", "")) : NaN;
        return Number.isFinite(n) ? n : null;
      };
      const home = value(homeId);
      const away = value(awayId);
      return home != null && away != null
        ? [{ label: def.label, home, away, percent: def.percent === true }]
        : [];
    });
    // A match the feed says has statistics, whose statistics call
    // failed, is not cached for a day without them.
    complete = !game.hasStats || stats.length > 0;
  }
  return {
    venue: game.venue?.name ?? null,
    events,
    lineups,
    stats,
    complete,
  };
}

// ---------------------------------------------------------------------------
// Saudi Pro League squad portraits (365Scores public web feed, no key)
//
// ESPN carries the Saudi matches, table, leaders, rosters and official
// lineups, but almost no headshots. TheSportsDB is not safe for these
// faces either: it has moved Alexandre Lacazette to Neom while his
// cutout is still the old Lyon shirt (checked by eye 2026-12-13), and
// it has no cutout at all for Julien Domingues or Alexandre Mendy. The
// same public feed as the Botola squads carries competition 649, all
// 18 current Saudi clubs and 602 players, 601 of them with a real
// current-kit portrait (Ronaldo, Bounou, Watkins, Domingues, Lacazette
// and local players checked by eye; the one 404 keeps initials). ESPN
// stays the roster/lineup source, so ESPN athlete ids and ratings are
// untouched; this feed supplies only the matched player's portrait,
// age and nationality. Each club is one primary-keyed snapshot row
// (6 h, stale copy when the feed fails).

const SAUDI_365_BY_NAME: Record<string, number> = {
  "al hilal": 5457,
  "al nassr": 7549,
  "al qadsiah": 8947,
  "al ahli": 8946,
  "al ittihad": 8593,
  "neom sc": 55793,
  neom: 55793,
  "al ettifaq": 8943,
  "al shabab": 8945,
  "al kholood": 55800,
  "al diriyah": 13801,
  diriyah: 13801,
  "al khaleej": 12138,
  "al fayha": 20733,
  "al faisaly": 8949,
  "al hazem": 14895,
  "al hazm": 14895,
  "al riyadh": 12135,
  "al taawoun": 8941,
  "al fateh": 8942,
  abha: 14898,
};

const saudiSquadInflight = new Map<number, Promise<SquadPlayer[]>>();

async function loadSaudiSquad(
  ctx: Ctx,
  teamName: string,
): Promise<SquadPlayer[]> {
  const clubId = SAUDI_365_BY_NAME[normName(teamName)];
  if (!clubId) return [];
  const pending = saudiSquadInflight.get(clubId);
  if (pending) return pending;
  const job = (async (): Promise<SquadPlayer[]> => {
    const key = `saudi_squad_v1_${clubId}`;
    const row = await readSnapshotRow(ctx, key);
    let stale: SquadPlayer[] = [];
    if (row) {
      try {
        stale = z.array(squadPlayer).parse(JSON.parse(row.payload));
        if (Date.now() - row.fetchedAt.getTime() < 6 * 3600 * 1000) {
          return stale;
        }
      } catch {
        stale = [];
      }
    }
    const data = await safe(
      fetchJson(
        `https://webws.365scores.com/web/squads/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&competitors=${clubId}`,
      ),
    );
    const feed = data as {
      squads?: Array<{ competitorId?: number; athletes?: Scores365Athlete[] }>;
      countries?: Array<{ id?: number; name?: string; isNotReal?: boolean }>;
    } | null;
    const athletes =
      feed?.squads?.find((x) => x.competitorId === clubId)?.athletes ?? [];
    const countries = new Map(
      (feed?.countries ?? [])
        .filter((c) => c.id != null && c.name && !c.isNotReal)
        .map((c) => [c.id, c.name] as const),
    );
    const squad: SquadPlayer[] = athletes
      .filter(
        (a) =>
          a.name &&
          a.clubId === clubId &&
          a.position?.id != null &&
          a.position.id >= 1 &&
          a.position.id <= 4,
      )
      .map((a) => ({
        name: a.name ?? "",
        jersey:
          a.jerseyNum != null && a.jerseyNum > 0 ? String(a.jerseyNum) : null,
        position: a.position?.name ?? null,
        age: a.age != null && a.age > 0 ? a.age : null,
        nationality:
          a.nationalityId != null
            ? (countries.get(a.nationalityId) ?? null)
            : null,
        photo:
          a.id != null
            ? `https://imagecache.365scores.com/image/upload/f_png,w_200,h_200,c_limit,q_auto:eco,dpr_2/v${a.imageVersion ?? 1}/Athletes/${a.id}`
            : null,
        cutout: true,
        photoKind: "saudi" as const,
        espnId: null,
      }));
    if (squad.length === 0) return stale;
    await writeSnapshot(ctx, key, squad);
    return squad;
  })().finally(() => {
    saudiSquadInflight.delete(clubId);
  });
  saudiSquadInflight.set(clubId, job);
  return job;
}

// Transliterated Arabic words a letter or two apart ("Feras/Firas",
// "Brikan/Braikan", "Hawswi/Hawsawy"). Two edits at most, so different
// names that merely start alike ("Abdulmalik/Abdulrahman") stay apart.
function saudiCloseToken(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 3 || Math.abs(a.length - b.length) > 2) {
    return false;
  }
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = next;
  }
  return (prev[b.length] ?? 99) <= 2;
}

// One ESPN player inside his own Saudi club. Arabic names are spelled
// a little differently by the two feeds ("Raghid/Raghed Al-Najjar",
// "Nawaf Al-Aqidi/Al-Aqeedi", "Bento" / "Bento Krepski", "Ângelo
// Gabriel" / "Ângelo"), so a full-name hit wins, a transliterated
// surname needs a close first name, and a weaker hit needs the same
// shirt number plus a distinctive shared word. "Al" never counts as a
// shared word, and ties stay empty rather than taking a team-mate.
function saudiSquadEntry(
  squad: SquadPlayer[],
  playerName: string,
  jersey: string | null = null,
): SquadPlayer | null {
  const tokens = (name: string) =>
    photoTokens(name).filter((t) => t !== "al");
  const wanted = tokens(playerName);
  if (wanted.length === 0) return null;
  const surname = wanted[wanted.length - 1] ?? "";
  let best: SquadPlayer | null = null;
  let bestScore = 0;
  let tied = false;
  for (const candidate of squad) {
    const theirs = tokens(candidate.name);
    const shared = wanted.filter((t) => theirs.includes(t));
    const fuzzy = wanted.filter((t) =>
      theirs.some((x) => saudiCloseToken(t, x)),
    );
    const sameShirt = sameJersey(jersey, candidate.jersey);
    let score = 0;
    if (photoNorm(candidate.name) === photoNorm(playerName)) score = 140;
    else if (wanted.length >= 2 && shared.length === wanted.length) {
      score = 120;
    } else if (theirs.length >= 2 && shared.length === theirs.length) {
      score = 115;
    } else if (
      surname.length >= 4 &&
      theirs.includes(surname) &&
      closeFirstName(wanted[0] ?? "", theirs[0] ?? "")
    ) {
      score = 108;
    } else if (
      wanted.length >= 2 &&
      theirs.length >= 2 &&
      (fuzzy.length === wanted.length ||
        theirs.every((t) => wanted.some((x) => saudiCloseToken(x, t))))
    ) {
      score = 107;
    } else if (
      shared.length === 1 &&
      (wanted.length === 1 || theirs.length === 1) &&
      (shared[0]?.length ?? 0) >= 4
    ) {
      score = 102;
    } else if (shared.length >= 2) score = 95 + shared.length * 5;
    else if (sameShirt && fuzzy.some((t) => t.length >= 3)) score = 100;
    if (score && sameShirt) score += 15;
    else if (score && jersey && candidate.jersey) score -= 8;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
      tied = false;
    } else if (score > 0 && score === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

// The distinctive word of each Saudi club in the 365Scores feed, so a
// youth-side player ("Al Nassr U21", "Ahli Jeddah U21") is recognised
// as his own club and nobody else's.
const SAUDI_365_CLUB_WORDS: Record<number, string[]> = {
  5457: ["hilal"],
  7549: ["nassr"],
  8947: ["qadisiya", "qadsiah"],
  8946: ["ahli"],
  8593: ["ittihad"],
  55793: ["neom"],
  8943: ["ettifaq"],
  8945: ["shabab"],
  55800: ["kholood"],
  13801: ["diriyah"],
  12138: ["khaleej"],
  20733: ["fayha", "feiha"],
  8949: ["faisaly", "faysaly"],
  14895: ["hazem", "hazm"],
  12135: ["riyadh"],
  8941: ["taawoun", "taawon"],
  8942: ["fateh"],
  14898: ["abha"],
};

// A Saudi player the senior squad feed does not list yet — mostly youth
// players ESPN has already promoted (Rakan Al Ghamdi starts for Al
// Nassr, Saad Haqawi and Danyal Al Habeeb sit on benches). First a
// TheSportsDB cutout at this club uploaded this season (its file name
// carries the upload time; an older file is an old shirt, as Lacazette
// proved), then the player's own 365Scores portrait at this club or
// its youth side. Anything else keeps initials.
async function saudiFallbackPhoto(
  ctx: Ctx,
  teamName: string,
  playerName: string,
): Promise<PhotoHit | null> {
  const clubId = SAUDI_365_BY_NAME[normName(teamName)];
  if (!clubId || !playerName) return null;
  const key = `saudi_photo_v1_${fnv1a(`${normName(teamName)}|${normName(playerName)}`)}`;
  const row = await readSnapshotRow(ctx, key);
  if (row) {
    try {
      const cached = JSON.parse(row.payload) as {
        url: string | null;
        kind: "cutout" | "saudi";
      };
      const ttl = cached.url ? 7 * 24 * 3600 * 1000 : 6 * 3600 * 1000;
      if (Date.now() - row.fetchedAt.getTime() < ttl) {
        return cached.url ? { url: cached.url, kind: cached.kind } : null;
      }
    } catch {
      // refetch below
    }
  }
  let hit: PhotoHit | null = null;
  const cutout = await cachedPlayerPhoto(ctx, playerName, teamName, null);
  const uploaded = Number(/(\d{10})\.(?:png|jpe?g)(?:\?|$)/i.exec(cutout?.url ?? "")?.[1]);
  const now = new Date();
  const seasonStart =
    Date.UTC(
      now.getUTCMonth() >= 5 ? now.getUTCFullYear() : now.getUTCFullYear() - 1,
      5,
      1,
    ) / 1000;
  if (cutout && Number.isFinite(uploaded) && uploaded >= seasonStart) {
    hit = { url: cutout.url, kind: "cutout" };
  }
  if (!hit) {
    const data = await safe(
      fetchJson(
        `https://webws.365scores.com/web/search/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&query=${encodeURIComponent(playerName)}`,
      ),
    );
    const athletes =
      (
        data as {
          athletes?: Array<{
            id?: number;
            name?: string;
            clubId?: number;
            clubName?: string;
            imageVersion?: number;
          }>;
        } | null
      )?.athletes ?? [];
    const words = SAUDI_365_CLUB_WORDS[clubId] ?? [];
    const candidates: SquadPlayer[] = athletes
      .filter((a) => {
        if (!a.id || !a.name) return false;
        if (a.clubId === clubId) return true;
        const clubTokens = normName(a.clubName ?? "").split(" ");
        // Al Riyadh must not take Al Hilal/Nassr/Shabab of Riyadh.
        if (
          clubId === 12135 &&
          clubTokens.some((t) => ["hilal", "nassr", "shabab"].includes(t))
        ) {
          return false;
        }
        return words.some((w) => clubTokens.includes(w));
      })
      .map((a) => ({
        name: a.name ?? "",
        jersey: null,
        position: null,
        age: null,
        nationality: null,
        photo: `https://imagecache.365scores.com/image/upload/f_png,w_200,h_200,c_limit,q_auto:eco,dpr_2/v${a.imageVersion ?? 1}/Athletes/${a.id}`,
        cutout: true,
        photoKind: "saudi" as const,
        espnId: null,
      }));
    const entry = saudiSquadEntry(candidates, playerName);
    if (entry?.photo) hit = { url: entry.photo, kind: "saudi" };
  }
  await writeSnapshot(ctx, key, {
    url: hit?.url ?? null,
    kind: hit?.kind === "cutout" ? "cutout" : "saudi",
  });
  return hit;
}

type SaudiPhotoTarget = {
  name: string;
  jersey: string | null;
  photo: string | null;
  cutout: boolean;
  photoKind: PhotoKindT;
};

async function fillSaudiFallbackPhotos(
  ctx: Ctx,
  teamName: string,
  players: SaudiPhotoTarget[],
): Promise<void> {
  await Promise.all(
    players
      .filter((p) => !p.photo)
      .map(async (p) => {
        const hit = await saudiFallbackPhoto(ctx, teamName, p.name);
        if (hit) {
          p.photo = hit.url;
          p.cutout = true;
          p.photoKind = hit.kind;
        }
      }),
  );
}

async function applySaudiPhotos(
  ctx: Ctx,
  teamName: string,
  players: SaudiPhotoTarget[],
): Promise<boolean> {
  const squad = await loadSaudiSquad(ctx, teamName);
  if (squad.length === 0) return false;
  for (const p of players) {
    // Only this club's current portrait: an unmatched Saudi player
    // keeps initials instead of a stale cutout in an old shirt.
    p.photo = null;
    p.cutout = false;
    p.photoKind = null;
    const entry = saudiSquadEntry(squad, p.name, p.jersey);
    if (entry?.photo) {
      p.photo = entry.photo;
      p.cutout = true;
      p.photoKind = "saudi";
    }
  }
  await fillSaudiFallbackPhotos(ctx, teamName, players);
  return true;
}

async function saudiSquadPlayer(
  ctx: Ctx,
  playerName: string,
  teamName: string,
): Promise<SquadPlayer | null> {
  if (!playerName || !SAUDI_365_BY_NAME[normName(teamName)]) return null;
  const entry = saudiSquadEntry(
    await loadSaudiSquad(ctx, teamName),
    playerName,
  );
  if (entry) return entry;
  const hit = await saudiFallbackPhoto(ctx, teamName, playerName);
  if (!hit) return null;
  return {
    name: playerName,
    jersey: null,
    position: null,
    age: null,
    nationality: null,
    photo: hit.url,
    cutout: true,
    photoKind: hit.kind,
    espnId: null,
  };
}

async function applySaudiPlayer(
  ctx: Ctx,
  page: PlayerPage,
  entry: SquadPlayer | null,
  teamName: string,
): Promise<void> {
  if (!entry) return;
  page.found = true;
  page.team = teamName || page.team;
  page.position = page.position ?? entry.position;
  page.nationality = page.nationality ?? entry.nationality;
  page.age = page.age ?? entry.age;
  page.jersey = entry.jersey ?? page.jersey;
  page.photo = null;
  page.photoKind = null;
  const owned = entry.photo ? await ownImage(ctx, entry.photo) : null;
  if (owned) {
    page.photo = owned;
    page.photoKind = entry.photoKind ?? "saudi";
  }
}

async function loadTeamPage(
  ctx: Ctx,
  league: LeagueDef,
  teamId: string,
  teamName: string,
): Promise<TeamPage> {
  const empty: TeamPage = {
    found: false,
    name: teamName,
    logo: null,
    recordSummary: null,
    standingSummary: null,
    stadium: null,
    formedYear: null,
    lastMatches: [],
    nextMatches: [],
    squad: [],
    coach: null,
    unavailable: [],
  };

  // Everything that does not depend on another answer starts at once:
  // the Premier League feed, ESPN's schedule + roster when the team id
  // is already known (the usual tap), and TheSportsDB's club info
  // (stadium/founded, cross-reference ids) — then the squad photos and
  // the coach alongside whatever is still in flight. This used to be a
  // queue of waits before the first match could even be parsed.
  const plPromise = loadPremierLeague(ctx);
  const espnPair = (id: string) =>
    Promise.all([
      safe(fetchJson(`${ESPN_BASE}/site/v2/sports/soccer/${league.espn}/teams/${id}/schedule`)),
      safe(fetchJson(`${ESPN_BASE}/site/v2/sports/soccer/${league.espn}/teams/${id}/roster`)),
    ]);
  const espnPromise = league.espn && teamId ? espnPair(teamId) : null;
  const tsdbInfo = await loadTsdbTeamInfo(teamName, league.espn ? teamId : null);
  const tsdbId = league.tsdb ? teamId : (tsdbInfo?.idTeam ?? null);
  const photosPromise = tsdbId
    ? loadTsdbPhotos(tsdbId)
    : Promise.resolve({ map: new Map(), players: [] as TsdbPlayer[] });
  const coachPromise = loadCoach(ctx, teamName, tsdbId);
  let photoMap: Awaited<ReturnType<typeof loadTsdbPhotos>>["map"] = new Map();
  let tsdbPlayers: TsdbPlayer[] = [];

  let name = teamName;
  let logo: string | null = tsdbInfo?.strBadge ?? null;
  let recordSummary: string | null = null;
  let standingSummary: string | null = null;
  let matches: Match[] = [];
  let squad: SquadPlayer[] = [];

  if (league.espn) {
    const espnId =
      teamId ||
      (tsdbInfo?.idESPN && tsdbInfo.idESPN !== "0" ? tsdbInfo.idESPN : "");
    if (espnId) {
      const [schedData, rosterData] = await (espnPromise ?? espnPair(espnId));
      const sched = schedData as EspnSchedule | null;
      if (sched?.team?.displayName) {
        name = sched.team.displayName;
        logo = sched.team.logo ?? logo;
        recordSummary = sched.team.recordSummary ?? null;
        standingSummary = sched.team.standingSummary ?? null;
      }
      const seen = new Set<string>();
      for (const e of sched?.events ?? []) {
        const m = parseEspnMatch(league.id, e);
        if (m && !seen.has(m.id)) {
          seen.add(m.id);
          matches.push(m);
        }
      }
      // ESPN's schedule window currently ends at the latest played match,
      // so upcoming fixtures come from TheSportsDB's per-team next-events
      // (skipped for the Champions League, whose TSDB ids point at league
      // fixtures instead).
      if (
        !matches.some((m) => m.state !== "post") &&
        tsdbId &&
        league.id !== "uefa.champions"
      ) {
        const nextData = await safe(
          fetchJson(`${TSDB_BASE}/eventsnext.php?id=${tsdbId}`),
        );
        const now = new Date();
        const rows =
          (nextData as { events?: TsdbEvent[] } | null)?.events ?? [];
        for (const e of rows) {
          const m = parseTsdbMatch(e, now);
          if (m && !seen.has(m.id)) {
            seen.add(m.id);
            matches.push({ ...m, leagueId: league.id });
          }
        }
      }
      ({ map: photoMap, players: tsdbPlayers } = await photosPromise);
      const athletes =
        (rosterData as { athletes?: EspnRosterAthlete[] } | null)?.athletes ??
        [];
      squad = athletes
        .filter((a) => a.displayName)
        .map((a) => {
          const hit = photoMap.get(normName(a.displayName ?? ""));
          return {
            name: a.displayName ?? "",
            jersey: a.jersey ?? hit?.player.strNumber ?? null,
            position:
              a.position?.abbreviation ?? hit?.player.strPosition ?? null,
            age: typeof a.age === "number" ? a.age : null,
            nationality: hit?.player.strNationality ?? null,
            // Current-kit cutout only (ESPN headshots can be an old
            // club's shirt); the Premier League official portrait and
            // per-player cutouts are attached below.
            photo: hit?.photo ?? null,
            cutout: hit != null,
            photoKind: hit ? ("cutout" as const) : null,
            espnId: a.id ?? null,
          };
        });
    }
  }

  if (league.tsdb && tsdbId) {
    // Botola: TheSportsDB per-team last/next endpoints.
    const [lastData, nextData, photoResult, botolaSquad] = await Promise.all([
      safe(fetchJson(`${TSDB_BASE}/eventslast.php?id=${tsdbId}`)),
      safe(fetchJson(`${TSDB_BASE}/eventsnext.php?id=${tsdbId}`)),
      photosPromise,
      loadBotolaSquad(ctx, tsdbId, teamName),
    ]);
    ({ map: photoMap, players: tsdbPlayers } = photoResult);
    const now = new Date();
    const seen = new Set<string>();
    const collect = (data: unknown, key: "results" | "events") => {
      const rows =
        (data as Record<string, TsdbEvent[] | undefined> | null)?.[key] ?? [];
      for (const e of rows) {
        const m = parseTsdbMatch(e, now);
        if (m && !seen.has(m.id)) {
          seen.add(m.id);
          matches.push(m);
        }
      }
    };
    collect(lastData, "results");
    collect(nextData, "events");
    // The full current squad with real kit portraits; TheSportsDB's
    // ten free names only when that feed has nothing for the club.
    const players = tsdbPlayers;
    squad = botolaSquad.length > 0 ? botolaSquad : players
      .filter((p) => p.strPlayer)
      .map((p) => ({
        name: p.strPlayer ?? "",
        jersey: p.strNumber ?? null,
        position: p.strPosition ?? null,
        age: null,
        nationality: p.strNationality ?? null,
        photo: p.strCutout ?? null,
        cutout: p.strCutout != null,
        photoKind: p.strCutout ? ("cutout" as const) : null,
        espnId: null,
      }));
  }

  ({ map: photoMap, players: tsdbPlayers } = await photosPromise);
  if (squad.length === 0 && photoMap.size > 0) {
    // No ESPN roster for this league context: show the photographed
    // players TheSportsDB knows rather than an empty squad.
    squad = [...photoMap.values()]
      .filter(({ player }) => !/manager|coach/i.test(player.strPosition ?? ""))
      .map(({ photo, cutout, player }) => ({
      name: player.strPlayer ?? "",
      jersey: player.strNumber ?? null,
      position: player.strPosition ?? null,
      age: null,
      nationality: player.strNationality ?? null,
      photo,
      cutout,
      photoKind: "cutout" as const,
      espnId: null,
    }));
  }

  // Most of the squad still has no photo at this point (ESPN headshots
  // are rare and the free player list stops at ~10 names): look the
  // missing ones up individually on TheSportsDB.
  const plPlayers = plPlayersFor(await plPromise, teamName);
  const saudiSquad =
    league.id === "ksa.1" ? await loadSaudiSquad(ctx, teamName) : [];
  if (saudiSquad.length > 0) {
    // ESPN's roster and athlete ids, this club's current portraits.
    for (const p of squad) {
      p.photo = null;
      p.cutout = false;
      p.photoKind = null;
      const entry = saudiSquadEntry(saudiSquad, p.name, p.jersey);
      if (!entry) continue;
      p.age = p.age ?? entry.age;
      p.nationality = entry.nationality ?? p.nationality;
      if (entry.photo) {
        p.photo = entry.photo;
        p.cutout = true;
        p.photoKind = "saudi";
      }
    }
    await fillSaudiFallbackPhotos(ctx, teamName, squad);
  } else {
    await applyPlPhotos(ctx, squad, plPlayers);
    if (squad.length > 0) {
      await fillSquadPhotos(ctx, squad, tsdbId, teamName);
      await fillMissingSquadPhotos(ctx, league.id, teamName, squad);
    }
  }
  const coach = await coachPromise;
  const unavailable = unavailableFromPl(plPlayers);

  matches.sort((a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc));
  const lastMatches = matches
    .filter((m) => m.state === "post")
    .slice(-8)
    .reverse();
  const nextMatches = matches
    .filter((m) => m.state !== "post")
    .slice(0, 8);

  const formed = tsdbInfo?.intFormedYear
    ? Number(tsdbInfo.intFormedYear)
    : NaN;
  return {
    ...empty,
    found: matches.length > 0 || squad.length > 0 || tsdbInfo != null,
    name,
    logo,
    recordSummary,
    standingSummary,
    stadium: tsdbInfo?.strStadium ?? null,
    formedYear: Number.isFinite(formed) && formed > 0 ? formed : null,
    lastMatches,
    nextMatches,
    squad,
    coach,
    unavailable,
  };
}

// ---------------------------------------------------------------------------
// Player page: TheSportsDB profile (lookupplayer by id, or searchplayers
// by exact name when only a name is known)
// ---------------------------------------------------------------------------

interface TsdbFullPlayer extends TsdbPlayer {
  idPlayer?: string;
  idTeam?: string;
  strTeam?: string | null;
  dateBorn?: string | null;
  strHeight?: string | null;
  strWeight?: string | null;
  strWage?: string | null;
  strDescriptionEN?: string | null;
  strRender?: string | null;
  strBanner?: string | null;
  strInstagram?: string | null;
  strTwitter?: string | null;
  strFacebook?: string | null;
  strYoutube?: string | null;
}

function socialUrl(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) return v;
  return `https://${v.replace(/^www\./, "")}`;
}

// ---------------------------------------------------------------------------
// Career statistics by season (Wikipedia)
//
// No free football API publishes a player's full season history, but the
// player's Wikipedia article carries the standard, sourced "Appearances
// and goals by club, season and competition" table plus the senior
// national-team table. Those two tables are parsed here from the public
// MediaWiki API. The page is only accepted when it really is this player
// (birth date matches TheSportsDB when both are known, otherwise the
// title must be his name), and anything the tables do not publish —
// assists above all — stays absent instead of invented.
// ---------------------------------------------------------------------------

type Career = NonNullable<PlayerPage["career"]>;

function htmlText(x: string): string {
  return x
    .replace(/<sup[^>]*>[\s\S]*?<\/sup>/g, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) =>
      String.fromCodePoint(parseInt(n, 16)),
    )
    .replace(/&nbsp;/g, " ")
    .replace(/&ndash;/g, "–")
    .replace(/&mdash;/g, "—")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// One HTML table as a rectangular grid of cell texts, expanding
// rowspan/colspan (a club name spans its seasons, "Total" spans two
// columns) so every row lines up with the header.
function tableGrid(
  table: string,
  readCell: (html: string) => string = htmlText,
): string[][] {
  const rows: string[][] = [];
  const spans = new Map<number, { value: string; left: number }>();
  for (const rm of table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [
      ...(rm[1] ?? "").matchAll(/<(th|td)([^>]*)>([\s\S]*?)<\/\1>/g),
    ];
    const row: string[] = [];
    let col = 0;
    let ci = 0;
    while (ci < cells.length || spans.has(col)) {
      const span = spans.get(col);
      if (span) {
        row.push(span.value);
        if (span.left <= 1) spans.delete(col);
        else spans.set(col, { value: span.value, left: span.left - 1 });
        col++;
        continue;
      }
      const cell = cells[ci++];
      if (!cell) break;
      const attrs = cell[2] ?? "";
      const cs = Number(/colspan="(\d+)"/.exec(attrs)?.[1] ?? 1);
      const rs = Number(/rowspan="(\d+)"/.exec(attrs)?.[1] ?? 1);
      const value = readCell(cell[3] ?? "");
      for (let k = 0; k < cs; k++) {
        row.push(k === 0 ? value : "");
        if (rs > 1) {
          spans.set(col, { value: k === 0 ? value : "", left: rs - 1 });
        }
        col++;
      }
    }
    if (row.length > 0) rows.push(row);
  }
  return rows;
}

// Footnote ids cited in one table cell ("UCL-379"), space separated.
function cellRefs(html: string): string {
  return [...html.matchAll(/href="#cite_note-([^"]+)"/g)]
    .map((m) => m[1] ?? "")
    .join(" ");
}

// The article's footnote texts by id, so a generic Europe/Other cell
// can be identified by its own footnote ("Appearances in UEFA
// Champions League") instead of guessed.
function wikiReferences(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of html.matchAll(
    /<li id="cite(?:&#95;|_)note-([^"]+)">[\s\S]*?<span class="reference-text">([\s\S]*?)<\/span>\s*<\/li>/g,
  )) {
    if (m[1]) out.set(m[1], htmlText(m[2] ?? ""));
  }
  return out;
}

function wikiTables(
  html: string,
): Array<{ caption: string; rows: string[][]; refRows: string[][] }> {
  const out: Array<{ caption: string; rows: string[][]; refRows: string[][] }> = [];
  for (const m of html.matchAll(
    /<table[^>]*class="[^"]*wikitable[^"]*"[^>]*>([\s\S]*?)<\/table>/g,
  )) {
    const body = m[1] ?? "";
    const cap = /<caption[^>]*>([\s\S]*?)<\/caption>/.exec(body);
    out.push({
      caption: cap ? htmlText(cap[1] ?? "") : "",
      rows: tableGrid(body),
      refRows: tableGrid(body, cellRefs),
    });
  }
  return out;
}

function cellNum(v: string | undefined): number | null {
  const t = (v ?? "").replace(/,/g, "").trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}


// ---------------------------------------------------------------------------
// Career competition badges. The career table names the division
// itself, that division's cups follow from it, and a generic
// Europe/Other cell is identified only by its own footnote and only
// when it names exactly one competition — a mixed season (Super Cup +
// Supercopa + Club World Cup) keeps the plain trophy mark. Badges are
// ESPN's per-competition logo (its grey placeholder is rejected), the
// Botola's from TheSportsDB, cached per competition and owned in
// ctx.blobs like every other image.

const DIVISION_SLUGS: Record<string, string> = {
  "Premier League": "eng.1",
  Championship: "eng.2",
  "EFL Championship": "eng.2",
  "League One": "eng.3",
  "EFL League One": "eng.3",
  "League Two": "eng.4",
  "EFL League Two": "eng.4",
  "La Liga": "esp.1",
  "Segunda División": "esp.2",
  "Serie A": "ita.1",
  "Serie B": "ita.2",
  Bundesliga: "ger.1",
  "2. Bundesliga": "ger.2",
  "Ligue 1": "fra.1",
  "Ligue 2": "fra.2",
  Eredivisie: "ned.1",
  "Eerste Divisie": "ned.2",
  "Primeira Liga": "por.1",
  "Scottish Premiership": "sco.1",
  "Belgian Pro League": "bel.1",
  "Austrian Bundesliga": "aut.1",
  "Swiss Super League": "sui.1",
  "Süper Lig": "tur.1",
  "Super League Greece": "gre.1",
  Allsvenskan: "swe.1",
  Eliteserien: "nor.1",
  "Danish Superliga": "den.1",
  "Major League Soccer": "usa.1",
  "Liga MX": "mex.1",
  "Série A": "bra.1",
  "Primera División": "arg.1",
  "J1 League": "jpn.1",
  "A-League Men": "aus.1",
  "Russian Premier League": "rus.1",
  "Saudi Pro League": "ksa.1",
  "Saudi Professional League": "ksa.1",
  Botola: "botola",
  "Botola Pro": "botola",
};

const CUP_SLUGS: Record<string, { national?: string; league?: string }> = {
  eng: { national: "eng.fa", league: "eng.league_cup" },
  esp: { national: "esp.copa_del_rey" },
  ita: { national: "ita.coppa_italia" },
  ger: { national: "ger.dfb_pokal" },
  fra: { national: "fra.coupe_de_france", league: "fra.coupe_de_la_ligue" },
  ned: { national: "ned.cup" },
  mex: { national: "mex.copa_mx" },
  arg: { national: "arg.copa" },
};

const COMPETITION_SLUGS: Record<string, string> = {
  "UEFA Champions League": "uefa.champions",
  "Champions League": "uefa.champions",
  "UEFA Europa League": "uefa.europa",
  "Europa League": "uefa.europa",
  "UEFA Conference League": "uefa.europa.conf",
  "UEFA Europa Conference League": "uefa.europa.conf",
  "UEFA Super Cup": "uefa.super_cup",
  "Copa del Rey": "esp.copa_del_rey",
  "Supercopa de España": "esp.super_cup",
  "FA Cup": "eng.fa",
  "EFL Cup": "eng.league_cup",
  "DFB-Pokal": "ger.dfb_pokal",
  "Coppa Italia": "ita.coppa_italia",
  "Coupe de France": "fra.coupe_de_france",
  "Coupe de la Ligue": "fra.coupe_de_la_ligue",
  "Copa Libertadores": "conmebol.libertadores",
  "Copa Sudamericana": "conmebol.sudamericana",
  "FIFA Club World Cup": "fifa.cwc",
  "CAF Champions League": "caf.champions",
  "AFC Champions League Elite": "afc.champions",
  "AFC Champions League": "afc.champions",
};

// One footnote -> one competition slug, or nothing: the text must be
// an appearances footnote naming a single known competition, with no
// comma or semicolon that would mean a mixed cell.
function footnoteSlug(text: string): string | null {
  if (!/^(appearance|appearances|one|two|three|four|five|\d)/i.test(text)) {
    return null;
  }
  if (/[,;]/.test(text)) return null;
  const hits = [
    ...new Set(
      Object.entries(COMPETITION_SLUGS)
        .filter(([name]) => text.includes(name))
        .map(([, slug]) => slug),
    ),
  ];
  return hits.length === 1 ? (hits[0] ?? null) : null;
}

async function cachedCompetitionLogo(
  ctx: Ctx,
  slug: string,
): Promise<string | null> {
  const key = `careercomplogo_v1_${fnv1a(slug)}`;
  const row = await readSnapshotRow(ctx, key);
  if (row) {
    try {
      const cached = JSON.parse(row.payload) as { logo: string | null };
      const ttl = cached.logo ? 30 * 24 * 3600 * 1000 : 6 * 3600 * 1000;
      if (Date.now() - row.fetchedAt.getTime() < ttl) return cached.logo;
    } catch {
      // refetch below
    }
  }
  let logo: string | null = null;
  if (slug === "botola") {
    const info = await safe(
      fetchJson(`${TSDB_BASE}/lookupleague.php?id=4520`),
    );
    logo =
      (info as { leagues?: Array<{ strBadge?: string | null }> } | null)
        ?.leagues?.[0]?.strBadge ?? null;
  } else {
    const board = await safe(
      fetchJson(
        `${ESPN_BASE}/site/v2/sports/soccer/${slug}/scoreboard`,
      ),
    );
    logo =
      (board as EspnScoreboard | null)?.leagues?.[0]?.logos?.[0]?.href ??
      null;
    // ESPN's grey default mark is not a competition badge.
    if (logo && /default/i.test(logo)) logo = null;
  }
  await writeSnapshot(ctx, key, { logo });
  return logo;
}

// Senior totals, counted the way every career record counts them:
// first teams and the senior national team only. The source tables
// also list reserve and youth sides, and their own career-total rows
// add those in — that is how Cristiano Ronaldo read 1,007 goals
// (843 club + 164 for Portugal U15 through Portugal) instead of the
// verified 989 (843 + 146 senior), and how Messi, Mbappé and Haaland
// were inflated by Barcelona B/C, Monaco II and Bryne 2. The season
// rows themselves stay exactly as published; only the totals are
// first-team. Most reserve sides name themselves (B, C, II, 2, U21,
// Jong…, Reserves); the rest are the well-known named ones.
const NAMED_RESERVE_CLUBS = new Set([
  "real madrid castilla",
  "barcelona atlètic",
  "sevilla atlético",
  "valencia mestalla",
  "celta fortuna",
  "osasuna promesas",
  "real valladolid promesas",
  "valladolid promesas",
  "deportivo fabril",
  "betis deportivo",
  "atlético malagueño",
  "las palmas atlético",
  "levante atlético",
  "sporting atlético",
  "oviedo vetusta",
  "recreativo granada",
  "elche ilicitano",
  "júpiter leonés",
  "murcia imperial",
  "juventus next gen",
  "milan futuro",
  "sl16 fc",
  "klubi 04",
  "sjk akatemia",
]);

function isReserveClub(club: string): boolean {
  const name = club.replace(/\s*\(loan\)\s*$/i, "").trim();
  if (NAMED_RESERVE_CLUBS.has(name.toLowerCase())) return true;
  return (
    /\bU-?\d{2}s?\b/i.test(name) ||
    /\bunder-\d{2}\b/i.test(name) ||
    /\b(?:reserves?|youth|primavera|colts|eds|futures|nxt|development squad)\b/i.test(
      name,
    ) ||
    /^jong\s/i.test(name) ||
    /\sII(?:\s|$)/.test(name) ||
    /-2(?:\s|$)/.test(name) ||
    /(?:\s|-)(?:B|C|II|III|2|3)$/.test(name)
  );
}

// A youth, Olympic or B national team is not the senior team, however
// the table groups them ("Portugal U21", "Brazil Olympic", "France B").
function isYouthNationalTeam(team: string): boolean {
  return (
    /\bU-?\d{2}s?\b/i.test(team) ||
    /\b(?:under-\d{2}|olympic|youth)\b/i.test(team) ||
    /\sB$/.test(team)
  );
}


const CLUB_ALIASES: Record<string, string[]> = {
  "Paris Saint-Germain": ["PSG"],
  "Manchester United": ["Man United"],
  "Manchester City": ["Man City"],
  "Borussia Dortmund": ["Dortmund"],
  "Bayern Munich": ["Bayern"],
  "Inter Milan": ["Inter"],
  "Atlético Madrid": ["Atlético", "Atletico Madrid"],
  "Tottenham Hotspur": ["Tottenham", "Spurs"],
  "Newcastle United": ["Newcastle"],
  "Wolverhampton Wanderers": ["Wolves"],
  "Brighton & Hove Albion": ["Brighton"],
  "Red Bull Salzburg": ["Salzburg"],
  "RB Leipzig": ["Leipzig"],
  "Bayer Leverkusen": ["Leverkusen"],
};

function parsePlayerTransfers(html: string): Career["transfers"] {
  const box = /<table[^>]*class="[^"]*infobox[^"]*"[^>]*>([\s\S]*?)<\/table>/.exec(html)?.[1];
  if (!box) return [];
  const entries: Array<{ year: number; club: string; loan: boolean }> = [];
  let senior = false;
  for (const row of tableGrid(box)) {
    const joined = row.join(" ");
    if (/senior career/i.test(joined)) { senior = true; continue; }
    if (senior && /national team|medal record/i.test(joined)) break;
    if (!senior) continue;
    const year = Number(/^(\d{4})/.exec((row[0] ?? "").trim())?.[1] ?? 0);
    const raw = (row[1] ?? "").trim();
    if (!year || !raw) continue;
    const loan = /\(loan\)/i.test(raw) || raw.startsWith("→");
    const club = raw.replace(/^→\s*/, "").replace(/\s*\(loan\)\s*$/i, "").trim();
    if (!club || isReserveClub(club)) continue;
    // Senior clubs run forward in time; a year going backwards is the
    // national-team block below, whatever its header row looked like.
    const last = entries[entries.length - 1];
    if (last && year < last.year) break;
    entries.push({ year, club, loan });
  }
  const article = htmlText(html.split(/id="References"/)[0] ?? html);
  const sentences = article.split(/(?<=[.!?])\s+(?=[A-Z0-9À-ÖØ-Þ])/);
  const evidence = (club: string, year: number) => {
    const names = [club, ...(CLUB_ALIASES[club] ?? [])];
    return sentences
      .filter((x) => names.some((n) => x.toLowerCase().includes(n.toLowerCase())))
      .map((x) => {
        let score = 0;
        if (new RegExp(`\\b${year}\\b`).test(x)) score += 5;
        else if (new RegExp(`\\b${year - 1}\\b`).test(x) && /december|november|winter|permanent/i.test(x)) score += 4;
        if (/fee|signed|signing|joined|transfer|deal|move|release clause/i.test(x)) score += 3;
        if (x.toLowerCase().includes(club.toLowerCase())) score += 2;
        return { x, score };
      })
      .filter((x) => x.score >= 7)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.x);
  };
  const feeOf = (club: string, year: number, loan: boolean): string | null => {
    for (const sentence of evidence(club, year)) {
      if (/stake|majority owner|wage|salary|market value|buyout clause of/i.test(sentence)) continue;
      if (loan && !/loan fee/i.test(sentence)) continue;
      const m =
        /(?:fee|deal|transfer|move|signed|signing|joined|worth|initial|release clause|activating|paid)[^.]{0,110}?([€£$]\s?\d+(?:\.\d+)?\s*(?:million|m\b))/i.exec(sentence) ??
        /([€£$]\s?\d+(?:\.\d+)?\s*(?:million|m\b))[^.]{0,60}?(?:fee|deal|transfer|move)/i.exec(sentence);
      if (m?.[1]) return m[1].replace(/\s+/g, "").replace(/million/i, "m");
    }
    return null;
  };
  const isFree = (club: string, year: number) =>
    evidence(club, year).some((x) => /free transfer|on a free|free agent|without a (?:transfer )?fee|joined .* for free/i.test(x));
  const out: Career["transfers"] = [];
  let parent: string | null = null;
  for (const e of entries) {
    if (!parent) { parent = e.club; continue; }
    if (e.loan) {
      if (e.club !== parent) out.push({ year: String(e.year), from: parent, to: e.club, kind: "loan", fee: feeOf(e.club, e.year, true) });
      continue;
    }
    if (e.club === parent) continue;
    const fee = feeOf(e.club, e.year, false);
    out.push({
      year: String(e.year), from: parent, to: e.club,
      kind: !fee && isFree(e.club, e.year) ? "free" : "transfer", fee,
    });
    parent = e.club;
  }
  return out;
}

function parseCareerTables(html: string, sourceUrl: string): Career | null {
  const tables = wikiTables(html);
  const references = wikiReferences(html);
  const clubTable = tables.find((t) =>
    /appearances and goals by club/i.test(t.caption),
  );
  if (!clubTable) return null;
  const rows = clubTable.rows;
  // The group row above also says Club/Season; the real header is the
  // one that also names the Apps/Goals columns.
  const headerAt = rows.findIndex(
    (r) => r.includes("Season") && r.includes("Club") && r.includes("Apps"),
  );
  if (headerAt < 0) return null;
  const header = rows[headerAt] ?? [];
  const clubIdx = header.indexOf("Club");
  const seasonIdx = header.indexOf("Season");
  const divisionIdx = header.indexOf("Division");
  // The group header above says whether the last Apps/Goals pair is the
  // all-competitions Total; the first pair is the league.
  const groups = rows[headerAt - 1] ?? header;
  const hasTotal = groups.some((g) => /^total$/i.test(g.trim()));
  const width = Math.max(...rows.map((r) => r.length));
  const leagueAppsIdx = divisionIdx >= 0 ? divisionIdx + 1 : seasonIdx + 1;

  const seasons: Career["seasons"] = [];
  for (const [rowAt, r] of rows.slice(headerAt + 1).entries()) {
    const refRow = clubTable.refRows[headerAt + 1 + rowAt] ?? [];
    const club = (r[clubIdx] ?? "").trim();
    const season = (r[seasonIdx] ?? "").trim();
    const apps = cellNum(r[hasTotal ? width - 2 : leagueAppsIdx]);
    const goals = cellNum(r[hasTotal ? width - 1 : leagueAppsIdx + 1]);
    // The table's career-total row counts reserve and youth sides too,
    // so it is never the senior total; the seasons below are summed
    // first-team only instead.
    if (/career total/i.test(club) || /career total/i.test(season)) continue;
    // Club subtotal rows and stray notes are not seasons.
    if (!club || !/\d{4}/.test(season) || /^total$/i.test(club)) continue;
    const division =
      divisionIdx >= 0 ? (r[divisionIdx] ?? "").trim() || null : null;
    // Every Apps/Goals pair between the league and the Total, named by
    // the group header above it (National cup, Europe, Copa del Rey…).
    // The league group header sits over the Division column, so the
    // first pair takes the division's own name. Competitions the player
    // did not appear in are left out, as FotMob-style rows do.
    const competitions: Career["seasons"][number]["competitions"] = [];
    const lastPair = hasTotal ? width - 2 : width;
    for (let i = leagueAppsIdx; i < lastPair; i += 2) {
      const cApps = cellNum(r[i]);
      const cGoals = cellNum(r[i + 1]);
      if (cApps == null || cApps === 0) continue;
      const group = (groups[i] ?? "").trim();
      const name = group || division || "League";
      const divisionSlug = division ? (DIVISION_SLUGS[division] ?? null) : null;
      const cups = divisionSlug
        ? CUP_SLUGS[divisionSlug.split(".")[0] ?? ""]
        : undefined;
      // The slug rides in `logo` until attachCareerCrests swaps it
      // for the owned badge URL (or null).
      let logo: string | null =
        i === leagueAppsIdx
          ? divisionSlug
          : /^national cup$/i.test(name)
            ? (cups?.national ?? null)
            : /^league cup$/i.test(name)
              ? (cups?.league ?? null)
              : (COMPETITION_SLUGS[name] ?? null);
      if (!logo) {
        const ids = `${refRow[i] ?? ""} ${refRow[i + 1] ?? ""}`
          .split(" ")
          .filter(Boolean);
        for (const id of ids) {
          logo = footnoteSlug(references.get(id) ?? "");
          if (logo) break;
        }
      }
      competitions.push({ name, apps: cApps, goals: cGoals, logo });
    }
    seasons.push({
      season,
      club,
      division,
      apps,
      goals,
      leagueApps: cellNum(r[leagueAppsIdx]),
      leagueGoals: cellNum(r[leagueAppsIdx + 1]),
      competitions,
      divisionLogo: division ? (DIVISION_SLUGS[division] ?? null) : null,
      clubLogo: null,
    });
  }
  if (seasons.length === 0) return null;
  const firstTeam = seasons.filter((x) => !isReserveClub(x.club));
  const clubApps =
    firstTeam.length > 0
      ? firstTeam.reduce((n, x) => n + (x.apps ?? 0), 0)
      : null;
  const clubGoals =
    firstTeam.length > 0
      ? firstTeam.reduce((n, x) => n + (x.goals ?? 0), 0)
      : null;

  // Senior national teams only, each on its own. A table may list the
  // youth teams above the senior one with a per-team "Total" year row
  // and a career-total row adding them all (Ronaldo, Messi), one
  // senior team with a plain "Total" row (Mbappé, Kane), or two senior
  // teams for a player who switched countries (Brahim Díaz, Declan
  // Rice). Youth rows and the career-total row are ignored; a team's
  // own total row wins over its year rows, and the plain total row is
  // trusted only when the table holds that one senior team and
  // nothing else.
  const nationalTeams: Career["nationalTeams"] = [];
  const natTable = tables.find((t) =>
    /appearances and goals by national team/i.test(t.caption),
  );
  if (natTable) {
    const entries = new Map<
      string,
      {
        yearsApps: number;
        yearsGoals: number;
        sawYear: boolean;
        totalApps: number | null;
        totalGoals: number | null;
      }
    >();
    let plainTotal: { apps: number | null; goals: number } | null = null;
    let sawYouth = false;
    for (const r of natTable.rows) {
      const team = (r[0] ?? "").trim();
      const year = (r[1] ?? "").trim();
      const apps = cellNum(r[r.length - 2]);
      const goals = cellNum(r[r.length - 1]);
      if (/^career total$/i.test(team)) continue;
      if (/^total$/i.test(team)) {
        if (goals != null) plainTotal = { apps, goals };
        continue;
      }
      if (!team || goals == null) continue;
      if (!/^\d{4}$/.test(year) && !/^total$/i.test(year)) continue;
      if (isYouthNationalTeam(team)) {
        sawYouth = true;
        continue;
      }
      const entry = entries.get(team) ?? {
        yearsApps: 0,
        yearsGoals: 0,
        sawYear: false,
        totalApps: null,
        totalGoals: null,
      };
      if (/^total$/i.test(year)) {
        entry.totalApps = apps;
        entry.totalGoals = goals;
      } else {
        entry.yearsApps += apps ?? 0;
        entry.yearsGoals += goals;
        entry.sawYear = true;
      }
      entries.set(team, entry);
    }
    for (const [team, e] of entries) {
      if (e.totalGoals == null && !e.sawYear) continue;
      nationalTeams.push({
        team,
        apps: e.totalGoals != null ? e.totalApps : e.yearsApps,
        goals: e.totalGoals ?? e.yearsGoals,
        logo: null,
      });
    }
    const only = nationalTeams[0];
    if (nationalTeams.length === 1 && only && !sawYouth && plainTotal) {
      only.apps = plainTotal.apps;
      only.goals = plainTotal.goals;
    }
  }
  return {
    seasons,
    clubApps,
    clubGoals,
    nationalTeam: nationalTeams[nationalTeams.length - 1]?.team ?? null,
    nationalApps:
      nationalTeams.length > 0
        ? nationalTeams.reduce((n, x) => n + (x.apps ?? 0), 0)
        : null,
    nationalGoals:
      nationalTeams.length > 0
        ? nationalTeams.reduce((n, x) => n + (x.goals ?? 0), 0)
        : null,
    nationalTeams,
    nationalLogo: null,
    nationalAssists: null,
    transfers: parsePlayerTransfers(html),
    sourceUrl,
  };
}

async function loadCareer(
  name: string,
  born: string | null,
): Promise<Career | null> {
  const candidate = async (title: string): Promise<Career | null> => {
    // A candidate must at least carry the player's name (a parenthetical
    // "(footballer, born 2002)" is fine) — never a teammate's article.
    const bare = title.replace(/\s*\([^)]*\)\s*$/, "");
    if (!samePlayerName(bare, name) && !tokenSubset(bare, name)) return null;
    const data = await safe(
      fetchJson(
        `https://en.wikipedia.org/w/api.php?action=parse&prop=text&format=json&formatversion=2&redirects=1&page=${encodeURIComponent(title)}`,
      ),
    );
    const parsed = (
      data as { parse?: { title?: string; text?: string } } | null
    )?.parse;
    const html = parsed?.text ?? "";
    if (!/appearances and goals by club/i.test(html)) return null;
    const bday = /class="bday">(\d{4}-\d{2}-\d{2})/.exec(html)?.[1] ?? null;
    if (born && bday && born !== bday) return null;
    const finalTitle = parsed?.title ?? title;
    return parseCareerTables(
      html,
      `https://en.wikipedia.org/wiki/${encodeURIComponent(finalTitle.replace(/ /g, "_"))}`,
    );
  };
  // The exact-name article (the usual hit, and always the first tried)
  // loads alongside the search instead of after it.
  const [exact, search] = await Promise.all([
    candidate(name),
    safe(
      fetchJson(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=6&srsearch=${encodeURIComponent(`"${name}" footballer`)}`,
      ),
    ),
  ]);
  if (exact) return exact;
  const found = (
    (search as { query?: { search?: Array<{ title?: string }> } } | null)
      ?.query?.search ?? []
  )
    .map((x) => x.title ?? "")
    .filter((t) => t && t !== name && !/list of|season|national .* team|under-\d+/i.test(t));
  for (const title of [...new Set(found)].slice(0, 4)) {
    const career = await candidate(title);
    if (career) return career;
  }
  return null;
}

// A club crest for a career row, cached per club (TheSportsDB badge).
// Reserve sides ("Bryne 2", "Barcelona B") fall back to the parent
// club's crest, which is the badge those sides actually wear.
async function cachedClubBadge(
  ctx: Ctx,
  club: string,
): Promise<string | null> {
  const key = `tsdbbadge_v1_${fnv1a(normName(club))}`;
  const row = await readSnapshotRow(ctx, key);
  if (row) {
    try {
      const cached = JSON.parse(row.payload) as { badge: string | null };
      const ttl = cached.badge ? 30 * 24 * 3600 * 1000 : 2 * 24 * 3600 * 1000;
      if (Date.now() - row.fetchedAt.getTime() < ttl) return cached.badge;
    } catch {
      // refetch below
    }
  }
  const parent = club.replace(/\s+(2|B|II|U\d{2})$/i, "").trim();
  const info =
    (await loadTsdbTeamInfo(club)) ??
    (parent !== club ? await loadTsdbTeamInfo(parent) : null);
  const badge = info?.strBadge ?? null;
  await writeSnapshot(ctx, key, { badge });
  return badge;
}

async function loadPlayerPage(
  ctx: Ctx,
  playerId: string,
  playerName: string,
  teamName = "",
): Promise<PlayerPage> {
  const notFound: PlayerPage = {
    found: false,
    name: playerName,
    team: null,
    teamId: null,
    position: null,
    nationality: null,
    born: null,
    age: null,
    height: null,
    weight: null,
    jersey: null,
    wage: null,
    photo: null,
    photoKind: null,
    banner: null,
    description: null,
    socials: [],
    scorerRace: null,
    career: null,
  };
  const [botolaEntry, saudiEntry] = await Promise.all([
    botolaSquadPlayer(ctx, playerName, teamName),
    saudiSquadPlayer(ctx, playerName, teamName),
  ]);
  let p: TsdbFullPlayer | null = null;
  if (playerId) {
    const data = await safe(
      fetchJson(`${TSDB_BASE}/lookupplayer.php?id=${encodeURIComponent(playerId)}`),
    );
    p = (data as { players?: TsdbFullPlayer[] } | null)?.players?.[0] ?? null;
  }
  if (!p && playerName) {
    // Resolve by name across spelling variants, accepting only an exact
    // same-name hit (or a variant that is itself the stored name, e.g.
    // "Fermín" for "Fermín López"). The old fallback — taking the first
    // fuzzy result — could open a namesake's page ("Pedri" → Pedrinho),
    // so an unmatched name now honestly reports no page.
    let found: TsdbFullPlayer | null = null;
    for (const variant of searchNamesFor(playerName)) {
      const players = (await searchTsdbPlayers(variant)) ?? [];
      found =
        players.find(
          (x) => x.strPlayer && samePlayerName(x.strPlayer, playerName),
        ) ??
        players.find(
          (x) => x.strPlayer && samePlayerName(x.strPlayer, variant),
        ) ??
        null;
      if (found) break;
    }
    p = found as TsdbFullPlayer | null;
    // Search results are thin (no bio/physical data): follow up with the
    // full lookup whenever the hit carries a player id.
    if (p?.idPlayer) {
      const full = await safe(
        fetchJson(`${TSDB_BASE}/lookupplayer.php?id=${p.idPlayer}`),
      );
      const fp =
        (full as { players?: TsdbFullPlayer[] } | null)?.players?.[0] ?? null;
      if (fp?.strPlayer) p = fp;
    }
  }
  if (!p || !p.strPlayer) {
    const [career, goldenRow] = await Promise.all([
      playerName ? loadCareer(playerName, null) : Promise.resolve(null),
      playerName
        ? goldenBootCachedPlayer(ctx, playerName, teamName)
        : Promise.resolve(null),
    ]);
    if (!career && !botolaEntry && !saudiEntry && !goldenRow) return notFound;
    const page: PlayerPage = {
      ...notFound,
      found: true,
      name: playerName,
      team: teamName || goldenRow?.team || null,
      scorerRace:
        !career && !botolaEntry && !saudiEntry && goldenRow
          ? {
              leagueNameAr: goldenRow.leagueNameAr,
              goals: goldenRow.goals,
              factor: goldenRow.factor,
              points: goldenRow.points,
            }
          : null,
      career,
    };
    await Promise.all([
      attachPlayerPhoto(ctx, page, playerName, teamName, null),
      attachCareerCrests(ctx, page),
    ]);
    if (!page.photo && goldenRow?.photo) {
      page.photo = goldenRow.photo;
      page.photoKind = goldenRow.photoKind;
    }
    await applyBotolaPlayer(ctx, page, botolaEntry, teamName);
    await applySaudiPlayer(ctx, page, saudiEntry, teamName);
    return page;
  }
  const born = p.dateBorn ?? null;
  let age: number | null = null;
  if (born) {
    const t = new Date(`${born}T00:00:00Z`).getTime();
    if (Number.isFinite(t)) {
      age = Math.max(
        0,
        Math.floor((Date.now() - t) / (365.25 * 24 * 3600 * 1000)),
      );
    }
  }
  const socials: PlayerPage["socials"] = [];
  const ig = socialUrl(p.strInstagram);
  if (ig) socials.push({ label: "إنستغرام", url: ig });
  const tw = socialUrl(p.strTwitter);
  if (tw) socials.push({ label: "تويتر / X", url: tw });
  const fb = socialUrl(p.strFacebook);
  if (fb) socials.push({ label: "فيسبوك", url: fb });
  const yt = socialUrl(p.strYoutube);
  if (yt) socials.push({ label: "يوتيوب", url: yt });
  const desc = (p.strDescriptionEN ?? "").trim();
  const page: PlayerPage = {
    found: true,
    name: p.strPlayer,
    team: p.strTeam ?? null,
    teamId: p.idTeam ?? null,
    position: p.strPosition ?? null,
    nationality: p.strNationality ?? null,
    born,
    age,
    height: p.strHeight ?? null,
    weight: p.strWeight ?? null,
    jersey: p.strNumber ?? null,
    wage: p.strWage ?? null,
    photo: null,
    photoKind: null,
    // Banners were press/suit imagery; the page now leads with the
    // current-kit circular portrait only.
    banner: null,
    description: desc ? desc.slice(0, 1200) : null,
    socials,
    scorerRace: null,
    career: null,
  };
  // Career tables and the kit portrait are independent sources.
  const careerPromise = loadCareer(playerName || p.strPlayer, born).then((c) => {
    page.career = c;
  });
  await attachPlayerPhoto(
    ctx,
    page,
    playerName || p.strPlayer,
    teamName || p.strTeam || "",
    // His own TheSportsDB cutout only when that source still places him
    // at the club he was opened from — a transferred player's stale
    // cutout is last season's shirt.
    !teamName ||
      (p.strTeam != null &&
        (normName(p.strTeam) === normName(teamName) ||
          tokenSubset(p.strTeam, teamName)))
      ? (p.strCutout ?? null)
      : null,
  );
  await careerPromise;
  await attachCareerCrests(ctx, page);
  await applyBotolaPlayer(ctx, page, botolaEntry, teamName);
  await applySaudiPlayer(ctx, page, saudiEntry, teamName);
  return page;
}

// This season's kit portrait for a player page: the Premier League's
// official portrait when his club is in that feed, otherwise his
// TheSportsDB cutout at his current club. Never a press thumb, a suit
// or an old shirt; the bytes are owned in ctx.blobs before returning.
async function attachPlayerPhoto(
  ctx: Ctx,
  page: PlayerPage,
  name: string,
  teamName: string,
  ownCutout: string | null,
): Promise<void> {
  let hit: PhotoHit | null = null;
  if (teamName) {
    const plHit = matchPlPlayer(
      plPlayersFor(await loadPremierLeague(ctx), teamName),
      name,
    );
    if (plHit && (await ownImage(ctx, plHit.photo))) {
      hit = { url: plHit.photo, kind: "portrait" };
    }
  }
  if (!hit && teamName) {
    const info = await loadTsdbTeamInfo(teamName);
    hit = await cachedPlayerPhoto(ctx, name, teamName, info?.idTeam ?? null);
  }
  if (!hit && ownCutout) hit = { url: ownCutout, kind: "cutout" };
  if (!hit) return;
  const owned = await ownImage(ctx, hit.url);
  if (!owned) return;
  page.photo = owned;
  page.photoKind = hit.kind;
}

// Senior national-team assists. The career table publishes matches and
// goals only, so assists come from ESPN's core statistics log: every
// senior international competition-season it holds for the player
// (friendlies, World Cup and qualifiers, continental cup and qualifiers,
// Nations League), youth and club rows excluded. Accepted only when
// ESPN's own matches cover at least 80% of the career table's total and
// neither its matches nor its goals exceed it — verified 2026-12-13:
// Mbappé 107 of 108 matches, 67 goals, 30 assists; Haaland 56 of 61,
// 64 goals, 7 assists (ESPN holds no Euro 2024 qualifying stats).
// Otherwise the column keeps its dash. Cached per player for three days.
const NATIONAL_LEAGUE =
  /^(fifa\.friendly|fifa\.world$|fifa\.worldq\.|fifa\.confederations|uefa\.euro$|uefa\.euroq|uefa\.nations|caf\.nations|conmebol\.america|afc\.asian|concacaf\.(gold|nations))/;

async function loadNationalAssists(
  ctx: Ctx,
  page: PlayerPage,
): Promise<number | null> {
  const career = page.career;
  if (!career?.nationalTeam || career.nationalApps == null) return null;
  // ESPN's log sums every senior international together, so it cannot
  // be split between two countries; a switched player keeps the dash.
  if (career.nationalTeams.length > 1) return null;
  const espnId = await resolveEspnAthleteId(page.name, page.team ?? "", "");
  if (!espnId) return null;
  const key = `natassists_v1_${espnId}`;
  let totals: { apps: number; goals: number; assists: number } | null = null;
  const row = await readSnapshotRow(ctx, key);
  if (row && Date.now() - row.fetchedAt.getTime() < 3 * 24 * 3600 * 1000) {
    try {
      totals = JSON.parse(row.payload) as typeof totals;
    } catch {
      // refetch below
    }
  }
  if (!totals) {
    const log = await safe(
      fetchJson(`${ESPN_CORE}/athletes/${espnId}/statisticslog?limit=200`),
    );
    const entries =
      (
        log as {
          entries?: Array<{
            statistics?: Array<{
              type?: string;
              league?: { $ref?: string };
              statistics?: { $ref?: string };
            }>;
          }>;
        } | null
      )?.entries ?? [];
    const refs: string[] = [];
    for (const e of entries) {
      for (const st of e.statistics ?? []) {
        if (st.type !== "total" || !st.statistics?.$ref) continue;
        const league = /\/leagues\/([^/?]+)/.exec(st.league?.$ref ?? "")?.[1] ?? "";
        if (NATIONAL_LEAGUE.test(league) && !/\.u\d/.test(league)) {
          refs.push(st.statistics.$ref.replace(/^http:/, "https:"));
        }
      }
    }
    if (refs.length === 0) return null;
    const parts = await Promise.all(
      refs.map(async (ref) => {
        const data = await safe(fetchJson(ref));
        const vals: Record<string, number> = {};
        const cats =
          (
            data as {
              splits?: {
                categories?: Array<{
                  stats?: Array<{ name?: string; value?: number }>;
                }>;
              };
            } | null
          )?.splits?.categories ?? [];
        for (const c of cats) {
          for (const x of c.stats ?? []) {
            if (x.name && typeof x.value === "number") vals[x.name] = x.value;
          }
        }
        return vals;
      }),
    );
    totals = {
      apps: parts.reduce((n, v) => n + (v.appearances ?? 0), 0),
      goals: parts.reduce((n, v) => n + (v.totalGoals ?? 0), 0),
      assists: parts.reduce((n, v) => n + (v.goalAssists ?? 0), 0),
    };
    if (totals.apps > 0) await writeSnapshot(ctx, key, totals);
  }
  if (
    totals.apps <= 0 ||
    totals.apps > career.nationalApps ||
    totals.apps < career.nationalApps * 0.8 ||
    (career.nationalGoals != null && totals.goals > career.nationalGoals)
  ) {
    return null;
  }
  return totals.assists;
}

async function attachCareerCrests(ctx: Ctx, page: PlayerPage): Promise<void> {
  if (!page.career) return;
  const clubs = [...new Set(page.career.seasons.map((x) => x.club))];
  const badges = new Map<string, string | null>();
  const badgesPromise = Promise.all(
    clubs.map(async (club) => badges.set(club, await cachedClubBadge(ctx, club))),
  );
  // The senior national teams close the career list, so their badges
  // are fetched the same way as a club crest, in the same parallel pass.
  const nationalBadges = new Map<string, string | null>();
  const nationalFlags = new Map<string, string>();
  const careerNationalTeams = page.career.nationalTeams;
  const nationalBadgePromise = (async () => {
    // The current national-team list first — its flags are already
    // owned, and Morocco's is the same picture the choices, the
    // search and the team page show. The club-badge source only
    // answers for a country that list does not name the same way.
    const teams = (await safe(loadNationalTeams(ctx))) ?? [];
    const byName = new Map(
      teams.flatMap((t) => (t.logo ? [[normName(t.name), t.logo] as const] : [])),
    );
    await Promise.all(
      careerNationalTeams.map(async (x) => {
        const flag = byName.get(normName(x.team));
        if (flag) nationalFlags.set(x.team, flag);
        else nationalBadges.set(x.team, await cachedClubBadge(ctx, x.team));
      }),
    );
  })();
  const nationalAssistsPromise = safe(loadNationalAssists(ctx, page));
  // Competition badges: the parser left a slug in each logo field;
  // swap every slug for its owned badge URL, or null when the source
  // has no real badge for it.
  const slugs = [
    ...new Set(
      page.career.seasons.flatMap((x) => [
        x.divisionLogo,
        ...x.competitions.map((c) => c.logo),
      ]),
    ),
  ].filter((x): x is string => !!x);
  const compLogos = new Map<string, string | null>();
  await Promise.all([
    badgesPromise,
    ...slugs.map(async (slug) =>
      compLogos.set(slug, await cachedCompetitionLogo(ctx, slug)),
    ),
  ]);
  await nationalBadgePromise;
  const imgMap = await ownImages(ctx, [
    ...badges.values(),
    ...compLogos.values(),
    ...nationalBadges.values(),
  ]);
  for (const x of page.career.nationalTeams) {
    const badge = nationalBadges.get(x.team) ?? null;
    x.logo =
      nationalFlags.get(x.team) ??
      (badge ? (imgMap.get(badge) ?? null) : null);
  }
  page.career.nationalLogo =
    page.career.nationalTeams[page.career.nationalTeams.length - 1]?.logo ??
    null;
  page.career.nationalAssists = (await nationalAssistsPromise) ?? null;
  const ownedBadge = (slug: string | null) => {
    const url = slug ? (compLogos.get(slug) ?? null) : null;
    return url ? (imgMap.get(url) ?? null) : null;
  };
  for (const season of page.career.seasons) {
    const badge = badges.get(season.club) ?? null;
    season.clubLogo = badge ? (imgMap.get(badge) ?? null) : null;
    season.divisionLogo = ownedBadge(season.divisionLogo);
    for (const c of season.competitions) c.logo = ownedBadge(c.logo);
  }
}

// ---------------------------------------------------------------------------
// Player season statistics and recent matches (ESPN core API)
//
// Verified live 2026-12-13: /v2/sports/soccer/leagues/eng.1/athletes/
// 253989/seasons lists his seasons, .../seasons/2026/types/1/athletes/
// 253989/statistics returns the real season numbers (15 appearances,
// 13 goals, 1340 minutes, shots, passes, touches, duels, tackles,
// cards…), and .../athletes/253989/eventlog lists the matches he played
// this season across competitions. No heatmap, shot map or xG exists in
// this or any other free source, so none is invented.
// ---------------------------------------------------------------------------

const ESPN_CORE = "https://sports.core.api.espn.com/v2/sports/soccer";

const SEASON_STAT_FIELDS = [
  "appearances", "starts", "minutes", "subIns", "totalGoals",
  "goalAssists", "totalShots", "shotsOnTarget", "shotsOffTarget",
  "shotPct", "headedGoals", "penaltyKickGoals", "penaltyKickShots",
  "bigChanceMissed", "bigChanceCreated", "shotAssists", "totalPasses",
  "accuratePasses", "passPct", "totalCrosses", "accurateCrosses",
  "totalLongBalls", "accurateLongBalls", "touches", "touchesInOppBox",
  "duels", "duelsWon", "foulsSuffered", "offsides", "totalTackles",
  "effectiveTackles", "interceptions", "totalClearance", "recoveries",
  "cleanSheet", "goalsConceded", "saves", "foulsCommitted",
  "yellowCards", "redCards", "ownGoals", "progressiveCarries",
] as const;

async function resolveEspnAthleteId(
  name: string,
  teamName: string,
  leagueId: string,
): Promise<string | null> {
  const data = await safe(
    fetchJson(
      `${ESPN_BASE}/common/v3/search?query=${encodeURIComponent(name)}&limit=8&type=player&sport=soccer`,
    ),
  );
  const items =
    (
      data as {
        items?: Array<{
          id?: string;
          displayName?: string;
          league?: string;
          teamRelationships?: Array<{
            displayName?: string;
            core?: { displayName?: string };
          }>;
        }>;
      } | null
    )?.items ?? [];
  const exact = items.filter(
    (i) => i.id && i.displayName && samePlayerName(i.displayName, name),
  );
  if (exact.length === 0) return null;
  const byLeague = exact.find((i) => i.league === leagueId);
  if (byLeague?.id) return byLeague.id;
  if (teamName) {
    const byTeam = exact.find((i) =>
      (i.teamRelationships ?? []).some((t) => {
        const club = t.core?.displayName ?? t.displayName ?? "";
        return club && (normName(club) === normName(teamName) || tokenSubset(club, teamName));
      }),
    );
    if (byTeam?.id) return byTeam.id;
  }
  // A namesake is worse than no stats.
  return exact.length === 1 ? (exact[0]?.id ?? null) : null;
}

function seasonRating(stats: Record<string, number>): number | null {
  const apps = stats.appearances ?? 0;
  if (apps <= 0) return null;
  const g = (k: string) => stats[k] ?? 0;
  const total =
    g("totalGoals") * 1.1 +
    g("goalAssists") * 0.7 +
    g("shotsOnTarget") * 0.12 +
    g("totalShots") * 0.04 +
    g("saves") * 0.18 +
    g("foulsSuffered") * 0.04 +
    g("cleanSheet") * 0.2 -
    g("goalsConceded") * 0.1 -
    g("ownGoals") * 1.0 -
    g("yellowCards") * 0.3 -
    g("redCards") * 1.2 -
    g("foulsCommitted") * 0.05 -
    g("offsides") * 0.08;
  return Math.round(Math.min(10, Math.max(4, 6.5 + total / apps)) * 100) / 100;
}

const MATCH_COMPETITION_AR: Record<string, string> = {
  "uefa.nations": "دوري الأمم الأوروبية",
  "uefa.europa": "الدوري الأوروبي",
  "uefa.europa.conf": "دوري المؤتمر الأوروبي",
  "eng.fa": "كأس إنجلترا",
  "eng.league_cup": "كأس رابطة الأندية الإنجليزية",
  "esp.copa_del_rey": "كأس ملك إسبانيا",
  "esp.super_cup": "كأس السوبر الإسباني",
  "ita.coppa_italia": "كأس إيطاليا",
  "ger.dfb_pokal": "كأس ألمانيا",
  "fra.coupe_de_france": "كأس فرنسا",
  "fifa.world": "كأس العالم",
  "fifa.worldq.uefa": "تصفيات كأس العالم",
  "fifa.friendly": "مباراة ودية دولية",
  "caf.nations": "كأس أفريقيا",
  "caf.nations_qual": "تصفيات كأس أفريقيا",
  "uefa.euro": "كأس أوروبا",
  "uefa.euroq": "تصفيات كأس أوروبا",
  "conmebol.america": "كوبا أمريكا",
  "afc.asian.cup": "كأس آسيا",
  "concacaf.gold": "الكأس الذهبية",
  "concacaf.nations.league": "دوري أمم الكونكاكاف",
};

// A competition's Arabic name when the app knows it, the source's own
// name otherwise. Every confederation's World Cup qualifying is the
// same competition to a fan, whatever slug ESPN files it under.
function competitionNameAr(slug: string, sourceName?: string): string {
  if (slug.startsWith("fifa.worldq")) return "تصفيات كأس العالم";
  return MATCH_COMPETITION_AR[slug] ?? sourceName ?? slug;
}

async function loadPlayerMatches(
  ctx: Ctx,
  slug: string,
  espnId: string,
): Promise<PlayerStats["matches"]> {
  const log = await safe(
    fetchJson(`${ESPN_CORE}/leagues/${slug}/athletes/${espnId}/eventlog`),
  );
  const items =
    (
      log as {
        events?: {
          items?: Array<{ event?: { $ref?: string }; played?: boolean }>;
        };
      } | null
    )?.events?.items ?? [];
  const refs = items
    .filter((i) => i.played !== false)
    .map((i) => /\/leagues\/([^/]+)\/events\/(\d+)/.exec(i.event?.$ref ?? ""))
    .filter((m): m is RegExpExecArray => m != null)
    .slice(-10);
  const matches = await Promise.all(
    refs.map(async (m): Promise<PlayerStats["matches"][number] | null> => {
      const compSlug = m[1] ?? slug;
      const eventId = m[2] ?? "";
      const data = await safe(
        fetchJson(
          `${ESPN_BASE}/site/v2/sports/soccer/${compSlug}/summary?event=${eventId}`,
        ),
      );
      const root = data as {
        header?: {
          season?: { name?: string };
          league?: { logos?: Array<{ href?: string }> };
          competitions?: Array<{
            date?: string;
            status?: { type?: { state?: string } };
            competitors?: Array<{
              homeAway?: string;
              score?: string;
              team?: {
                displayName?: string;
                logos?: Array<{ href?: string }>;
              };
            }>;
          }>;
        };
        rosters?: EspnRosterSide[];
      } | null;
      const comp = root?.header?.competitions?.[0];
      const home = comp?.competitors?.find((c) => c.homeAway === "home");
      const away = comp?.competitors?.find((c) => c.homeAway === "away");
      if (!comp?.date || !home?.team?.displayName || !away?.team?.displayName) {
        return null;
      }
      const score = (v: string | undefined) => {
        const n = v != null && v !== "" ? Number(v) : NaN;
        return Number.isFinite(n) ? n : null;
      };
      const homeScore = score(home.score);
      const awayScore = score(away.score);
      const rawState = comp.status?.type?.state;
      const state: PlayerStats["matches"][number]["state"] =
        rawState === "in" ? "in" : rawState === "pre" ? "pre" : "post";
      // Both squads, home first then away, starters before substitutes:
      // the same order the match page awards man of the match in, so a
      // tied rating never crowns a different player here.
      const parsed = (root?.rosters ?? [])
        .map((r) => parseEspnRosterSide(r, "official"))
        .filter((s): s is LineupSide => s != null);
      const sides = [
        ...parsed.filter((s) => s.homeAway === "home"),
        ...parsed.filter((s) => s.homeAway !== "home"),
      ];
      let mine: LineupPlayerT | null = null;
      let starter = false;
      let isHome = true;
      for (const side of sides) {
        const start = side.starters.find((x) => x.espnId === espnId);
        const sub = side.subs.find((x) => x.espnId === espnId);
        if (start ?? sub) {
          mine = start ?? sub ?? null;
          starter = start != null;
          isHome = side.homeAway === "home";
          break;
        }
      }
      if (!mine) return null;
      const rating = calculatedRating(
        mine,
        starter,
        isHome ? homeScore : awayScore,
        isHome ? awayScore : homeScore,
      );
      // Man of the match only once the match is finished, and only the
      // single highest calculated rating across both squads.
      let motm = false;
      if (state === "post" && rating != null) {
        let best: { espnId: string | null; rating: number } | null = null;
        for (const side of sides) {
          const sideHome = side.homeAway === "home";
          for (const [players, isStarter] of [
            [side.starters, true],
            [side.subs, false],
          ] as const) {
            for (const p of players) {
              const r = calculatedRating(
                p,
                isStarter,
                sideHome ? homeScore : awayScore,
                sideHome ? awayScore : homeScore,
              );
              if (r != null && (!best || r > best.rating)) {
                best = { espnId: p.espnId, rating: r };
              }
            }
          }
        }
        motm = best?.espnId === espnId;
      }
      const summaryLogo = root?.header?.league?.logos?.[0]?.href ?? null;
      // ESPN's grey default mark is not a competition badge; the cached
      // per-competition badge fills in when the summary carries none.
      const leagueLogo =
        summaryLogo && !/default/i.test(summaryLogo)
          ? summaryLogo
          : await cachedCompetitionLogo(ctx, compSlug);
      return {
        id: eventId,
        competition:
          LEAGUES.find((l) => l.id === compSlug)?.nameAr ??
          MATCH_COMPETITION_AR[compSlug] ??
          root?.header?.season?.name ??
          compSlug,
        competitionId: compSlug,
        competitionLogo: leagueLogo,
        dateUtc: comp.date,
        state,
        homeName: home.team.displayName,
        awayName: away.team.displayName,
        homeLogo: home.team.logos?.[0]?.href ?? null,
        awayLogo: away.team.logos?.[0]?.href ?? null,
        homeScore,
        awayScore,
        starter,
        goals: mine.goals,
        assists: mine.assists,
        shots: mine.shots,
        yellow: mine.yellow,
        red: mine.red,
        rating,
        motm,
      };
    }),
  );
  const out = matches
    .filter((m): m is PlayerStats["matches"][number] => m != null)
    .sort((a, b) => b.dateUtc.localeCompare(a.dateUtc));
  const imgMap = await ownImages(
    ctx,
    out.flatMap((m) => [m.competitionLogo, m.homeLogo, m.awayLogo]),
  );
  for (const m of out) {
    m.competitionLogo = ownedOnly(imgMap, m.competitionLogo);
    m.homeLogo = ownedOnly(imgMap, m.homeLogo);
    m.awayLogo = ownedOnly(imgMap, m.awayLogo);
  }
  return out;
}

async function loadPlayerStats(
  ctx: Ctx,
  args: { playerName: string; teamName: string; leagueId: string; espnId: string },
): Promise<PlayerStats> {
  const espnId =
    args.espnId ||
    (await resolveEspnAthleteId(args.playerName, args.teamName, args.leagueId));
  if (!espnId) return { found: false, competitions: [], matches: [] };
  const ordered = [
    ...LEAGUES.filter((l) => l.id === args.leagueId && l.espn),
    ...LEAGUES.filter((l) => l.id !== args.leagueId && l.espn),
  ];
  // Every competition in parallel, and the recent matches alongside:
  // sequentially this took about nine seconds on first open.
  const matchSlugEarly = ordered[0]?.espn;
  const matchesPromise = matchSlugEarly
    ? loadPlayerMatches(ctx, matchSlugEarly, espnId)
    : Promise.resolve([]);
  const competitionResults = await Promise.all(
    ordered.map(async (lg) => {
    const seasonsData = await safe(
      fetchJson(`${ESPN_CORE}/leagues/${lg.espn}/athletes/${espnId}/seasons`),
    );
    const years = (
      (seasonsData as { items?: Array<{ $ref?: string }> } | null)?.items ?? []
    )
      .map((i) => Number(/\/seasons\/(\d+)/.exec(i.$ref ?? "")?.[1]))
      .filter((y) => Number.isFinite(y) && y > 1990)
      .sort((a, b) => b - a)
      .slice(0, 6);
    if (years.length === 0) return null;
    const seasons = await Promise.all(
      years.map(async (year) => {
        const data = await safe(
          fetchJson(
            `${ESPN_CORE}/leagues/${lg.espn}/seasons/${year}/types/1/athletes/${espnId}/statistics`,
          ),
        );
        const stats: Record<string, number> = {};
        const categories =
          (
            data as {
              splits?: {
                categories?: Array<{
                  stats?: Array<{ name?: string; value?: number }>;
                }>;
              };
            } | null
          )?.splits?.categories ?? [];
        for (const c of categories) {
          for (const st of c.stats ?? []) {
            if (
              st.name &&
              typeof st.value === "number" &&
              (SEASON_STAT_FIELDS as readonly string[]).includes(st.name)
            ) {
              stats[st.name] = st.value;
            }
          }
        }
        return {
          year,
          label: `${year}/${year + 1}`,
          rating: seasonRating(stats),
          stats,
        };
      }),
    );
    const played = seasons.filter((x) => (x.stats.appearances ?? 0) > 0);
    return played.length > 0
      ? {
          leagueId: lg.id,
          leagueNameAr: lg.nameAr,
          leagueLogo: await cachedCompetitionLogo(ctx, lg.espn ?? lg.id),
          seasons: played,
        }
      : null;
    }),
  );
  const competitions = competitionResults.filter(
    (c): c is NonNullable<typeof c> => c != null,
  );
  const badgeMap = await ownImages(
    ctx,
    competitions.map((c) => c.leagueLogo),
  );
  for (const c of competitions) {
    c.leagueLogo = ownedOnly(badgeMap, c.leagueLogo);
  }
  const matches = await matchesPromise;
  return {
    found: competitions.length > 0 || matches.length > 0,
    competitions,
    matches,
  };
}

// ---------------------------------------------------------------------------
// Refresh: fetch every source, merge, store one snapshot
// ---------------------------------------------------------------------------

interface LeagueResult {
  logo: string | null;
  matches: Match[];
  standings: StandingRow[];
  scorers: ScorerRow[];
  playmakers: z.infer<typeof playmakerRow>[];
  news: NewsItem[];
}

async function loadEspnLeague(
  lg: LeagueDef,
  dayStamps: string[],
): Promise<LeagueResult> {
  const slug = lg.espn ?? "";
  const [boards, standingsData, statsData, newsData] = await Promise.all([
    Promise.all(
      dayStamps.map((ds) =>
        safe(
          fetchJson(
            `${ESPN_BASE}/site/v2/sports/soccer/${slug}/scoreboard?dates=${ds}`,
          ),
        ),
      ),
    ),
    safe(fetchJson(`${ESPN_BASE}/v2/sports/soccer/${slug}/standings`)),
    safe(fetchJson(`${ESPN_BASE}/site/v2/sports/soccer/${slug}/statistics`)),
    safe(
      fetchJson(`${ESPN_BASE}/site/v2/sports/soccer/${slug}/news?limit=6`),
    ),
  ]);
  let logo: string | null = null;
  const matches: Match[] = [];
  const seen = new Set<string>();
  for (const b of boards) {
    const board = b as EspnScoreboard | null;
    if (!board) continue;
    logo = logo ?? board.leagues?.[0]?.logos?.[0]?.href ?? null;
    for (const e of board.events ?? []) {
      const m = parseEspnMatch(lg.id, e);
      if (m && !seen.has(m.id)) {
        seen.add(m.id);
        matches.push(m);
      }
    }
  }
  return {
    logo,
    matches,
    standings: standingsData ? parseEspnStandings(standingsData) : [],
    scorers: statsData ? parseEspnScorers(statsData) : [],
    playmakers: statsData ? parseEspnPlaymakers(statsData) : [],
    news: newsData ? parseEspnNews(lg.id, newsData) : [],
  };
}

async function loadTsdbLeague(lg: LeagueDef, now: Date): Promise<LeagueResult> {
  const id = lg.tsdb ?? "";
  const season = tsdbSeason(now);
  // The league's own badge (lookupleague) so Botola gets a real logo like
  // the ESPN leagues do.
  const leagueInfo = await safe(
    fetchJson(`${TSDB_BASE}/lookupleague.php?id=${id}`),
  );
  const leagueLogo =
    (leagueInfo as { leagues?: Array<{ strBadge?: string | null }> } | null)
      ?.leagues?.[0]?.strBadge ?? null;
  // Every round of the season (Botola Pro: 16 teams, 30 rounds). This one
  // source yields the full fixture/result list AND the full standings,
  // which the free lookuptable truncates to 5 rows.
  const roundData = await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      safe(
        fetchJson(
          `${TSDB_BASE}/eventsround.php?id=${id}&r=${i + 1}&s=${season}`,
        ),
      ),
    ),
  );
  const events: TsdbEvent[] = [];
  const seenEvents = new Set<string>();
  for (const data of roundData) {
    const root = data as { events?: TsdbEvent[] } | null;
    for (const e of root?.events ?? []) {
      const key = e.idEvent ?? `${e.dateEvent}-${e.strHomeTeam}-${e.strAwayTeam}`;
      if (seenEvents.has(key)) continue;
      seenEvents.add(key);
      events.push(e);
    }
  }

  const badgeByTeam = new Map<string, string>();
  for (const e of events) {
    if (e.strHomeTeam && e.strHomeTeamBadge) {
      badgeByTeam.set(e.strHomeTeam, e.strHomeTeamBadge);
    }
    if (e.strAwayTeam && e.strAwayTeamBadge) {
      badgeByTeam.set(e.strAwayTeam, e.strAwayTeamBadge);
    }
  }

  let standings = computeTable(events);
  if (standings.length === 0) {
    const table = await safe(
      fetchJson(`${TSDB_BASE}/lookuptable.php?l=${id}&s=${season}`),
    );
    if (table) standings = parseTsdbTable(table, badgeByTeam);
  }

  const allMatches: Match[] = [];
  const seenMatches = new Set<string>();
  for (const e of events) {
    const m = parseTsdbMatch(e, now);
    if (m && !seenMatches.has(m.id)) {
      seenMatches.add(m.id);
      allMatches.push(m);
    }
  }
  allMatches.sort((a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc));
  // Keep a calendar window around today; fall back to the nearest matches
  // when the season is paused so the tab never renders empty.
  const lo = now.getTime() - 14 * 24 * 3600 * 1000;
  const hi = now.getTime() + 21 * 24 * 3600 * 1000;
  let matches = allMatches.filter((m) => {
    const t = new Date(m.kickoffUtc).getTime();
    return t >= lo && t <= hi;
  });
  if (matches.length === 0 && allMatches.length > 0) {
    matches = [...allMatches]
      .sort(
        (a, b) =>
          Math.abs(new Date(a.kickoffUtc).getTime() - now.getTime()) -
          Math.abs(new Date(b.kickoffUtc).getTime() - now.getTime()),
      )
      .slice(0, 30)
      .sort((a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc));
  }

  return { logo: leagueLogo, matches, standings, scorers: [], playmakers: [], news: [] };
}

// ESPN's standings feed carries no recent-form string, so derive each
// team's last-5 (oldest → newest) from the finished matches already in
// the snapshot window. Teams without a finished match in the window keep
// a null form and the UI shows a dash.
function computeFormFromMatches(
  rows: StandingRow[],
  matches: Match[],
  leagueId: string,
): void {
  const finished = matches
    .filter((m) => m.leagueId === leagueId && m.state === "post")
    .sort((a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc));
  if (finished.length === 0) return;
  const byTeam = new Map<string, string[]>();
  for (const m of finished) {
    if (m.home.score == null || m.away.score == null) continue;
    const push = (team: string, r: string) => {
      const arr = byTeam.get(team);
      if (arr) arr.push(r);
      else byTeam.set(team, [r]);
    };
    if (m.home.score > m.away.score) {
      push(m.home.name, "W");
      push(m.away.name, "L");
    } else if (m.home.score < m.away.score) {
      push(m.home.name, "L");
      push(m.away.name, "W");
    } else {
      push(m.home.name, "D");
      push(m.away.name, "D");
    }
  }
  for (const row of rows) {
    if (row.form) continue;
    const arr = byTeam.get(row.team);
    if (arr && arr.length > 0) row.form = arr.slice(-5).join("");
  }
}

// This season's kit portrait for every scorer / playmaker row. ESPN's
// statistics feed carries no photo at all. Premier League players take
// the league's official current-season portrait (matched inside their
// own club); Saudi players take their club's current squad portrait
// (TheSportsDB still has Lacazette in a Lyon shirt); everyone else goes
// through the cached TheSportsDB per-player search, which now accepts
// only a transparent cutout at the
// player's current club. The Wikipedia fallback this used to have is
// gone: it supplied suits, costumes and old shirts, exactly what the
// user rejected, and UEFA's own official headshots cannot be used
// either (comp.uefa.com answers, but img.uefa.com times out from here,
// verified 2026-12-13, so the bytes could never be owned). A player no
// free source has a current-kit portrait for keeps null and the UI
// shows his initials.
async function fillLeaderPhotos(ctx: Ctx, payload: Payload): Promise<void> {
  type Row = {
    player: string;
    team: string;
    photo: string | null;
    photoKind: PhotoKindT;
  };
  const byPlayer = new Map<string, Row[]>();
  for (const rows of [
    ...Object.values(payload.scorers),
    ...Object.values(payload.playmakers),
  ]) {
    for (const r of rows) {
      if (!r.player) continue;
      const key = `${normName(r.team)}|${normName(r.player)}`;
      const arr = byPlayer.get(key);
      if (arr) arr.push(r);
      else byPlayer.set(key, [r]);
    }
  }
  if (byPlayer.size === 0) return;
  const pl = await safe(loadPremierLeague(ctx));
  const entries = [...byPlayer.values()];
  const BATCH = 8;
  for (let i = 0; i < entries.length; i += BATCH) {
    await Promise.all(
      entries.slice(i, i + BATCH).map(async (rows) => {
        const first = rows[0];
        if (!first) return;
        let hit: PhotoHit | null = null;
        const saudiSquad = SAUDI_365_BY_NAME[normName(first.team)]
          ? await loadSaudiSquad(ctx, first.team)
          : [];
        if (saudiSquad.length > 0) {
          const entry = saudiSquadEntry(saudiSquad, first.player);
          hit = entry?.photo
            ? { url: entry.photo, kind: "saudi" }
            : await saudiFallbackPhoto(ctx, first.team, first.player);
        } else {
          const plHit = matchPlPlayer(plPlayersFor(pl, first.team), first.player);
          // A few new signings have no league portrait yet (the CDN file
          // answers 403, verified Thierno Barry): only take it when the
          // bytes actually download, else fall through to the current-club
          // cutout below.
          if (plHit && (await ownImage(ctx, plHit.photo))) {
            hit = { url: plHit.photo, kind: "portrait" };
          }
          if (!hit && first.team) {
            // No club-id resolution here: the player search result
            // carries its club name and sameClubName checks it, which
            // is both faster (dozens of club searches per refresh were
            // what the free key throttled) and immune to a poisoned
            // cached club id.
            hit = await cachedPlayerPhoto(ctx, first.player, first.team, null);
          }
        }
        if (hit) {
          for (const r of rows) {
            r.photo = hit.url;
            r.photoKind = hit.kind;
          }
        }
      }),
    );
  }
  // Other leagues only, the same stage as their squads: a scorer or
  // playmaker still showing initials takes his own club's current
  // squad portrait, one cached bulk request per club and every club
  // in parallel. The big five, the Botola and Saudi Arabia keep the
  // leaders they already had.
  const groups = new Map<
    string,
    { leagueId: string; team: string; rows: Row[] }
  >();
  for (const [leagueId, rows] of [
    ...Object.entries(payload.scorers),
    ...Object.entries(payload.playmakers),
  ]) {
    if (!OTHER_365[leagueId]) continue;
    for (const r of rows) {
      if (r.photo || !r.team) continue;
      const key = `${leagueId}|${normName(r.team)}`;
      const group = groups.get(key) ?? { leagueId, team: r.team, rows: [] };
      group.rows.push(r);
      groups.set(key, group);
    }
  }
  await Promise.all(
    [...groups.values()].map(async (group) => {
      const targets: PhotoTarget[] = group.rows.map((r) => ({
        name: r.player,
        jersey: null,
        photo: null,
        cutout: false,
        photoKind: null,
      }));
      await applyPhotoPool(
        ctx,
        targets,
        await load365SquadPhotos(ctx, group.leagueId, group.team),
      );
      targets.forEach((target, i) => {
        const row = group.rows[i];
        if (row && target.photo) {
          row.photo = target.photo;
          row.photoKind = target.photoKind;
        }
      });
    }),
  );
}

// The Botola's real badge, owned in ctx.blobs and held in its own row.
// One failed lookupleague during a refresh used to blank the Moroccan
// league's picture everywhere until the next refresh (seen
// 2026-12-13: the source still published the badge, the snapshot had
// simply lost it), so a snapshot missing it is repaired on read and a
// refresh never drops a league badge it already had.
async function botolaLogo(ctx: Ctx): Promise<string | null> {
  const key = "botola_logo_v1";
  const row = await readSnapshotRow(ctx, key);
  if (row) {
    try {
      const cached = JSON.parse(row.payload) as { logo: string | null };
      const ttl = cached.logo ? 30 * 24 * 3600 * 1000 : 15 * 60 * 1000;
      if (Date.now() - row.fetchedAt.getTime() < ttl) return cached.logo;
    } catch {
      // refetch below
    }
  }
  const info = await safe(
    fetchJson(`${TSDB_BASE}/lookupleague.php?id=4520`),
  );
  const badge =
    (info as { leagues?: Array<{ strBadge?: string | null }> } | null)
      ?.leagues?.[0]?.strBadge ?? null;
  const logo = badge ? await ownImage(ctx, badge) : null;
  await writeSnapshot(ctx, key, { logo });
  return logo;
}

async function repairBotolaLogo(ctx: Ctx, payload: Payload): Promise<void> {
  const botola = payload.leagues.find((l) => l.id === "botola");
  if (botola && !botola.logo) botola.logo = await botolaLogo(ctx);
}

async function doRefresh(ctx: Ctx): Promise<{ payload: Payload; asOf: Date }> {
  const now = new Date();
  const dayStamps = DAY_OFFSETS.map((off) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() + off);
    return d.toISOString().slice(0, 10).replace(/-/g, "");
  });

  const results = await Promise.all(
    LEAGUES.map((lg) =>
      lg.espn ? loadEspnLeague(lg, dayStamps) : loadTsdbLeague(lg, now),
    ),
  );

  // The badges the stored snapshot already owns, so one failed league
  // lookup never blanks a picture the app was showing.
  const previousLogos = new Map<string, string>();
  const previousRow = await readSnapshotRow(ctx, SNAPSHOT_KEY);
  if (previousRow) {
    try {
      for (const l of payloadSchema.parse(JSON.parse(previousRow.payload))
        .leagues) {
        if (l.logo) previousLogos.set(l.id, l.logo);
      }
    } catch {
      // a stored copy that no longer parses carries nothing over
    }
  }

  const payload: Payload = {
    leagues: [],
    matches: [],
    standings: {},
    scorers: {},
    playmakers: {},
    news: [],
  };
  LEAGUES.forEach((lg, i) => {
    const r = results[i];
    if (!r) return;
    payload.leagues.push({
      id: lg.id,
      nameAr: lg.nameAr,
      nameEn: lg.nameEn,
      logo: r.logo ?? previousLogos.get(lg.id) ?? null,
    });
    payload.matches.push(...r.matches);
    if (r.standings.length > 0) payload.standings[lg.id] = r.standings;
    if (r.scorers.length > 0) payload.scorers[lg.id] = r.scorers;
    if (r.playmakers.length > 0) payload.playmakers[lg.id] = r.playmakers;
    payload.news.push(...r.news);
  });
  // Multi-source news in three languages (publisher RSS + Google News
  // aggregation), merged with ESPN's league news and deduped by URL.
  // ESPN repeats the same article in several leagues' feeds (same id,
  // same URL): duplicates must go, because the client keys news cards
  // by article id and duplicate keys leave stale cards mounted when
  // the list is filtered.
  const seenNewsUrls = new Set<string>();
  payload.news = payload.news.filter((n) => {
    if (seenNewsUrls.has(n.url)) return false;
    seenNewsUrls.add(n.url);
    return true;
  });
  const rssNews = await loadRssNews();
  for (const n of rssNews) {
    if (seenNewsUrls.has(n.url)) continue;
    seenNewsUrls.add(n.url);
    payload.news.push(n);
  }
  payload.matches.sort((a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc));
  payload.news.sort((a, b) => b.publishedUtc.localeCompare(a.publishedUtc));
  // Balanced by language, so English league news can never crowd the
  // Arabic or French stories out of team and league pages.
  payload.news = (["ar", "en", "fr"] as const).flatMap((lang) =>
    payload.news.filter((n) => n.lang === lang && n.image).slice(0, 36),
  );

  // Backfill last-5 form for the ESPN leagues from the window's results.
  for (const [leagueId, rows] of Object.entries(payload.standings)) {
    computeFormFromMatches(rows, payload.matches, leagueId);
  }

  // Real headshots for the scorers / playmakers lists (owned below with
  // every other snapshot image).
  await fillLeaderPhotos(ctx, payload);

  // Own every image in the snapshot (league badges, club crests, news
  // photos): the phone webview failed to render the remote CDN images,
  // so they are served from the artifact's own blob storage instead.
  const imgMap = await ownImages(ctx, [
    ...payload.leagues.map((l) => l.logo),
    ...payload.matches.flatMap((m) => [m.home.logo, m.away.logo]),
    ...Object.values(payload.standings).flatMap((rows) =>
      rows.map((r) => r.logo),
    ),
    ...payload.news.map((n) => n.image),
    ...Object.values(payload.scorers).flatMap((rows) =>
      rows.map((r) => r.photo),
    ),
    ...Object.values(payload.playmakers).flatMap((rows) =>
      rows.map((r) => r.photo),
    ),
  ]);
  for (const l of payload.leagues) l.logo = swapUrl(imgMap, l.logo);
  for (const m of payload.matches) {
    m.home.logo = swapUrl(imgMap, m.home.logo);
    m.away.logo = swapUrl(imgMap, m.away.logo);
  }
  for (const rows of Object.values(payload.standings)) {
    for (const r of rows) r.logo = swapUrl(imgMap, r.logo);
  }
  for (const n of payload.news) n.image = swapUrl(imgMap, n.image);
  // Player photos must be the artifact's own blob URL: a remote CDN URL
  // that failed to download is dropped to the initials avatar rather
  // than hotlinked (the phone webview does not render those reliably).
  for (const rows of [
    ...Object.values(payload.scorers),
    ...Object.values(payload.playmakers),
  ]) {
    for (const r of rows) {
      r.photo = ownedOnly(imgMap, r.photo);
      if (!r.photo) r.photoKind = null;
    }
  }

  await repairBotolaLogo(ctx, payload);

  if (payload.matches.length === 0 && Object.keys(payload.standings).length === 0) {
    throw new Error("تعذّر جلب البيانات من المصادر، حاول مرة أخرى بعد قليل");
  }

  const db = ctx.db<typeof schema>();
  const payloadJson = JSON.stringify(payload);
  await db
    .insert(schema.snapshots)
    .values({ key: SNAPSHOT_KEY, payload: payloadJson, fetchedAt: now })
    .onConflictDoUpdate({
      target: schema.snapshots.key,
      set: { payload: payloadJson, fetchedAt: now },
    });
  ctx.invalidateQueries();
  return { payload, asOf: now };
}

// ---------------------------------------------------------------------------
// Snapshot / favorites readers
// ---------------------------------------------------------------------------

async function readSnapshotRow(ctx: Ctx, key: string) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.snapshots)
    .where(eq(schema.snapshots.key, key))
    .limit(1);
  return rows[0];
}

async function readFavorites(ctx: Ctx): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.favorites);
  return rows
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((r) => r.team);
}

// ---------------------------------------------------------------------------
// National-team matches
//
// A chosen national team gets its real fixtures and results from the same
// ESPN public API as the leagues. The all-competitions team schedule is
// the one endpoint that carries them together — friendlies, qualifiers
// and tournaments, each event naming its own competition — verified
// live 2026-12-13: Morocco's schedule held its last 25 results (Africa
// Cup of Nations Qualifying back through the World Cup) and
// `?fixture=true` its next qualifiers, France and Spain their Nations
// League fixtures, Argentina honestly no fixture at all. A fixture
// whose kick-off time the source has not set (`timeValid: false`) keeps
// its date and says so, instead of showing an invented hour. One
// snapshot row per team, held for hours when nothing is near and for a
// minute around a match, so the card and the notification check read
// the same copy.

const nationalMatch = matchObj.extend({
  competition: z.string(),
  timeValid: z.boolean().default(true),
});

const nationalTeamMatchesResponse = z.object({
  found: z.boolean(),
  lastMatches: z.array(nationalMatch),
  nextMatches: z.array(nationalMatch),
});

type NationalTeamMatches = z.infer<typeof nationalTeamMatchesResponse>;
type NationalMatch = z.infer<typeof nationalMatch>;

function nationalMatchesTtl(data: NationalTeamMatches, nowMs: number): number {
  const all = [...data.lastMatches, ...data.nextMatches];
  if (all.some((m) => m.state === "in")) return 60 * 1000;
  const nextMs = data.nextMatches[0]
    ? new Date(data.nextMatches[0].kickoffUtc).getTime()
    : null;
  const lastMs = data.lastMatches[0]
    ? new Date(data.lastMatches[0].kickoffUtc).getTime()
    : null;
  // Inside the notification window the copy must be a minute fresh; a
  // match tomorrow is checked a few times an hour, one in March is not
  // worth asking the free source about all day. The ttl is read off the
  // stored copy itself, so it tightens on its own as a match approaches.
  if (
    (nextMs != null && nextMs - nowMs <= 3 * 3600 * 1000) ||
    (lastMs != null && nowMs - lastMs <= 8 * 3600 * 1000)
  ) {
    return 60 * 1000;
  }
  if (nextMs != null && nextMs - nowMs <= 24 * 3600 * 1000) {
    return 15 * 60 * 1000;
  }
  return 6 * 3600 * 1000;
}

async function loadNationalTeamMatches(
  ctx: Ctx,
  teamId: string,
): Promise<NationalTeamMatches> {
  const key = `national_matches_v1_${teamId}`;
  const row = await readSnapshotRow(ctx, key);
  let stale: NationalTeamMatches | null = null;
  if (row) {
    try {
      stale = nationalTeamMatchesResponse.parse(JSON.parse(row.payload));
    } catch {
      stale = null;
    }
    if (
      stale &&
      Date.now() - row.fetchedAt.getTime() <
        nationalMatchesTtl(stale, Date.now())
    ) {
      return stale;
    }
  }
  const [resultsData, fixturesData] = await Promise.all([
    safe(
      fetchJson(
        `${ESPN_BASE}/site/v2/sports/soccer/all/teams/${teamId}/schedule`,
      ),
    ),
    safe(
      fetchJson(
        `${ESPN_BASE}/site/v2/sports/soccer/all/teams/${teamId}/schedule?fixture=true`,
      ),
    ),
  ]);
  // Half an answer never overwrites a whole stored copy: a failed
  // fixtures fetch would otherwise erase the next match for hours.
  const incomplete = !resultsData || !fixturesData;
  if (incomplete && stale) return stale;
  if (!resultsData && !fixturesData) {
    return { found: false, lastMatches: [], nextMatches: [] };
  }
  const byId = new Map<string, NationalMatch>();
  let found = false;
  for (const data of [resultsData, fixturesData]) {
    const root = data as {
      team?: { id?: string };
      events?: EspnEvent[];
    } | null;
    if (root?.team?.id === teamId) found = true;
    for (const event of root?.events ?? []) {
      const slug = event.league?.slug ?? "all";
      const match = parseEspnMatch(slug, event);
      if (!match) continue;
      // Only this team's own matches, by the source's team id — never a
      // namesake the schedule might carry.
      if (match.home.teamId !== teamId && match.away.teamId !== teamId) {
        continue;
      }
      const parsed: NationalMatch = {
        ...match,
        // The schedule's notes are prose ("Morocco advances."), not a
        // round; the competition line below is the real label.
        round: null,
        competition: competitionNameAr(slug, event.league?.name),
        timeValid:
          event.timeValid !== false &&
          event.competitions?.[0]?.timeValid !== false,
      };
      const existing = byId.get(parsed.id);
      // The same match can sit in both answers around kick-off; the
      // further-along state is the current one.
      const rank = (m: NationalMatch) =>
        m.state === "post" ? 2 : m.state === "in" ? 1 : 0;
      if (!existing || rank(parsed) >= rank(existing)) {
        byId.set(parsed.id, parsed);
      }
    }
  }
  const all = [...byId.values()].sort((a, b) =>
    a.kickoffUtc.localeCompare(b.kickoffUtc),
  );
  const nowMs = Date.now();
  const result: NationalTeamMatches = {
    found: found || all.length > 0,
    lastMatches: all
      .filter((m) => m.state === "post")
      .slice(-8)
      .reverse(),
    // A fixture still marked scheduled long after its date is one the
    // source never resolved; it is not the next match.
    nextMatches: all
      .filter(
        (m) =>
          m.state === "in" ||
          (m.state === "pre" &&
            new Date(m.kickoffUtc).getTime() >= nowMs - 8 * 3600 * 1000),
      )
      .slice(0, 8),
  };
  if (!result.found) return stale ?? result;
  const imgMap = await ownImages(
    ctx,
    [...result.lastMatches, ...result.nextMatches].flatMap((m) => [
      m.home.logo,
      m.away.logo,
    ]),
  );
  for (const m of [...result.lastMatches, ...result.nextMatches]) {
    m.home.logo = ownedOnly(imgMap, m.home.logo);
    m.away.logo = ownedOnly(imgMap, m.away.logo);
  }
  if (!incomplete) await writeSnapshot(ctx, key, result);
  return result;
}

// ---------------------------------------------------------------------------
// Favorite notification checks
//
// The full snapshot refresh is deliberately heavy (every league, table,
// scorer list and news feed), so it cannot run every minute just to catch
// a goal. This narrow check re-reads only the matches around kick-off
// that the choices ask about — a followed club's, a followed player's
// club's, a chosen national team's — from the same ESPN summary /
// TheSportsDB event lookup the match page already uses. The stored match
// remains the identity (owned crests, exact followed-team names, league
// and round); only the live state, clock and score come from the fresh
// response, and a response for different teams is rejected rather than
// merged. A followed player is read off the official lineup the summary
// publishes: whether he starts, and the goals and assists the source
// itself credits him with — nothing is inferred from a predicted XI.
// ---------------------------------------------------------------------------

// A player followed on the device, sent with the check because the
// choices live there, not in the database.
const followedPlayerInput = z.object({
  name: z.string().trim().min(1).max(120),
  teamName: z.string().trim().max(120).default(""),
  espnId: z.string().trim().max(40).default(""),
});

type FollowedPlayerInput = z.infer<typeof followedPlayerInput>;

const favoriteMatchUpdatesResponse = z.object({
  checkedAt: z.string(),
  updates: z.array(
    z.object({
      match: matchObj,
      // True when the match itself is followed (a club or a national
      // team): kick-off, goals, full time. A match checked only for a
      // player announces the player, not the whole match.
      matchAlerts: z.boolean().default(true),
      // The competition's name for a match outside the app's leagues
      // (a national team's); null for league matches, whose name the
      // client already knows.
      competition: z.string().nullable().default(null),
      favoriteTeams: z.array(z.string()).default([]),
      officialLineupTeams: z.array(z.string()),
      goals: z.array(
        z.object({
          minute: z.string(),
          team: z.string().nullable(),
          text: z.string(),
        }),
      ),
      // The followed players the official lineup really carries, with
      // the source's own numbers for this match.
      players: z
        .array(
          z.object({
            name: z.string(),
            team: z.string(),
            starter: z.boolean(),
            goals: z.number(),
            assists: z.number(),
          }),
        )
        .default([]),
    }),
  ),
});

type FavoriteMatchUpdate =
  z.infer<typeof favoriteMatchUpdatesResponse>["updates"][number];

function currentEspnMatch(data: unknown, match: Match): Match | null {
  const root = data as {
    header?: {
      id?: string;
      competitions?: Array<
        NonNullable<EspnEvent["competitions"]>[number] & { date?: string }
      >;
    };
  } | null;
  const competition = root?.header?.competitions?.[0];
  if (!root?.header || !competition) return null;
  return parseEspnMatch(match.leagueId, {
    id: root.header.id ?? match.sourceId,
    date: competition.date ?? match.kickoffUtc,
    competitions: [competition],
  });
}

function mergeCurrentMatch(snapshot: Match, current: Match): Match | null {
  if (
    !sameClubName(snapshot.home.name, current.home.name) ||
    !sameClubName(snapshot.away.name, current.away.name)
  ) {
    return null;
  }
  return {
    ...snapshot,
    kickoffUtc: current.kickoffUtc,
    state: current.state,
    statusLabel: current.statusLabel,
    clock: current.clock,
    home: {
      ...snapshot.home,
      score: current.home.score,
      winner: current.home.winner,
    },
    away: {
      ...snapshot.away,
      score: current.away.score,
      winner: current.away.winner,
    },
  };
}

// The scorer a goal event names, or null for an own goal — a followed
// player is never congratulated for putting the ball in his own net.
function goalScorerName(text: string): string | null {
  if (/\sOwn Goal$/.test(text)) return null;
  const name = text
    .replace(/\s*[—–-]\s*هدف.*$/, "")
    .replace(/\s+(Penalty - Scored|Penalty Goal|Goal)( - .*)?$/, "")
    .trim();
  return name || null;
}

function followedPlayersInMatch(
  detail: Omit<MatchDetail, "found">,
  match: Match,
  players: FollowedPlayerInput[],
  goals: FavoriteMatchUpdate["goals"],
): FavoriteMatchUpdate["players"] {
  const out: FavoriteMatchUpdate["players"] = [];
  for (const player of players) {
    // His own club's side only, when the choice knows it: a namesake on
    // the other side is another player.
    const wantedSide =
      player.teamName === match.home.name
        ? "home"
        : player.teamName === match.away.name
          ? "away"
          : null;
    const sides = detail.lineups.filter(
      (side) =>
        side.kind === "official" &&
        (wantedSide == null || side.homeAway === wantedSide),
    );
    const isPlayer = (candidate: LineupPlayerT) =>
      player.espnId && candidate.espnId
        ? candidate.espnId === player.espnId
        : normName(candidate.name) === normName(player.name);
    for (const side of sides) {
      const starter = side.starters.find(isPlayer);
      const hit = starter ?? side.subs.find(isPlayer);
      if (!hit) continue;
      const team =
        side.homeAway === "home" ? match.home.name : match.away.name;
      // ESPN credits the roster itself; TheSportsDB's Botola lineups
      // are names only, so there the goal events are the source.
      const eventGoals = goals.filter(
        (goal) =>
          goal.team === team &&
          normName(goalScorerName(goal.text) ?? "") ===
            normName(player.name),
      ).length;
      out.push({
        name: player.name,
        team,
        starter: starter != null,
        goals: Math.max(hit.goals, eventGoals),
        assists: hit.assists,
      });
      break;
    }
  }
  return out;
}

async function loadFavoriteMatchUpdate(
  match: Match,
  favorites: Set<string>,
  now: Date,
  options: {
    players?: FollowedPlayerInput[];
    matchAlerts?: boolean;
    competition?: string | null;
    espnSlug?: string;
  } = {},
): Promise<FavoriteMatchUpdate | null> {
  const league = LEAGUES.find((lg) => lg.id === match.leagueId);
  const espnSlug =
    options.espnSlug && /^[a-z0-9_.-]+$/i.test(options.espnSlug)
      ? options.espnSlug
      : league?.espn;
  if ((!league && !espnSlug) || !match.sourceId) return null;

  let current: Match | null = null;
  let detail: Omit<MatchDetail, "found"> | null = null;
  if (espnSlug && !match.id.startsWith("tsdb-")) {
    const data = await safe(
      fetchJson(
        `${ESPN_BASE}/site/v2/sports/soccer/${espnSlug}/summary?event=${match.sourceId}`,
      ),
    );
    if (!data) return null;
    current = currentEspnMatch(data, match);
    detail = parseEspnSummary(data, match.home.name);
  } else {
    const data = await safe(
      fetchJson(`${TSDB_BASE}/lookupevent.php?id=${match.sourceId}`),
    );
    const event = (data as { events?: TsdbEvent[] } | null)?.events?.[0];
    if (!data || !event) return null;
    current = parseTsdbMatch(event, now);
    detail = parseTsdbDetail(data, match);
  }
  if (!current || !detail) return null;
  const merged = mergeCurrentMatch(match, current);
  if (!merged) return null;

  const officialLineupTeams = detail.lineups
    .filter((side) => side.kind === "official" && side.starters.length > 0)
    .map((side) =>
      side.homeAway === "home" ? merged.home.name : merged.away.name,
    )
    .filter((team) => favorites.has(team));
  const goals = detail.events
    .filter((event) => event.kind === "goal")
    .map((event) => ({
      minute: event.minute,
      team:
        event.team && sameClubName(merged.home.name, event.team)
          ? merged.home.name
          : event.team && sameClubName(merged.away.name, event.team)
            ? merged.away.name
            : event.team,
      text: event.text,
    }));
  return {
    match: merged,
    matchAlerts: options.matchAlerts ?? true,
    competition: options.competition ?? null,
    favoriteTeams: [merged.home.name, merged.away.name].filter((team) =>
      favorites.has(team),
    ),
    officialLineupTeams: [...new Set(officialLineupTeams)],
    goals,
    players: followedPlayersInMatch(
      detail,
      merged,
      options.players ?? [],
      goals,
    ),
  };
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const refreshResponse = z.object({
  ok: z.literal(true),
  asOf: z.string(),
  matches: z.number(),
});

const favoritesResponse = z.object({
  favorites: z.array(z.string()),
});

// Senior national teams for the first-run choices, from ESPN's
// international team list (the same free public API as the leagues).
// The list barely moves, so one snapshot row holds it for a month and
// every badge is owned in ctx.blobs like every other picture here.
const nationalTeamsResponse = z.object({
  teams: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      abbreviation: z.string().nullable(),
      logo: z.string().nullable(),
    }),
  ),
});

type NationalTeam = z.infer<typeof nationalTeamsResponse>["teams"][number];

async function loadNationalTeams(ctx: Ctx): Promise<NationalTeam[]> {
  const key = "national_teams_v1";
  const row = await readSnapshotRow(ctx, key);
  let stale: NationalTeam[] = [];
  if (row) {
    try {
      stale = nationalTeamsResponse.parse(JSON.parse(row.payload)).teams;
    } catch {
      stale = [];
    }
    // A month when the badges came through; a copy whose downloads
    // mostly failed is retried after a few hours instead of showing
    // initials until next month.
    const withLogo = stale.filter((t) => t.logo).length;
    const ttl =
      stale.length > 0 && withLogo >= stale.length * 0.9
        ? 30 * 24 * 3600 * 1000
        : 6 * 3600 * 1000;
    if (stale.length > 0 && Date.now() - row.fetchedAt.getTime() < ttl) {
      return stale;
    }
  }
  const data = await safe(
    fetchJson(`${ESPN_BASE}/site/v2/sports/soccer/fifa.friendly/teams?limit=300`),
  );
  const root = data as {
    sports?: Array<{
      leagues?: Array<{
        teams?: Array<{
          team?: {
            id?: string;
            displayName?: string;
            abbreviation?: string;
            logos?: Array<{ href?: string }>;
          };
        }>;
      }>;
    }>;
  } | null;
  const seen = new Set<string>();
  const teams: NationalTeam[] = [];
  for (const entry of root?.sports?.[0]?.leagues?.[0]?.teams ?? []) {
    const team = entry.team;
    if (!team?.id || !team.displayName || seen.has(team.id)) continue;
    seen.add(team.id);
    teams.push({
      id: team.id,
      name: team.displayName,
      abbreviation: team.abbreviation ?? null,
      logo: team.logos?.[0]?.href ?? null,
    });
  }
  if (teams.length === 0) return stale;
  const owned = await ownImages(
    ctx,
    teams.map((t) => t.logo),
  );
  for (const team of teams) team.logo = ownedOnly(owned, team.logo);
  await writeSnapshot(ctx, key, { teams });
  return teams;
}

// ---------------------------------------------------------------------------
// Team of the round (أفضل تشكيلة الجولة)
//
// The real rounds come from TheSportsDB's eventsround (ESPN has no
// matchweek at all; its core API's weeks list is empty, checked
// 2026-12-13), and the eleven itself is 365Scores' published team of
// the week for that exact round, with the player ratings that source
// publishes beside it — never the app's calculated match ratings and
// never a partial or invented eleven. The public feed was verified
// live on 2026-12-13 for the Premier League (7), LaLiga (11), Serie A
// (17), Bundesliga (25), Ligue 1 (35), Champions League (572) and
// Saudi Pro League (649): each answer carries the round list, one
// formation, eleven rated players plus a coach, each player's club,
// shirt number, pitch place and current club portrait. The Botola
// competition (557) answers with an empty object, so it honestly has
// no team of the round. A team is shown only when TheSportsDB says
// every match of the round is finished and 365Scores has published
// that same round; a newer round still being played is named beside
// it. ESPN is then used only to recognise the chosen men inside the
// round's official lineups, so a tap opens the right player page and
// the goals, assists and saves chips stay real; if that enrichment
// fails, the published eleven still stands on its own names, portraits
// and the round's club badges.

const teamOfRoundPlayer = z.object({
  slot: z.enum(["GK", "RB", "CB", "LB", "CM", "AM", "RW", "LW", "ST"]),
  // Place on the pitch, percent from the left / top, attack at the top.
  x: z.number(),
  y: z.number(),
  name: z.string(),
  shortName: z.string().nullable(),
  jersey: z.string().nullable(),
  position: z.string().nullable(),
  team: z.string(),
  teamId: z.string().nullable(),
  teamLogo: z.string().nullable(),
  photo: z.string().nullable(),
  photoKind,
  espnId: z.string().nullable(),
  rating: z.number(),
  goals: z.number(),
  assists: z.number(),
  saves: z.number(),
});

const teamOfRoundResponse = z.object({
  // "ok" = a completed round's published eleven; "no-ratings" = the
  // source publishes no reliable player ratings for this league (the
  // Botola); "in-progress" = no completed round yet; "unavailable" =
  // the completed round's ratings are not published or could not be
  // fetched, so nothing partial or older is dressed up as the latest.
  status: z.enum(["ok", "no-ratings", "in-progress", "unavailable"]),
  round: z.number().nullable(),
  roundLabel: z.string().nullable(),
  // A newer round that has started but is not finished yet.
  currentRoundLabel: z.string().nullable(),
  formation: z.string().nullable(),
  matchesCount: z.number(),
  fromDate: z.string().nullable(),
  toDate: z.string().nullable(),
  averageRating: z.number().nullable(),
  players: z.array(teamOfRoundPlayer),
});

type TeamOfRound = z.infer<typeof teamOfRoundResponse>;
type RoundGroup = z.infer<typeof teamOfRoundPlayer>["slot"];

interface RoundEspnEntry {
  player: LineupPlayerT;
  team: string;
  teamId: string | null;
  teamLogo: string | null;
}

interface RoundClub {
  name: string;
  id: string | null;
  logo: string | null;
}

// TheSportsDB league ids for the round lists, verified live 2026-12-13
// through lookupleague (name and current season) and eventsround.
const TSDB_ROUND_LEAGUES: Record<string, string> = {
  "eng.1": "4328",
  "esp.1": "4335",
  "ita.1": "4332",
  "ger.1": "4331",
  "fra.1": "4334",
  "uefa.champions": "4480",
  "ksa.1": "4668",
};

// Champions League rounds are not a plain count: the league phase is
// 1-8, then TheSportsDB numbers the knockouts 16 (round of 16), 125
// (quarter-finals), 150 (semi-finals) and 200 (final) — checked on the
// finished 2025-2026 season, whose rounds 9-15 and 17-24 are empty.
const UCL_ROUNDS = [1, 2, 3, 4, 5, 6, 7, 8, 16, 125, 150, 200];

function roundLabelAr(leagueId: string, round: number): string {
  if (leagueId === "uefa.champions") {
    if (round === 16) return "ثمن النهائي";
    if (round === 125) return "ربع النهائي";
    if (round === 150) return "نصف النهائي";
    if (round === 200) return "النهائي";
  }
  return `الجولة ${round}`;
}

async function fetchJsonRetry(url: string): Promise<unknown> {
  return (await safe(fetchJson(url))) ?? (await safe(fetchJson(url)));
}

function tsdbRoundStatus(e: TsdbEvent): string {
  return (e.strStatus ?? "").toUpperCase();
}

function tsdbRoundFinished(e: TsdbEvent): boolean {
  return (
    TSDB_FINISHED.includes(tsdbRoundStatus(e)) &&
    e.intHomeScore != null &&
    e.intHomeScore !== "" &&
    e.intAwayScore != null &&
    e.intAwayScore !== ""
  );
}

// A cancelled match is never played, so it does not hold a round open
// forever; it is simply left out of the round's matches.
function tsdbRoundCancelled(e: TsdbEvent): boolean {
  return ["CANC", "CANCELLED", "ABD"].includes(tsdbRoundStatus(e));
}

function roundStarted(events: TsdbEvent[]): boolean {
  return events.some(
    (e) =>
      tsdbRoundFinished(e) ||
      !["", "NS", "PST", "CANC", "CANCELLED", "ABD"].includes(
        tsdbRoundStatus(e),
      ),
  );
}

// Club words that never identify a club on their own ("Real Madrid" is
// not "Real Sociedad", "Al Hilal" is not "Al Nassr").
const GENERIC_CLUB_TOKENS = new Set([
  "real",
  "club",
  "city",
  "town",
  "united",
  "saint",
  "athletic",
  "deportivo",
  "sporting",
  "football",
]);

// How surely an ESPN club name and a TheSportsDB club name are the same
// club: 2 for the app's own name equivalence, 1 for one shared
// distinctive word ("Sabah FK" on ESPN, "Sabah Baku" on TheSportsDB —
// seen live in the Champions League's sixth round), 0 otherwise.
function roundClubScore(espnName: string, tsdbName: string): number {
  if (sameClubName(espnName, tsdbName)) return 2;
  const theirs = clubTokens(tsdbName);
  return [...clubTokens(espnName)].some(
    (t) => t.length >= 4 && !GENERIC_CLUB_TOKENS.has(t) && theirs.has(t),
  )
    ? 1
    : 0;
}

interface RoundFixtures {
  round: number;
  events: TsdbEvent[];
}

async function loadRoundFixtures(
  ctx: Ctx,
  league: LeagueDef,
): Promise<RoundFixtures[] | null> {
  const tsdbId = TSDB_ROUND_LEAGUES[league.id];
  if (!tsdbId) return null;
  let standings: StandingRow[] = [];
  const snap = await readSnapshotRow(ctx, SNAPSHOT_KEY);
  if (snap) {
    try {
      standings =
        payloadSchema.parse(JSON.parse(snap.payload)).standings[league.id] ??
        [];
    } catch {
      // fetched directly below
    }
  }
  if (standings.length === 0 && league.espn) {
    const data = await fetchJsonRetry(
      `${ESPN_BASE}/v2/sports/soccer/${league.espn}/standings`,
    );
    if (data) standings = parseEspnStandings(data);
  }
  let roundIds: number[];
  if (league.id === "uefa.champions") {
    roundIds = UCL_ROUNDS;
  } else {
    if (standings.length === 0) return null;
    // The most matches any club has played points at the current round;
    // a few rounds either side cover a postponed match, a round brought
    // forward and the winter break without asking for the whole season.
    const maxPlayed = Math.max(...standings.map((r) => r.played));
    roundIds = Array.from({ length: 8 }, (_, i) => maxPlayed - 6 + i).filter(
      (r) => r >= 1,
    );
    if (roundIds.length === 0) roundIds = [1];
  }
  const season = tsdbSeason(new Date());
  const answers = await Promise.all(
    roundIds.map((r) =>
      fetchJsonRetry(
        `${TSDB_BASE}/eventsround.php?id=${tsdbId}&r=${r}&s=${season}`,
      ),
    ),
  );
  // One failed round could be the latest completed one, so a partial
  // answer is no answer.
  if (answers.some((a) => a == null)) return null;
  return roundIds.map((round, i) => {
    let events = (
      (answers[i] as { events?: TsdbEvent[] | null } | null)?.events ?? []
    ).filter((e) => e.strHomeTeam && e.strAwayTeam && e.dateEvent);
    if (
      league.id === "uefa.champions" &&
      round <= 8 &&
      events.length > 18 &&
      standings.length >= 24
    ) {
      // The early Champions League rounds also carry the summer
      // qualifiers (46 events in round 1 of 2026-2027, checked live).
      // A qualifying tie can send at most one club into the league
      // phase, so the round's real matches are the ones between two
      // clubs of the league table.
      const inTable = (name: string) =>
        standings.some((r) => roundClubScore(r.team, name) > 0);
      const leaguePhase = events.filter(
        (e) => inTable(e.strHomeTeam ?? "") && inTable(e.strAwayTeam ?? ""),
      );
      if (leaguePhase.length >= 9) events = leaguePhase;
    }
    return { round, events };
  });
}

// Match every finished fixture of the round to its ESPN match. Both
// clubs must agree (one of them surely), the dates must be within two
// days and the score must be exact, so a namesake or the return fixture
// can never stand in. Null when any match cannot be matched.
async function espnMatchesForRound(
  league: LeagueDef,
  events: TsdbEvent[],
): Promise<Match[] | null> {
  if (!league.espn) return null;
  const stamps = new Set<string>();
  for (const e of events) {
    const day = new Date(`${e.dateEvent}T00:00:00Z`);
    for (const off of [-1, 0, 1]) {
      const d = new Date(day);
      d.setUTCDate(d.getUTCDate() + off);
      stamps.add(d.toISOString().slice(0, 10).replace(/-/g, ""));
    }
  }
  const boards = await Promise.all(
    [...stamps].sort().map((stamp) =>
      fetchJsonRetry(
        `${ESPN_BASE}/site/v2/sports/soccer/${league.espn}/scoreboard?dates=${stamp}`,
      ),
    ),
  );
  if (boards.some((b) => b == null)) return null;
  const espn: Match[] = [];
  const seen = new Set<string>();
  for (const b of boards) {
    for (const e of (b as EspnScoreboard | null)?.events ?? []) {
      const m = parseEspnMatch(league.id, e);
      if (m && m.state === "post" && !seen.has(m.id)) {
        seen.add(m.id);
        espn.push(m);
      }
    }
  }
  const used = new Set<string>();
  const matches: Match[] = [];
  for (const e of events) {
    const fixtureDay = new Date(`${e.dateEvent}T00:00:00Z`).getTime();
    const candidates = espn
      .filter((m) => !used.has(m.id))
      .map((m) => ({
        match: m,
        score:
          roundClubScore(m.home.name, e.strHomeTeam ?? "") +
          roundClubScore(m.away.name, e.strAwayTeam ?? ""),
        home: roundClubScore(m.home.name, e.strHomeTeam ?? ""),
        away: roundClubScore(m.away.name, e.strAwayTeam ?? ""),
        days: Math.abs(
          new Date(`${m.kickoffUtc.slice(0, 10)}T00:00:00Z`).getTime() -
            fixtureDay,
        ) / 86_400_000,
      }))
      .filter(
        (c) =>
          c.home > 0 &&
          c.away > 0 &&
          c.score >= 3 &&
          c.days <= 2 &&
          c.match.home.score === num(e.intHomeScore) &&
          c.match.away.score === num(e.intAwayScore),
      )
      .sort((a, b) => b.score - a.score || a.days - b.days);
    const hit = candidates[0]?.match;
    if (!hit) return null;
    used.add(hit.id);
    matches.push(hit);
  }
  return matches;
}

// 365Scores competition ids for its published team of the week,
// verified live 2026-12-13 through its public search and
// competitions/teamoftheweek feeds. The Botola (557) is deliberately
// absent: that competition answers with an empty object.
const SCORES365_TOTW_LEAGUES: Record<string, number> = {
  "eng.1": 7,
  "esp.1": 11,
  "ita.1": 17,
  "ger.1": 25,
  "fra.1": 35,
  "uefa.champions": 572,
  "ksa.1": 649,
};

interface Scores365TotwMember {
  position?: { id?: number; name?: string };
  formation?: { id?: number; name?: string; shortName?: string };
  yardFormation?: { line?: number; fieldLine?: number; fieldSide?: number };
  ranking?: number;
  competitorId?: number;
  athleteId?: number;
  name?: string;
  shortName?: string;
  jerseyNumber?: number;
  imageVersion?: number;
}

interface Scores365TotwFeed {
  teamOfTheWeek?: {
    key?: string;
    lineup?: { formation?: string; members?: Scores365TotwMember[] };
  };
  teamOfTheWeekList?: Array<{ name?: string; key?: string }>;
  competitors?: Array<{ id?: number; name?: string }>;
  competitions?: Array<{ id?: number; name?: string }>;
}

interface Scores365RoundPlayer {
  name: string;
  shortName: string | null;
  jersey: string | null;
  rating: number;
  athleteId: number;
  competitorId: number;
  team: string;
  imageVersion: number;
  positionName: string | null;
  formationName: string | null;
  fieldLine: number;
  fieldSide: number;
}

// The feed names league rounds plainly ("Round 14"). Champions League
// knockouts keep their own names, while TheSportsDB numbers them 16,
// 125, 150 and 200, so those four are matched by the stage itself.
function scores365RoundMatches(
  name: string,
  leagueId: string,
  round: number,
): boolean {
  const n = normName(name);
  if (leagueId === "uefa.champions" && round > 8) {
    if (round === 16) {
      return (
        n.includes("round of 16") ||
        n.includes("last 16") ||
        n === "1 8" ||
        n.includes("eighth")
      );
    }
    if (round === 125) return n.includes("quarter");
    if (round === 150) return n.includes("semi");
    if (round === 200) {
      return n.includes("final") && !n.includes("semi") && !n.includes("quarter");
    }
    return false;
  }
  return n === `round ${round}`;
}

type Scores365Line = "GK" | "DEF" | "MID" | "ATT";

function scores365Line(player: Scores365RoundPlayer): Scores365Line {
  if (player.fieldLine <= 10) return "GK";
  if (player.fieldLine < 42) return "DEF";
  if (player.fieldLine < 82) return "MID";
  return "ATT";
}

async function fetchScores365TeamOfRound(
  league: LeagueDef,
  round: number,
): Promise<{ formation: string; players: Scores365RoundPlayer[] } | null> {
  const competitionId = SCORES365_TOTW_LEAGUES[league.id];
  if (!competitionId) return null;
  const url = (weekKey?: string) =>
    `https://webws.365scores.com/web/competitions/teamoftheweek/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&competitions=${competitionId}${
      weekKey ? `&weekKey=${encodeURIComponent(weekKey)}` : ""
    }`;
  const first = (await fetchJsonRetry(url())) as Scores365TotwFeed | null;
  const item = first?.teamOfTheWeekList?.find(
    (x) => x.key && x.name && scores365RoundMatches(x.name, league.id, round),
  );
  if (!item?.key) return null;
  const feed =
    first?.teamOfTheWeek?.key === item.key
      ? first
      : ((await fetchJsonRetry(url(item.key))) as Scores365TotwFeed | null);
  if (!feed || feed.teamOfTheWeek?.key !== item.key) return null;
  if (
    feed.competitions?.length &&
    !feed.competitions.some((c) => c.id === competitionId)
  ) {
    return null;
  }
  const clubs = new Map(
    (feed.competitors ?? [])
      .filter((c) => c.id != null && c.name)
      .map((c) => [c.id, c.name] as const),
  );
  const players: Scores365RoundPlayer[] = [];
  for (const member of feed.teamOfTheWeek.lineup?.members ?? []) {
    // The twelfth member is the coach, with no rating and no pitch place.
    if (member.position?.id === 0 || member.formation?.id === 16) continue;
    const team =
      member.competitorId != null ? clubs.get(member.competitorId) : undefined;
    const fieldLine = member.yardFormation?.fieldLine;
    const fieldSide = member.yardFormation?.fieldSide;
    if (
      !member.name ||
      !team ||
      member.athleteId == null ||
      member.competitorId == null ||
      typeof member.ranking !== "number" ||
      member.ranking <= 0 ||
      member.ranking > 10 ||
      typeof fieldLine !== "number" ||
      typeof fieldSide !== "number"
    ) {
      return null;
    }
    players.push({
      name: member.name.trim(),
      shortName: member.shortName?.trim() || null,
      jersey:
        member.jerseyNumber != null && member.jerseyNumber > 0
          ? String(member.jerseyNumber)
          : null,
      rating: member.ranking,
      athleteId: member.athleteId,
      competitorId: member.competitorId,
      team,
      imageVersion:
        member.imageVersion != null && member.imageVersion > 0
          ? member.imageVersion
          : 1,
      positionName: member.position?.name ?? null,
      formationName: member.formation?.name ?? null,
      fieldLine,
      fieldSide,
    });
  }
  const lines = new Map<Scores365Line, number>();
  for (const player of players) {
    const line = scores365Line(player);
    lines.set(line, (lines.get(line) ?? 0) + 1);
  }
  if (
    players.length !== 11 ||
    lines.get("GK") !== 1 ||
    (lines.get("DEF") ?? 0) < 3 ||
    (lines.get("DEF") ?? 0) > 5 ||
    (lines.get("MID") ?? 0) < 3 ||
    (lines.get("MID") ?? 0) > 5 ||
    (lines.get("ATT") ?? 0) < 1 ||
    (lines.get("ATT") ?? 0) > 3
  ) {
    return null;
  }
  const counts = [lines.get("DEF") ?? 0, lines.get("MID") ?? 0, lines.get("ATT") ?? 0];
  const published = feed.teamOfTheWeek.lineup?.formation ?? "";
  const publishedCounts = published.split("-").map(Number);
  // The pitch and its label must agree: one checked Champions League
  // round said 4-5-1 while its own pitch places made a 4-3-3.
  const formation =
    publishedCounts.length === 3 &&
    publishedCounts.every((n, i) => n === counts[i])
      ? published
      : counts.join("-");
  players.sort(
    (a, b) => a.fieldLine - b.fieldLine || b.fieldSide - a.fieldSide,
  );
  return { formation, players };
}

// The place 365Scores itself put him in. Its fieldSide runs from the
// left flank (0) to the right (100); a back three stays three
// centre-backs, a front two stays two strikers, and only a man the
// source calls an attacking midfielder is labelled a playmaker.
function scores365Slot(
  player: Scores365RoundPlayer,
  players: Scores365RoundPlayer[],
): RoundGroup {
  const line = scores365Line(player);
  const sameLine = players.filter((p) => scores365Line(p) === line);
  if (line === "GK") return "GK";
  if (line === "DEF") {
    if (sameLine.length >= 4 && player.fieldSide <= 5) return "LB";
    if (sameLine.length >= 4 && player.fieldSide >= 95) return "RB";
    return "CB";
  }
  if (line === "MID") {
    if (player.fieldSide <= 5) return "LW";
    if (player.fieldSide >= 95) return "RW";
    return /attacking/i.test(player.formationName ?? "") ? "AM" : "CM";
  }
  if (sameLine.length >= 3 && player.fieldSide <= 5) return "LW";
  if (sameLine.length >= 3 && player.fieldSide >= 95) return "RW";
  return "ST";
}

function scores365PitchPlace(
  player: Scores365RoundPlayer,
  slot: RoundGroup,
): { x: number; y: number } {
  const x = Math.round((12 + player.fieldSide * 0.76) * 10) / 10;
  const line = scores365Line(player);
  const y =
    line === "GK"
      ? 90
      : line === "DEF"
        ? slot === "CB"
          ? 74
          : 69
        : line === "MID"
          ? slot === "AM"
            ? 38
            : slot === "CM"
              ? 50
              : 43
          : slot === "ST"
            ? 11
            : 21;
  return { x, y };
}

// Spellings 365Scores uses for clubs ESPN names more fully. Saudi clubs
// are recognised by competitor id below as well, so Qadisiya can never
// land on another Riyadh club.
const SCORES365_CLUB_ALIASES: Record<string, string> = {
  psg: "Paris Saint-Germain",
  qadisiya: "Al Qadsiah",
  "al faysaly": "Al Faisaly",
  "deportivo a coruna": "Deportivo La Coruña",
  "slavia praha": "Slavia Prague",
  "ittihad jeddah": "Al Ittihad",
  "al hilal riyadh": "Al Hilal",
  "al nassr fc riyadh": "Al Nassr",
  "al riyadh sc": "Al Riyadh",
  "abha club": "Abha",
  "sv 07 elversberg": "Elversberg",
  "olympique de marseille": "Marseille",
};

function scores365ClubScore(
  player: Scores365RoundPlayer,
  clubName: string,
): number {
  if (SAUDI_365_BY_NAME[normName(clubName)] === player.competitorId) return 3;
  const alias = SCORES365_CLUB_ALIASES[normName(player.team)] ?? player.team;
  return roundClubScore(clubName, alias);
}

function resolveRoundClub(
  player: Scores365RoundPlayer,
  clubs: RoundClub[],
): RoundClub | null {
  const scored = clubs
    .map((club) => ({ club, score: scores365ClubScore(player, club.name) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const first = scored[0];
  if (!first || scored[1]?.score === first.score) return null;
  return first.club;
}

function uniqueRoundClubs(clubs: RoundClub[]): RoundClub[] {
  const byName = new Map<string, RoundClub>();
  for (const club of clubs) {
    const key = normName(club.name);
    const held = byName.get(key);
    if (!held || (!held.logo && club.logo) || (!held.id && club.id)) {
      byName.set(key, club);
    }
  }
  return [...byName.values()];
}

// The round's official ESPN lineups, starters and substitutes alike,
// used only to recognise the published eleven. One summary that fails
// loses only that match's enrichment, never the ratings themselves.
async function espnRoundEntries(
  league: LeagueDef,
  matches: Match[],
): Promise<RoundEspnEntry[]> {
  if (!league.espn || matches.length === 0) return [];
  const summaries = await Promise.all(
    matches.map((m) =>
      fetchJsonRetry(
        `${ESPN_BASE}/site/v2/sports/soccer/${league.espn}/summary?event=${m.sourceId}`,
      ),
    ),
  );
  const byPlayer = new Map<string, RoundEspnEntry>();
  const weight = (p: LineupPlayerT) =>
    p.goals * 3 + p.assists * 2 + p.saves / 4 + (p.played ? 1 : 0);
  for (const [i, match] of matches.entries()) {
    if (!summaries[i]) continue;
    const detail = parseEspnSummary(summaries[i], match.home.name);
    for (const side of detail.lineups) {
      for (const player of [...side.starters, ...side.subs]) {
        const entry: RoundEspnEntry = {
          player,
          team: side.team,
          teamId: side.teamId,
          teamLogo:
            side.homeAway === "home" ? match.home.logo : match.away.logo,
        };
        const key = `${normName(side.team)}|${player.espnId ?? normName(player.name)}`;
        const held = byPlayer.get(key);
        if (!held || weight(player) > weight(held.player)) {
          byPlayer.set(key, entry);
        }
      }
    }
  }
  return [...byPlayer.values()];
}

function roundPlayerTokens(name: string): string[] {
  return photoTokens(name).filter((t) => t !== "al");
}

// One published player inside his own club's ESPN lineup. The feeds
// spell men differently ("Pio Esposito" / "Francesco Pio Esposito",
// "Copete" / his full name, "Nacho Fernández" / "Nacho"), so an exact
// name wins, then a name inside the other, then the same surname with
// a close first name; a weaker hit needs a distinctive surname or the
// same shirt. Ties stay unmatched rather than opening a team-mate.
function scores365PlayerScore(
  player: Scores365RoundPlayer,
  entry: RoundEspnEntry,
): number {
  const wanted = roundPlayerTokens(player.name);
  const theirs = roundPlayerTokens(entry.player.name);
  if (wanted.length === 0 || theirs.length === 0) return 0;
  const shared = wanted.filter((t) => theirs.includes(t));
  const short = player.shortName ? roundPlayerTokens(player.shortName) : [];
  const sameShirt = sameJersey(player.jersey, entry.player.jersey);
  let score = 0;
  if (photoNorm(player.name) === photoNorm(entry.player.name)) score = 120;
  // A football name the other feed uses on its own ("João Tornich",
  // short name "Alemao", ESPN's "Alemão" in the same shirt).
  else if (short.length > 0 && short.every((t) => theirs.includes(t))) {
    score = 108;
  } else if (
    wanted.every((t) => theirs.includes(t)) ||
    theirs.every((t) => wanted.includes(t))
  ) {
    score = 105;
  } else if (
    wanted[wanted.length - 1] === theirs[theirs.length - 1] &&
    closeFirstName(wanted[0] ?? "", theirs[0] ?? "")
  ) {
    score = 95;
  } else if (shared.length >= 2) score = 86 + shared.length * 2;
  else if (
    shared.length === 1 &&
    (shared[0]?.length ?? 0) >= 5 &&
    (shared[0] === wanted[wanted.length - 1] ||
      shared[0] === theirs[theirs.length - 1])
  ) {
    score = 78;
  } else if (sameShirt && shared.length >= 1) score = 74;
  if (score && sameShirt) score += 12;
  else if (score && player.jersey && entry.player.jersey) score -= 6;
  return score;
}

function matchRoundPlayer(
  player: Scores365RoundPlayer,
  entries: RoundEspnEntry[],
  used: Set<RoundEspnEntry>,
): RoundEspnEntry | null {
  const scored = entries
    .filter((entry) => !used.has(entry))
    .map((entry) => ({ entry, score: scores365PlayerScore(player, entry) }))
    .filter((x) => x.score >= 74)
    .sort((a, b) => b.score - a.score);
  const first = scored[0];
  if (!first || scored[1]?.score === first.score) return null;
  return first.entry;
}

// A fallback only for a chosen man whose 365Scores portrait would not
// download: the same passes a match lineup uses (Premier League
// official portraits, Saudi squad portraits, current-club cutouts,
// official Ligue 1 / Serie A faces), and no coach or unavailable list
// is fetched.
async function fillRoundPhotos(
  ctx: Ctx,
  league: LeagueDef,
  entries: RoundEspnEntry[],
): Promise<void> {
  const pl =
    league.id === "eng.1" || league.id === "uefa.champions"
      ? await loadPremierLeague(ctx)
      : null;
  const byTeam = new Map<string, RoundEspnEntry[]>();
  for (const e of entries) {
    const list = byTeam.get(e.team) ?? [];
    list.push(e);
    byTeam.set(e.team, list);
  }
  await Promise.all(
    [...byTeam.values()].map(async (list) => {
      const first = list[0];
      if (!first) return;
      const side: LineupSide = {
        team: first.team,
        teamId: first.teamId,
        homeAway: "home",
        formation: null,
        kind: "official",
        basedOn: null,
        starters: list.map((e) => e.player),
        subs: [],
        coach: null,
        unavailable: [],
      };
      const tsdbId =
        (await loadTsdbTeamInfo(first.team, first.teamId))?.idTeam ?? null;
      const saudiPhotos =
        league.id === "ksa.1" &&
        (await applySaudiPhotos(ctx, first.team, side.starters));
      if (!saudiPhotos) {
        await applyPlPhotos(ctx, side.starters, plPlayersFor(pl, first.team));
        await fillSquadPhotos(ctx, side.starters, tsdbId, first.team);
        await fillMissingLineupPhotos(ctx, league, side, tsdbId);
      }
    }),
  );
}

async function loadTeamOfRound(
  ctx: Ctx,
  leagueId: string,
): Promise<TeamOfRound> {
  const empty = (
    status: TeamOfRound["status"],
    extra: Partial<TeamOfRound> = {},
  ): TeamOfRound => ({
    status,
    round: null,
    roundLabel: null,
    currentRoundLabel: null,
    formation: null,
    matchesCount: 0,
    fromDate: null,
    toDate: null,
    averageRating: null,
    players: [],
    ...extra,
  });
  const league = LEAGUES.find((lg) => lg.id === leagueId);
  if (!league) return empty("unavailable");
  // 365Scores publishes no team of the week or reliable player ratings
  // for the Botola, so there is no eleven to show there.
  if (
    !league.espn ||
    !TSDB_ROUND_LEAGUES[league.id] ||
    !SCORES365_TOTW_LEAGUES[league.id]
  ) {
    return empty("no-ratings");
  }
  const cacheKey = `totw_v3_${league.id}`;
  const row = await readSnapshotRow(ctx, cacheKey);
  let cached: TeamOfRound | null = null;
  if (row) {
    try {
      cached = teamOfRoundResponse.parse(JSON.parse(row.payload));
      const ttl = cached.status === "ok" ? 30 * 60 * 1000 : 10 * 60 * 1000;
      if (Date.now() - row.fetchedAt.getTime() < ttl) return cached;
    } catch {
      cached = null;
    }
  }

  const rounds = await loadRoundFixtures(ctx, league);
  if (!rounds) {
    return cached?.status === "ok" ? cached : empty("unavailable");
  }
  const withEvents = rounds.filter((r) => r.events.length > 0);
  const completed = withEvents.filter((r) =>
    r.events.every((e) => tsdbRoundFinished(e) || tsdbRoundCancelled(e)),
  );
  const latest = completed[completed.length - 1];
  if (!latest) {
    const started = withEvents.filter((r) => roundStarted(r.events));
    const current = started[started.length - 1];
    const result = empty("in-progress", {
      currentRoundLabel: current
        ? roundLabelAr(league.id, current.round)
        : null,
    });
    await writeSnapshot(ctx, cacheKey, result);
    return result;
  }
  // A newer round already under way is named beside the completed one,
  // so the eleven is never mistaken for this weekend's.
  const later = withEvents.slice(withEvents.indexOf(latest) + 1);
  const current = later.find(
    (r) =>
      roundStarted(r.events) &&
      !r.events.every((e) => tsdbRoundFinished(e) || tsdbRoundCancelled(e)),
  );
  const roundInfo = {
    round: latest.round,
    roundLabel: roundLabelAr(league.id, latest.round),
    currentRoundLabel: current
      ? roundLabelAr(league.id, current.round)
      : null,
  };
  const played = latest.events.filter(tsdbRoundFinished);
  if (played.length === 0) return empty("unavailable", roundInfo);

  // The published eleven for this exact completed round. If the source
  // has not published it yet, an older round is never shown in its place.
  const published = await fetchScores365TeamOfRound(league, latest.round);
  if (!published) return empty("unavailable", roundInfo);

  // ESPN enrichment only: canonical club names and crests, the athlete
  // id behind each tap, and the real goals / assists / saves chips.
  const matches = (await espnMatchesForRound(league, played)) ?? [];
  const espnClubs = uniqueRoundClubs(
    matches.flatMap((m) => [
      { name: m.home.name, id: m.home.teamId, logo: m.home.logo },
      { name: m.away.name, id: m.away.teamId, logo: m.away.logo },
    ]),
  );
  const tsdbClubs = uniqueRoundClubs(
    played.flatMap((e) => [
      { name: e.strHomeTeam ?? "", id: null, logo: e.strHomeTeamBadge ?? null },
      { name: e.strAwayTeam ?? "", id: null, logo: e.strAwayTeamBadge ?? null },
    ]).filter((c) => c.name),
  );
  const picked = published.players.map((player) => {
    const slot = scores365Slot(player, published.players);
    return {
      player,
      slot,
      place: scores365PitchPlace(player, slot),
      espnClub: resolveRoundClub(player, espnClubs),
      tsdbClub: resolveRoundClub(player, tsdbClubs),
      entry: null as RoundEspnEntry | null,
      photoUrl: `https://imagecache.365scores.com/image/upload/f_png,w_200,h_200,c_limit,q_auto:eco,dpr_2/v${player.imageVersion}/Athletes/${player.athleteId}`,
    };
  });
  const selectedClubs = new Set(
    picked.flatMap((p) => (p.espnClub ? [p.espnClub.name] : [])),
  );
  const summaryMatches = picked.every((p) => p.espnClub)
    ? matches.filter(
        (m) => selectedClubs.has(m.home.name) || selectedClubs.has(m.away.name),
      )
    : matches;
  const entries = await espnRoundEntries(league, summaryMatches);
  const used = new Set<RoundEspnEntry>();
  for (const item of picked) {
    const candidates = item.espnClub
      ? entries.filter((e) => e.team === item.espnClub?.name)
      : entries;
    item.entry = matchRoundPlayer(item.player, candidates, used);
    if (item.entry) used.add(item.entry);
  }

  const owned = await ownImages(ctx, [
    ...picked.map((p) => p.photoUrl),
    ...picked.map((p) => p.espnClub?.logo ?? p.tsdbClub?.logo ?? null),
  ]);
  const missing = picked.filter((p) => !owned.has(p.photoUrl) && p.entry);
  if (missing.length > 0) {
    await fillRoundPhotos(
      ctx,
      league,
      missing.flatMap((p) => (p.entry ? [p.entry] : [])),
    );
    const fallback = await ownImages(
      ctx,
      missing.map((p) => p.entry?.player.photo ?? null),
    );
    for (const [url, blob] of fallback) owned.set(url, blob);
  }
  const dates = played
    .map((e) => e.dateEvent ?? "")
    .filter(Boolean)
    .sort();
  const result: TeamOfRound = {
    status: "ok",
    ...roundInfo,
    formation: published.formation,
    matchesCount: played.length,
    fromDate: dates[0] ?? null,
    toDate: dates[dates.length - 1] ?? null,
    averageRating:
      Math.round(
        (picked.reduce((sum, p) => sum + p.player.rating, 0) / 11) * 100,
      ) / 100,
    players: picked.map((item) => {
      const publishedPhoto = ownedOnly(owned, item.photoUrl);
      const fallbackPhoto = publishedPhoto
        ? null
        : ownedOnly(owned, item.entry?.player.photo ?? null);
      const photo = publishedPhoto ?? fallbackPhoto;
      return {
        slot: item.slot,
        x: item.place.x,
        y: item.place.y,
        name: item.entry?.player.name ?? item.player.name,
        shortName: item.player.shortName ?? item.entry?.player.shortName ?? null,
        jersey: item.player.jersey ?? item.entry?.player.jersey ?? null,
        position:
          item.player.formationName ?? item.player.positionName ?? item.slot,
        team: item.espnClub?.name ?? item.player.team,
        teamId: item.espnClub?.id ?? null,
        teamLogo: ownedOnly(
          owned,
          item.espnClub?.logo ?? item.tsdbClub?.logo ?? null,
        ),
        photo,
        photoKind: publishedPhoto
          ? ("scores365" as const)
          : fallbackPhoto
            ? (item.entry?.player.photoKind ?? null)
            : null,
        espnId: item.entry?.player.espnId ?? null,
        rating: item.player.rating,
        goals: item.entry?.player.goals ?? 0,
        assists: item.entry?.player.assists ?? 0,
        saves: item.entry?.player.saves ?? 0,
      };
    }),
  };
  await writeSnapshot(ctx, cacheKey, result);
  return result;
}

// ---------------------------------------------------------------------------
// European Golden Shoe and the app's world scorers
//
// The European race uses the ESM points factors for the 2026 UEFA
// association ranking: the five strongest leagues x2, associations
// 6-22 x1.5 and every other European top division x1. The big five
// come from ESPN's full 50-player goals list (the same source as the
// league scorer pages, with the snapshot's current-kit portraits and
// crests overlaid); the other European leagues and the Botola come
// from the 365Scores public statistics feed already used for Botola
// and Saudi squads and the team of the round. Latvia is the one
// leading league that feed has no athlete table for, so its scorers,
// current-kit portraits and crests come from the Latvian Football
// Federation's own Virsliga page. A league whose source publishes no
// scorer table is named in the response instead of being guessed.
//
// Identity is never merged on a bare name: ESPN rows merge by ESPN
// athlete id, 365Scores rows by 365Scores athlete id, and the
// 365Scores big-five lists bridge the two only on an exact name at
// the same club. Leading 365Scores players are also checked by their
// athlete id for their current club, so a player who moved into a
// big-five league below ESPN's 50-player list (Robbie Ure's Sevilla
// goal after his Sirius season, verified 2026-12-13) keeps both
// parts of his real total without pulling in a namesake.
//
// World scorers are goals only, over exactly the domestic leagues
// the European race covers plus Saudi Arabia and the Botola, so a
// scorer such as Amin Chiakha in Norway can never be second in the
// Golden Shoe and absent here. The Champions League is a cup
// competition, not a domestic league, so a player is never listed
// twice for it. One cached row, half an hour, with the previous
// copy kept when a core source fails.
// ---------------------------------------------------------------------------

const goldenBootPart = z.object({
  leagueId: z.string(),
  leagueNameAr: z.string(),
  leagueLogo: z.string().nullable(),
  team: z.string(),
  crest: z.string().nullable(),
  goals: z.number(),
  // Real assists from the same source, or null when that league's
  // source publishes no assists at all — never guessed.
  assists: z.number().nullable(),
  factor: z.number().nullable(),
  points: z.number().nullable(),
});

const goldenBootRow = z.object({
  id: z.string(),
  player: z.string(),
  team: z.string(),
  leagueId: z.string(),
  leagueNameAr: z.string(),
  leagueLogo: z.string().nullable(),
  crest: z.string().nullable(),
  photo: z.string().nullable(),
  photoKind,
  goals: z.number(),
  // Null when any part's league publishes no assists; total is then
  // the goals plus whatever assists are really known.
  assists: z.number().nullable(),
  total: z.number(),
  factor: z.number().nullable(),
  points: z.number().nullable(),
  espnId: z.string().nullable(),
  parts: z.array(goldenBootPart),
});

const goldenBootResponse = z.object({
  asOf: z.string(),
  europe: z.array(goldenBootRow),
  world: z.array(goldenBootRow),
  // The Botola's leading scorer when he falls below the world top 25,
  // with his real world rank, so the Moroccan league is never hidden
  // by the cut-off.
  botolaLeader: goldenBootRow.nullable(),
  botolaLeaderRank: z.number().nullable(),
  // Goal contributions (goals + assists) over exactly the leagues
  // the two races cover: every European top division, Saudi Arabia
  // and the Botola, from the same feeds in the same load.
  contributions: z.array(goldenBootRow),
  missingEurope: z.array(z.string()),
  missingWorld: z.array(z.string()),
});

type GoldenBoot = z.infer<typeof goldenBootResponse>;
type GoldenPart = z.infer<typeof goldenBootPart>;
type GoldenRow = z.infer<typeof goldenBootRow>;

interface GoldenCandidate {
  player: string;
  photo: string | null;
  photoKind: PhotoKindT;
  espnId: string | null;
  scores365Id: number | null;
  currentLeagueId: string | null;
  parts: GoldenPart[];
}

interface GoldenLeagueDef {
  id: string;
  nameAr: string;
  factor: number | null;
  scores365Id: number;
}

const GOLDEN_BIG_FIVE = ["eng.1", "esp.1", "ita.1", "ger.1", "fra.1"];

// 2026 UEFA association ranking, associations 6-22 first (x1.5), then
// every remaining European top division with a domestic league (x1).
// Liechtenstein has no domestic league. Latvia stays in the list for
// its 365Scores competition badge; its scorers come from the LFF.
const GOLDEN_EUROPE_365: GoldenLeagueDef[] = [
  { id: "por.1", nameAr: "الدوري البرتغالي", factor: 1.5, scores365Id: 73 },
  { id: "ned.1", nameAr: "الدوري الهولندي", factor: 1.5, scores365Id: 57 },
  { id: "bel.1", nameAr: "الدوري البلجيكي", factor: 1.5, scores365Id: 98 },
  { id: "tur.1", nameAr: "الدوري التركي", factor: 1.5, scores365Id: 78 },
  { id: "cze.1", nameAr: "الدوري التشيكي", factor: 1.5, scores365Id: 117 },
  { id: "gre.1", nameAr: "الدوري اليوناني", factor: 1.5, scores365Id: 84 },
  { id: "pol.1", nameAr: "الدوري البولندي", factor: 1.5, scores365Id: 153 },
  { id: "den.1", nameAr: "الدوري الدنماركي", factor: 1.5, scores365Id: 119 },
  { id: "nor.1", nameAr: "الدوري النرويجي", factor: 1.5, scores365Id: 131 },
  { id: "cyp.1", nameAr: "الدوري القبرصي", factor: 1.5, scores365Id: 160 },
  { id: "sui.1", nameAr: "الدوري السويسري", factor: 1.5, scores365Id: 95 },
  { id: "aut.1", nameAr: "الدوري النمساوي", factor: 1.5, scores365Id: 111 },
  { id: "sco.1", nameAr: "الدوري الاسكتلندي", factor: 1.5, scores365Id: 61 },
  { id: "swe.1", nameAr: "الدوري السويدي", factor: 1.5, scores365Id: 122 },
  { id: "cro.1", nameAr: "الدوري الكرواتي", factor: 1.5, scores365Id: 158 },
  { id: "isr.1", nameAr: "الدوري الإسرائيلي", factor: 1.5, scores365Id: 42 },
  { id: "hun.1", nameAr: "الدوري المجري", factor: 1.5, scores365Id: 137 },
  { id: "ukr.1", nameAr: "الدوري الأوكراني", factor: 1, scores365Id: 129 },
  { id: "srb.1", nameAr: "الدوري الصربي", factor: 1, scores365Id: 628 },
  { id: "rou.1", nameAr: "الدوري الروماني", factor: 1, scores365Id: 136 },
  { id: "svn.1", nameAr: "الدوري السلوفيني", factor: 1, scores365Id: 170 },
  { id: "aze.1", nameAr: "الدوري الأذربيجاني", factor: 1, scores365Id: 5618 },
  { id: "rus.1", nameAr: "الدوري الروسي", factor: 1, scores365Id: 89 },
  { id: "svk.1", nameAr: "الدوري السلوفاكي", factor: 1, scores365Id: 145 },
  { id: "bul.1", nameAr: "الدوري البلغاري", factor: 1, scores365Id: 163 },
  { id: "irl.1", nameAr: "الدوري الأيرلندي", factor: 1, scores365Id: 68 },
  { id: "isl.1", nameAr: "الدوري الآيسلندي", factor: 1, scores365Id: 143 },
  { id: "arm.1", nameAr: "الدوري الأرميني", factor: 1, scores365Id: 5640 },
  { id: "mda.1", nameAr: "الدوري المولدوفي", factor: 1, scores365Id: 5103 },
  { id: "fin.1", nameAr: "الدوري الفنلندي", factor: 1, scores365Id: 126 },
  { id: "kos.1", nameAr: "الدوري الكوسوفي", factor: 1, scores365Id: 6803 },
  { id: "kaz.1", nameAr: "الدوري الكازاخستاني", factor: 1, scores365Id: 5455 },
  { id: "bih.1", nameAr: "الدوري البوسني", factor: 1, scores365Id: 5626 },
  { id: "lva.1", nameAr: "الدوري اللاتفي", factor: 1, scores365Id: 165 },
  { id: "fro.1", nameAr: "دوري جزر فارو", factor: 1, scores365Id: 5825 },
  { id: "mlt.1", nameAr: "الدوري المالطي", factor: 1, scores365Id: 5653 },
  { id: "est.1", nameAr: "الدوري الإستوني", factor: 1, scores365Id: 5604 },
  { id: "alb.1", nameAr: "الدوري الألباني", factor: 1, scores365Id: 5794 },
  { id: "mkd.1", nameAr: "الدوري المقدوني", factor: 1, scores365Id: 5632 },
  { id: "ltu.1", nameAr: "الدوري الليتواني", factor: 1, scores365Id: 166 },
  { id: "nir.1", nameAr: "دوري أيرلندا الشمالية", factor: 1, scores365Id: 5511 },
  { id: "gib.1", nameAr: "دوري جبل طارق", factor: 1, scores365Id: 5805 },
  { id: "and.1", nameAr: "الدوري الأندوري", factor: 1, scores365Id: 407 },
  { id: "blr.1", nameAr: "الدوري البيلاروسي", factor: 1, scores365Id: 5444 },
  { id: "lux.1", nameAr: "الدوري اللوكسمبورغي", factor: 1, scores365Id: 6241 },
  { id: "mne.1", nameAr: "دوري الجبل الأسود", factor: 1, scores365Id: 5565 },
  { id: "geo.1", nameAr: "الدوري الجورجي", factor: 1, scores365Id: 5628 },
  { id: "wal.1", nameAr: "الدوري الويلزي", factor: 1, scores365Id: 5577 },
  { id: "smr.1", nameAr: "دوري سان مارينو", factor: 1, scores365Id: 7734 },
];

const GOLDEN_365_IDENTITY: GoldenLeagueDef[] = [
  { id: "eng.1", nameAr: "الدوري الإنجليزي", factor: 2, scores365Id: 7 },
  { id: "esp.1", nameAr: "الدوري الإسباني", factor: 2, scores365Id: 11 },
  { id: "ita.1", nameAr: "الدوري الإيطالي", factor: 2, scores365Id: 17 },
  { id: "ger.1", nameAr: "الدوري الألماني", factor: 2, scores365Id: 25 },
  { id: "fra.1", nameAr: "الدوري الفرنسي", factor: 2, scores365Id: 35 },
];

function goldenPart(
  leagueId: string,
  leagueNameAr: string,
  leagueLogo: string | null,
  team: string,
  crest: string | null,
  goals: number,
  factor: number | null,
  assists: number | null = null,
): GoldenPart {
  return {
    leagueId,
    leagueNameAr,
    leagueLogo,
    team,
    crest,
    goals,
    assists,
    factor,
    points: factor == null ? null : goals * factor,
  };
}

function snapshotTeamCrest(
  payload: Payload | null,
  leagueId: string,
  team: string,
): string | null {
  if (!payload || !team) return null;
  const standing = (payload.standings[leagueId] ?? []).find(
    (r) => r.team === team,
  );
  if (standing?.logo) return standing.logo;
  for (const m of payload.matches) {
    if (m.leagueId !== leagueId) continue;
    if (m.home.name === team && m.home.logo) return m.home.logo;
    if (m.away.name === team && m.away.logo) return m.away.logo;
  }
  return null;
}

async function loadGoldenEspnLeague(
  lg: LeagueDef,
  payload: Payload | null,
  factor: number | null,
): Promise<{ candidates: GoldenCandidate[]; seasonYear: number | null }> {
  const data = lg.espn
    ? await safe(
        fetchJson(`${ESPN_BASE}/site/v2/sports/soccer/${lg.espn}/statistics`),
      )
    : null;
  const seasonYear =
    (data as { season?: { year?: number } } | null)?.season?.year ?? null;
  const fresh = data ? parseEspnScorers(data, 50) : [];
  const scorerRows = fresh.length > 0 ? fresh : (payload?.scorers[lg.id] ?? []);
  const playmakerRows = data
    ? parseEspnPlaymakers(data, 50)
    : (payload?.playmakers[lg.id] ?? []);
  // The goals list carries each scorer's assists and the assists list
  // each playmaker's goals, so merging both by ESPN athlete id gives
  // the real goals + assists for everyone either list names — a pure
  // playmaker below the goals cut-off included.
  const mergedRows = new Map<
    string,
    {
      player: string;
      team: string;
      goals: number;
      assists: number | null;
      photo: string | null;
      photoKind: PhotoKindT;
      espnId: string | null;
    }
  >();
  const rowKey = (r: { player: string; team: string; espnId: string | null }) =>
    r.espnId ?? `${normName(r.player)}|${normName(r.team)}`;
  for (const r of scorerRows) {
    if (r.player) mergedRows.set(rowKey(r), { ...r });
  }
  for (const r of playmakerRows) {
    if (!r.player) continue;
    const prev = mergedRows.get(rowKey(r));
    if (prev) {
      prev.assists = Math.max(prev.assists ?? 0, r.assists);
      prev.goals = Math.max(prev.goals, r.goals ?? 0);
      if (!prev.photo && r.photo) {
        prev.photo = r.photo;
        prev.photoKind = r.photoKind;
      }
    } else if (r.goals != null) {
      mergedRows.set(rowKey(r), { ...r, goals: r.goals });
    }
  }
  const rows = [...mergedRows.values()];
  const leagueLogo =
    payload?.leagues.find((x) => x.id === lg.id)?.logo ?? null;
  const portraits = [
    ...(payload?.scorers[lg.id] ?? []),
    ...(payload?.playmakers[lg.id] ?? []),
  ];
  return {
    seasonYear,
    candidates: rows
      .filter((r) => r.player && (r.goals > 0 || (r.assists ?? 0) > 0))
      .map((r) => {
        const portrait =
          portraits.find(
            (p) => r.espnId != null && p.espnId === r.espnId && p.photo,
          ) ??
          portraits.find(
            (p) =>
              normName(p.player) === normName(r.player) &&
              normName(p.team) === normName(r.team) &&
              p.photo,
          );
        return {
          player: r.player,
          photo: r.photo ?? portrait?.photo ?? null,
          photoKind: r.photo ? r.photoKind : (portrait?.photoKind ?? null),
          espnId: r.espnId,
          scores365Id: null,
          currentLeagueId: null,
          parts: [
            goldenPart(
              lg.id,
              lg.nameAr,
              leagueLogo,
              r.team,
              snapshotTeamCrest(payload, lg.id, r.team),
              r.goals,
              factor,
              r.assists,
            ),
          ],
        };
      }),
  };
}

interface Scores365StatsFeed {
  competitions?: Array<{ id?: number; imageVersion?: number }>;
  competitors?: Array<{ id?: number; name?: string; imageVersion?: number }>;
  stats?: {
    athletesStats?:
      | Array<{
          name?: string;
          rows?: Array<{
            entity?: {
              id?: number;
              name?: string;
              competitorId?: number;
              imageVersion?: number;
            };
            stats?: Array<{ typeId?: number; value?: string | number }>;
          }>;
        }>
      | {
          tables?: Array<{
            name?: string;
            rows?: Array<{
              entity?: {
                id?: number;
                name?: string;
                competitorId?: number;
                imageVersion?: number;
              };
              stats?: Array<{ typeId?: number; value?: string | number }>;
            }>;
          }>;
        };
  };
}

function scores365Image(
  kind: "Athletes" | "Competitors" | "Competitions",
  id: number,
  imageVersion: number | undefined,
): string {
  return `https://imagecache.365scores.com/image/upload/f_png,w_200,h_200,c_limit,q_auto:eco,dpr_2/v${imageVersion || 1}/${kind}/${id}`;
}

async function loadGolden365League(
  def: GoldenLeagueDef,
  leagueLogoOverride?: string | null,
): Promise<{ candidates: GoldenCandidate[]; leagueLogo: string | null }> {
  const data = await safe(
    fetchJson(
      `https://webws.365scores.com/web/stats/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&competitions=${def.scores365Id}`,
    ),
  );
  const feed = data as Scores365StatsFeed | null;
  const competition =
    feed?.competitions?.find((c) => c.id === def.scores365Id) ??
    feed?.competitions?.[0];
  const leagueLogo =
    leagueLogoOverride ??
    (competition
      ? scores365Image(
          "Competitions",
          def.scores365Id,
          competition.imageVersion,
        )
      : null);
  const athletes = feed?.stats?.athletesStats;
  const tables = Array.isArray(athletes) ? athletes : (athletes?.tables ?? []);
  const clubs = new Map(
    (feed?.competitors ?? [])
      .filter((c) => c.id != null)
      .map((c) => [c.id, c] as const),
  );
  // Goals, assists and the feed's own goals+assists table, by athlete
  // id. Each table names only its top twenty, so a scorer below the
  // assists cut-off (Amin Chiakha's 4 assists behind Norway's top-20
  // line of 5, verified 2026-12-13) gets his real assists as the
  // combined total minus his goals, and a pure playmaker his goals
  // the other way round — but only in a league that publishes an
  // assists table and only when the combined row agrees with what is
  // known: in leagues without assists (Cyprus, Lithuania, Wales…)
  // that combined table is partial and even falls below the goals
  // table, so their assists stay honestly unknown, as do Latvia's.
  const tableRows = (name: string, typeId: number) =>
    (tables.find((t) => t.name === name)?.rows ?? []).flatMap((row) => {
      const entity = row.entity;
      const raw = row.stats?.find((x) => x.typeId === typeId)?.value;
      return entity?.name && raw != null
        ? [{ entity, value: num(raw) }]
        : [];
    });
  const assistsRows = tableRows("Assists", 2);
  const byAthlete = new Map<
    string,
    {
      entity: { id?: number; name?: string; competitorId?: number; imageVersion?: number };
      goals: number | null;
      assists: number | null;
      combined: number | null;
    }
  >();
  const athleteKey = (entity: { id?: number; name?: string; competitorId?: number }) => {
    const club =
      entity.competitorId != null && entity.competitorId > 0
        ? clubs.get(entity.competitorId)
        : undefined;
    return entity.id != null
      ? `365-${entity.id}`
      : `${normName(entity.name ?? "")}|${normName(club?.name ?? "")}`;
  };
  const note = (
    rows: ReturnType<typeof tableRows>,
    field: "goals" | "assists" | "combined",
  ) => {
    for (const { entity, value } of rows) {
      const key = athleteKey(entity);
      const prev = byAthlete.get(key) ?? {
        entity,
        goals: null,
        assists: null,
        combined: null,
      };
      // A repeated athlete row keeps the larger real figure, and a
      // row that names his club beats one that does not.
      if (prev[field] == null || value > (prev[field] ?? 0)) {
        prev[field] = value;
      }
      if (
        (prev.entity.competitorId == null || prev.entity.competitorId <= 0) &&
        entity.competitorId != null &&
        entity.competitorId > 0
      ) {
        prev.entity = entity;
      }
      byAthlete.set(key, prev);
    }
  };
  note(tableRows("Goals", 1), "goals");
  note(assistsRows, "assists");
  if (assistsRows.length > 0) note(tableRows("Goals and Assists", 61), "combined");
  const candidates: GoldenCandidate[] = [];
  for (const row of byAthlete.values()) {
    let { goals, assists } = row;
    const { combined, entity } = row;
    if (combined != null) {
      if (goals != null && assists == null && combined >= goals) {
        assists = combined - goals;
      } else if (goals == null && assists != null && combined >= assists) {
        goals = combined - assists;
      }
    }
    // No real goals figure (an assists-only row the combined table
    // does not name, or a combined row with no split) — not guessed.
    if (!entity.name || goals == null || (goals <= 0 && (assists ?? 0) <= 0)) {
      continue;
    }
    const club =
      entity.competitorId != null && entity.competitorId > 0
        ? clubs.get(entity.competitorId)
        : undefined;
    candidates.push({
      player: entity.name,
      photo:
        entity.id != null
          ? scores365Image("Athletes", entity.id, entity.imageVersion)
          : null,
      photoKind: def.id === "botola" ? "botola" : "scores365",
      espnId: null,
      scores365Id: entity.id ?? null,
      currentLeagueId: null,
      parts: [
        goldenPart(
          def.id,
          def.nameAr,
          leagueLogo,
          club?.name ?? "",
          club?.id != null
            ? scores365Image("Competitors", club.id, club.imageVersion)
            : null,
          goals,
          def.factor,
          assists,
        ),
      ],
    });
  }
  return { candidates, leagueLogo };
}

async function loadGoldenLatvia(
  leagueLogo: string | null,
): Promise<GoldenCandidate[]> {
  const html = await safe(
    (async () => {
      const res = await fetch(
        "https://lff.lv/sacensibas/viriesi/virsliga/?tab=content_1_3",
        {
          headers: {
            "User-Agent": "Mozilla/5.0 (Muse football app)",
            Accept: "text/html",
          },
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    })(),
  );
  if (!html) return [];
  const start = html.indexOf('id="tabContent_1_2"');
  if (start < 0) return [];
  const end = html.indexOf('id="tabContent_1_3"', start);
  const section = html.slice(start, end > start ? end : undefined);
  const out: GoldenCandidate[] = [];
  const rowPattern =
    /<div class="photo"><img[^>]+src="([^"]+)"[^>]*><\/div><span>([^<]+?)\s*<span><\/div><div><div class="logo"><img[^>]+src="([^"]+)"[^>]*><\/div><span>([^<]+)<\/span><\/div><div><span>(\d+)<\/span>/g;
  for (const m of section.matchAll(rowPattern)) {
    const player = decodeXmlEntities(m[2] ?? "").trim();
    const team = decodeXmlEntities(m[4] ?? "").trim();
    const goals = Number(m[5]);
    if (!player || !Number.isFinite(goals) || goals <= 0) continue;
    out.push({
      player,
      photo: decodeXmlEntities(m[1] ?? "") || null,
      photoKind: "portrait",
      espnId: null,
      scores365Id: null,
      currentLeagueId: null,
      parts: [
        goldenPart(
          "lva.1",
          "الدوري اللاتفي",
          leagueLogo,
          team,
          decodeXmlEntities(m[3] ?? "") || null,
          goals,
          1,
        ),
      ],
    });
    if (out.length >= 25) break;
  }
  return out;
}

function goldenSameClub(a: string, b: string): boolean {
  const alias = (name: string) => {
    const n = normName(name);
    if (n === "psg") return "Paris Saint-Germain";
    if (n === "fc barcelona") return "Barcelona";
    if (n === "olympique de marseille") return "Marseille";
    if (n === "ogc nice") return "Nice";
    return name;
  };
  return sameClubName(alias(a), alias(b));
}

function mergeGoldenCandidates(
  candidates: GoldenCandidate[],
): GoldenCandidate[] {
  const out: GoldenCandidate[] = [];
  for (const candidate of candidates) {
    const existing = out.find(
      (x) =>
        (candidate.espnId != null && x.espnId === candidate.espnId) ||
        (candidate.scores365Id != null &&
          x.scores365Id === candidate.scores365Id),
    );
    if (!existing) {
      out.push(candidate);
      continue;
    }
    existing.espnId = existing.espnId ?? candidate.espnId;
    existing.scores365Id = existing.scores365Id ?? candidate.scores365Id;
    existing.currentLeagueId =
      existing.currentLeagueId ?? candidate.currentLeagueId;
    // A 365Scores portrait follows the athlete to his current club;
    // otherwise keep the first real current-kit portrait we have.
    if (
      candidate.photo &&
      (candidate.photoKind === "scores365" ||
        candidate.photoKind === "botola" ||
        !existing.photo)
    ) {
      existing.photo = candidate.photo;
      existing.photoKind = candidate.photoKind;
    }
    for (const part of candidate.parts) {
      const previous = existing.parts.find((p) => p.leagueId === part.leagueId);
      if (!previous) existing.parts.push(part);
      else if (part.goals > previous.goals) {
        Object.assign(previous, part);
      } else if (
        part.goals === previous.goals &&
        previous.assists == null &&
        part.assists != null
      ) {
        previous.assists = part.assists;
      }
    }
  }
  return out;
}

function goldenGoals(candidate: GoldenCandidate): number {
  return candidate.parts.reduce((sum, p) => sum + p.goals, 0);
}

function goldenPoints(candidate: GoldenCandidate): number {
  return candidate.parts.reduce((sum, p) => sum + (p.points ?? 0), 0);
}

async function goldenCurrentClub(
  candidate: GoldenCandidate,
): Promise<string | null> {
  if (candidate.scores365Id == null) return null;
  const data = await safe(
    fetchJson(
      `https://webws.365scores.com/web/search/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&query=${encodeURIComponent(candidate.player)}`,
    ),
  );
  const athletes =
    (
      data as {
        athletes?: Array<{ id?: number; clubName?: string }>;
      } | null
    )?.athletes ?? [];
  return athletes.find((a) => a.id === candidate.scores365Id)?.clubName ?? null;
}

async function addGoldenBigFivePart(
  candidate: GoldenCandidate,
  currentClub: string,
  payload: Payload | null,
  seasonYears: Map<string, number | null>,
): Promise<void> {
  let league: LeagueDef | null = null;
  let team = "";
  for (const id of GOLDEN_BIG_FIVE) {
    const standing = (payload?.standings[id] ?? []).find((r) =>
      goldenSameClub(r.team, currentClub),
    );
    if (standing) {
      league = LEAGUES.find((x) => x.id === id) ?? null;
      team = standing.team;
      break;
    }
  }
  if (!league?.espn || !team) return;
  candidate.currentLeagueId = league.id;
  if (candidate.parts.some((p) => p.leagueId === league?.id)) return;

  const search = await safe(
    fetchJson(
      `${ESPN_BASE}/common/v3/search?query=${encodeURIComponent(candidate.player)}&limit=8&type=player&sport=soccer`,
    ),
  );
  const items =
    (
      search as {
        items?: Array<{
          id?: string;
          displayName?: string;
          league?: string;
          teamRelationships?: Array<{
            displayName?: string;
            core?: { displayName?: string };
          }>;
        }>;
      } | null
    )?.items ?? [];
  const item = items.find(
    (x) =>
      x.id &&
      x.displayName &&
      samePlayerName(x.displayName, candidate.player) &&
      x.league === league?.id &&
      (x.teamRelationships ?? []).some((t) => {
        const club = t.core?.displayName ?? t.displayName ?? "";
        return club && goldenSameClub(team, club);
      }),
  );
  if (!item?.id) return;
  const now = new Date();
  const year =
    seasonYears.get(league.id) ??
    (now.getUTCMonth() >= 5 ? now.getUTCFullYear() : now.getUTCFullYear() - 1);
  const data = await safe(
    fetchJson(
      `${ESPN_CORE}/leagues/${league.espn}/seasons/${year}/types/1/athletes/${item.id}/statistics`,
    ),
  );
  const stats: Record<string, number> = {};
  const categories =
    (
      data as {
        splits?: {
          categories?: Array<{
            stats?: Array<{ name?: string; value?: number }>;
          }>;
        };
      } | null
    )?.splits?.categories ?? [];
  for (const category of categories) {
    for (const stat of category.stats ?? []) {
      if (stat.name && typeof stat.value === "number") {
        stats[stat.name] = stat.value;
      }
    }
  }
  const goals = stats.totalGoals ?? 0;
  if ((stats.appearances ?? 0) <= 0 || goals <= 0) return;
  candidate.espnId = candidate.espnId ?? item.id;
  candidate.parts.push(
    goldenPart(
      league.id,
      league.nameAr,
      payload?.leagues.find((x) => x.id === league?.id)?.logo ?? null,
      team,
      snapshotTeamCrest(payload, league.id, team),
      goals,
      2,
      stats.goalAssists ?? null,
    ),
  );
}

function goldenPrimaryPart(candidate: GoldenCandidate): GoldenPart {
  return (
    candidate.parts.find((p) => p.leagueId === candidate.currentLeagueId) ??
    [...candidate.parts].sort(
      (a, b) =>
        (b.points ?? b.goals) - (a.points ?? a.goals) || b.goals - a.goals,
    )[0] ??
    goldenPart("", "", null, "", null, 0, null)
  );
}

async function finishGoldenRows(
  ctx: Ctx,
  candidates: GoldenCandidate[],
  europe: boolean,
): Promise<GoldenRow[]> {
  const rows: GoldenRow[] = candidates.map((candidate) => {
    const primary = goldenPrimaryPart(candidate);
    const parts = [...candidate.parts]
      .sort(
        (a, b) =>
          (b.points ?? b.goals) - (a.points ?? a.goals) || b.goals - a.goals,
      )
      .map((p) =>
        europe ? p : { ...p, factor: null, points: null },
      );
    return {
      id:
        candidate.espnId != null
          ? `espn-${candidate.espnId}`
          : candidate.scores365Id != null
            ? `365-${candidate.scores365Id}`
            : `name-${fnv1a(`${normName(candidate.player)}|${candidate.parts.map((p) => p.leagueId).join(",")}`)}`,
      player: candidate.player,
      team: primary.team,
      leagueId: primary.leagueId,
      leagueNameAr: primary.leagueNameAr,
      leagueLogo: primary.leagueLogo,
      crest: primary.crest,
      photo: candidate.photo,
      photoKind: candidate.photoKind,
      goals: goldenGoals(candidate),
      assists: candidate.parts.some((part) => part.assists == null)
        ? null
        : candidate.parts.reduce((sum, part) => sum + (part.assists ?? 0), 0),
      total:
        goldenGoals(candidate) +
        candidate.parts.reduce((sum, part) => sum + (part.assists ?? 0), 0),
      factor:
        europe && candidate.parts.length === 1
          ? (candidate.parts[0]?.factor ?? null)
          : null,
      points: europe ? goldenPoints(candidate) : null,
      espnId: candidate.espnId,
      parts,
    };
  });

  const remote = (url: string | null) =>
    url && /^https?:\/\//i.test(url) ? url : null;
  const owned = await ownImages(ctx, [
    ...rows.flatMap((r) => [
      remote(r.photo),
      remote(r.crest),
      remote(r.leagueLogo),
      ...r.parts.flatMap((p) => [remote(p.crest), remote(p.leagueLogo)]),
    ]),
  ]);
  const finishImage = (url: string | null) =>
    !url ? null : remote(url) ? (owned.get(url) ?? null) : url;
  for (const row of rows) {
    row.photo = finishImage(row.photo);
    row.crest = finishImage(row.crest);
    row.leagueLogo = finishImage(row.leagueLogo);
    for (const part of row.parts) {
      part.crest = finishImage(part.crest);
      part.leagueLogo = finishImage(part.leagueLogo);
    }
    if (!row.photo) row.photoKind = null;
  }

  // Only a displayed player whose source portrait would not download
  // gets the existing current-club cutout search. Saudi Arabia stays
  // out: TheSportsDB can list the new club under an old shirt there.
  await Promise.all(
    rows
      .filter((r) => !r.photo && r.team && r.leagueId !== "ksa.1")
      .map(async (row) => {
        const hit = await cachedPlayerPhoto(ctx, row.player, row.team, null);
        const photo = hit ? await ownImage(ctx, hit.url) : null;
        if (hit && photo) {
          row.photo = photo;
          row.photoKind = hit.kind;
        }
      }),
  );
  return rows;
}

// World scorers only: the 365Scores statistics feed can carry a
// second, older athlete entity for the same player in the same
// league (verified live 2026-12-13 in Lithuania: Nikola Petković
// with 12 goals at FK Zalgiris and again with 9 and no club), which
// would list a man who does not exist as a separate scorer. A
// club-less part is dropped when the same name in the same league
// has a part with a real club, repeated parts for the same name,
// league and club keep only the larger real figure, and a part with
// no goals never ranks in a goals-only list. A lone club-less row
// stays club-less rather than being given the club its athlete
// search names now, which is often the club he left the league for.
function cleanWorldCandidates(
  candidates: GoldenCandidate[],
): GoldenCandidate[] {
  const nameKey = (candidate: GoldenCandidate) =>
    normName(candidate.player) || candidate.player.trim().toLowerCase();
  const namedLeagues = new Set<string>();
  const bestNamedPart = new Map<string, number>();
  for (const candidate of candidates) {
    for (const part of candidate.parts) {
      if (!part.team) continue;
      namedLeagues.add(`${nameKey(candidate)}|${part.leagueId}`);
      const key = `${nameKey(candidate)}|${part.leagueId}|${normName(part.team)}`;
      bestNamedPart.set(
        key,
        Math.max(bestNamedPart.get(key) ?? 0, part.goals),
      );
    }
  }
  const seen = new Set<string>();
  const out: GoldenCandidate[] = [];
  for (const candidate of candidates) {
    candidate.parts = candidate.parts.filter((part) => {
      if (part.goals <= 0) return false;
      if (!part.team && namedLeagues.has(`${nameKey(candidate)}|${part.leagueId}`)) {
        return false;
      }
      const key = `${nameKey(candidate)}|${part.leagueId}|${normName(part.team)}`;
      if (part.team && part.goals < (bestNamedPart.get(key) ?? 0)) {
        return false;
      }
      const signature = `${key}|${part.goals}`;
      if (seen.has(signature)) return false;
      seen.add(signature);
      return true;
    });
    if (candidate.player.trim() && candidate.parts.length > 0) {
      out.push(candidate);
    }
  }
  return out;
}

async function loadGoldenBoot(ctx: Ctx): Promise<GoldenBoot> {
  const cacheKey = "golden_boot_v5";
  const cachedRow = await readSnapshotRow(ctx, cacheKey);
  let stale: GoldenBoot | null = null;
  if (cachedRow) {
    try {
      stale = goldenBootResponse.parse(JSON.parse(cachedRow.payload));
      if (Date.now() - cachedRow.fetchedAt.getTime() < 30 * 60 * 1000) {
        return stale;
      }
    } catch {
      stale = null;
    }
  }

  const snapshotRow = await readSnapshotRow(ctx, SNAPSHOT_KEY);
  let payload: Payload | null = null;
  if (snapshotRow) {
    try {
      payload = payloadSchema.parse(JSON.parse(snapshotRow.payload));
    } catch {
      payload = null;
    }
  }

  const bigFiveDefs = GOLDEN_BIG_FIVE.map((id) =>
    LEAGUES.find((x) => x.id === id),
  ).filter((x): x is LeagueDef => x != null);
  const saudiDef = LEAGUES.find((x) => x.id === "ksa.1");
  const botolaLogo =
    payload?.leagues.find((x) => x.id === "botola")?.logo ?? null;

  const [bigFive, saudi, extra, identity, botola] = await Promise.all([
    Promise.all(
      bigFiveDefs.map((lg) => loadGoldenEspnLeague(lg, payload, 2)),
    ),
    saudiDef
      ? loadGoldenEspnLeague(saudiDef, payload, null)
      : Promise.resolve({ candidates: [], seasonYear: null }),
    Promise.all(GOLDEN_EUROPE_365.map((def) => loadGolden365League(def))),
    Promise.all(GOLDEN_365_IDENTITY.map((def) => loadGolden365League(def))),
    loadGolden365League(
      { id: "botola", nameAr: "البطولة المغربية", factor: null, scores365Id: 557 },
      botolaLogo,
    ),
  ]);

  const latviaIndex = GOLDEN_EUROPE_365.findIndex((d) => d.id === "lva.1");
  const latvia = await loadGoldenLatvia(extra[latviaIndex]?.leagueLogo ?? null);

  // Bridge ESPN and 365Scores identities in the big five, exact name
  // at the same club only.
  bigFive.forEach((league, leagueIndex) => {
    const identities = identity[leagueIndex]?.candidates ?? [];
    for (const candidate of league.candidates) {
      const part = candidate.parts[0];
      const hit = identities.find(
        (x) =>
          x.scores365Id != null &&
          samePlayerName(x.player, candidate.player) &&
          part != null &&
          goldenSameClub(part.team, x.parts[0]?.team ?? ""),
      );
      if (hit) candidate.scores365Id = hit.scores365Id;
    }
  });

  const clone = (candidates: GoldenCandidate[]) =>
    JSON.parse(JSON.stringify(candidates)) as GoldenCandidate[];
  const extraCandidates = extra.flatMap((league, i) =>
    GOLDEN_EUROPE_365[i]?.id === "lva.1" ? [] : league.candidates,
  );
  let europeCandidates = mergeGoldenCandidates([
    ...clone(bigFive.flatMap((x) => x.candidates)),
    ...extraCandidates,
    ...latvia,
  ]);

  const seasonYears = new Map(
    bigFiveDefs.map((lg, i) => [lg.id, bigFive[i]?.seasonYear ?? null]),
  );
  const leading = [...europeCandidates]
    .sort(
      (a, b) =>
        goldenPoints(b) - goldenPoints(a) ||
        goldenGoals(b) - goldenGoals(a) ||
        a.player.localeCompare(b.player),
    )
    .slice(0, 55);
  await Promise.all(
    leading.map(async (candidate) => {
      const currentClub = await goldenCurrentClub(candidate);
      if (!currentClub) return;
      const currentPart = candidate.parts.find(
        (p) => p.team && goldenSameClub(p.team, currentClub),
      );
      if (currentPart) candidate.currentLeagueId = currentPart.leagueId;
      await addGoldenBigFivePart(
        candidate,
        currentClub,
        payload,
        seasonYears,
      );
    }),
  );
  europeCandidates = mergeGoldenCandidates(europeCandidates);

  const missingEurope = GOLDEN_EUROPE_365.filter((def, i) =>
    def.id === "lva.1" ? latvia.length === 0 : (extra[i]?.candidates.length ?? 0) === 0,
  ).map((def) => def.nameAr);
  const missingWorldCore = [
    ...bigFiveDefs
      .filter((_lg, i) => (bigFive[i]?.candidates.length ?? 0) === 0)
      .map((lg) => lg.nameAr),
    ...(saudi.candidates.length === 0 ? ["الدوري السعودي"] : []),
    ...(botola.candidates.length === 0 ? ["البطولة المغربية"] : []),
  ];
  if (stale && missingWorldCore.length > 0) return stale;
  // The world list now spans the European leagues too, so it names
  // the ones whose source publishes no scorer table as honestly as
  // the European race does; only a core source failing keeps the
  // previous copy above.
  const missingWorld = [...missingWorldCore, ...missingEurope];

  const europeTop = europeCandidates
    .sort(
      (a, b) =>
        goldenPoints(b) - goldenPoints(a) ||
        goldenGoals(b) - goldenGoals(a) ||
        a.player.localeCompare(b.player),
    )
    .slice(0, 25);
  // World scorers: exactly the European race's domestic leagues
  // plus Saudi Arabia and the Botola, ranked by league goals only.
  // The European pass above only checked its own points leaders for
  // their current club, so the goals contenders here (a 15-goal
  // scorer in a x1 league is nowhere near that points cut-off) and
  // the Botola leader get the same athlete-id check on this cloned
  // pool: a current club that matches a part becomes the displayed
  // club, and a real big-five part below ESPN's fifty-player list
  // joins the total instead of the old club being shown alone. The
  // European race and contributions keep their own untouched pools.
  const byWorldGoals = (a: GoldenCandidate, b: GoldenCandidate) =>
    goldenGoals(b) - goldenGoals(a) || a.player.localeCompare(b.player);
  const botolaGoals = (candidate: GoldenCandidate) =>
    candidate.parts
      .filter((part) => part.leagueId === "botola")
      .reduce((total, part) => total + part.goals, 0);
  let worldPool = cleanWorldCandidates(
    mergeGoldenCandidates([
      ...clone(europeCandidates),
      ...clone(saudi.candidates),
      ...clone(botola.candidates),
    ]),
  ).sort(byWorldGoals);
  const worldBotolaLeader = worldPool
    .filter((candidate) => botolaGoals(candidate) > 0)
    .sort(
      (a, b) =>
        botolaGoals(b) - botolaGoals(a) ||
        goldenGoals(b) - goldenGoals(a) ||
        a.player.localeCompare(b.player),
    )[0];
  const worldContenders = worldPool.slice(0, 60);
  if (worldBotolaLeader && !worldContenders.includes(worldBotolaLeader)) {
    worldContenders.push(worldBotolaLeader);
  }
  await Promise.all(
    worldContenders
      .filter(
        (candidate) =>
          candidate.scores365Id != null && candidate.currentLeagueId == null,
      )
      .map(async (candidate) => {
        const currentClub = await goldenCurrentClub(candidate);
        if (!currentClub) return;
        const currentPart = candidate.parts.find(
          (p) => p.team && goldenSameClub(p.team, currentClub),
        );
        if (currentPart) candidate.currentLeagueId = currentPart.leagueId;
        await addGoldenBigFivePart(
          candidate,
          currentClub,
          payload,
          seasonYears,
        );
      }),
  );
  worldPool = cleanWorldCandidates(mergeGoldenCandidates(worldPool)).sort(
    byWorldGoals,
  );
  const worldCandidates = worldPool;
  const worldTop = worldCandidates.slice(0, 25);
  const botolaLeaderCandidate = worldCandidates
    .filter((candidate) => botolaGoals(candidate) > 0)
    .sort(
      (a, b) =>
        botolaGoals(b) - botolaGoals(a) ||
        goldenGoals(b) - goldenGoals(a) ||
        a.player.localeCompare(b.player),
    )[0];
  const botolaLeaderRank = botolaLeaderCandidate
    ? worldCandidates.indexOf(botolaLeaderCandidate) + 1
    : null;

  // Contributions cover exactly what the two races cover together —
  // every European top division plus Saudi Arabia and the Botola —
  // merged by the same athlete ids, so a scorer from a smaller
  // league (Amin Chiakha in Norway) ranks here on his real goals
  // and assists, and a league whose source publishes no assists
  // contributes its goals with the assists left unknown.
  const contributionTop = mergeGoldenCandidates([
    ...clone(europeCandidates),
    ...clone(saudi.candidates),
    ...clone(botola.candidates),
  ])
    .map((candidate) => ({
      candidate,
      total:
        goldenGoals(candidate) +
        candidate.parts.reduce((sum, part) => sum + (part.assists ?? 0), 0),
    }))
    .filter((x) => x.total > 0)
    .sort(
      (a, b) =>
        b.total - a.total ||
        goldenGoals(b.candidate) - goldenGoals(a.candidate) ||
        a.candidate.player.localeCompare(b.candidate.player),
    )
    .slice(0, 20)
    .map((x) => x.candidate);

  const [europe, world, contributions, botolaLeaderRows] = await Promise.all([
    finishGoldenRows(ctx, europeTop, true),
    finishGoldenRows(ctx, worldTop, false),
    finishGoldenRows(ctx, contributionTop, false),
    botolaLeaderCandidate && botolaLeaderRank != null && botolaLeaderRank > 25
      ? finishGoldenRows(ctx, [botolaLeaderCandidate], false)
      : Promise.resolve([]),
  ]);
  const result: GoldenBoot = {
    asOf: new Date().toISOString(),
    europe,
    world,
    contributions,
    botolaLeader: botolaLeaderRows[0] ?? null,
    botolaLeaderRank: botolaLeaderRows[0] ? botolaLeaderRank : null,
    missingEurope,
    missingWorld,
  };
  if (europe.length > 0 && world.length > 0) {
    await writeSnapshot(ctx, cacheKey, result);
  }
  return result;
}

// The exact displayed scorer row for a player page fallback. The race
// cache is read as-is, stale or fresh: opening a player must never
// trigger the whole multi-league race again.
async function goldenBootCachedPlayer(
  ctx: Ctx,
  playerName: string,
  teamName: string,
): Promise<GoldenRow | null> {
  const row = await readSnapshotRow(ctx, "golden_boot_v5");
  if (!row) return null;
  let golden: GoldenBoot;
  try {
    golden = goldenBootResponse.parse(JSON.parse(row.payload));
  } catch {
    return null;
  }
  const rows = [
    ...golden.europe,
    ...golden.world,
    ...(golden.botolaLeader ? [golden.botolaLeader] : []),
  ];
  return (
    rows.find(
      (candidate) =>
        samePlayerName(candidate.player, playerName) &&
        (!teamName ||
          goldenSameClub(candidate.team, teamName) ||
          candidate.parts.some((part) => goldenSameClub(part.team, teamName))),
    ) ?? null
  );
}


// ---------------------------------------------------------------------------
// «المزيد» leagues: the catalogue behind the main-leagues strip, and one
// extra league's table / scorers / playmakers fetched on demand from the
// same ESPN feeds the snapshot uses, with the same current-kit player
// portraits and owned images. Cached in the snapshots table — the
// catalogue (badges only) for a day, a league's data for half an hour —
// and a failed refetch never replaces a stored copy.

const moreLeaguesResponse = z.object({ leagues: z.array(leagueObj) });

const extraLeagueResponse = z.object({
  league: leagueObj,
  standings: z.array(standingRow),
  scorers: z.array(scorerRow),
  playmakers: z.array(playmakerRow),
});

type ExtraLeague = z.infer<typeof extraLeagueResponse>;

async function espnLeagueBadge(slug: string): Promise<string | null> {
  const board = (await safe(
    fetchJson(`${ESPN_BASE}/site/v2/sports/soccer/${slug}/scoreboard`),
  )) as EspnScoreboard | null;
  const href = board?.leagues?.[0]?.logos?.[0]?.href ?? null;
  if (!href || href.includes("default-team-logo")) return null;
  return href.replace(/^http:/, "https:");
}

async function loadMoreLeagues(
  ctx: Ctx,
): Promise<z.infer<typeof moreLeaguesResponse>> {
  const key = "more_leagues_v2";
  const row = await readSnapshotRow(ctx, key);
  let stale: z.infer<typeof moreLeaguesResponse> | null = null;
  if (row) {
    try {
      stale = moreLeaguesResponse.parse(JSON.parse(row.payload));
    } catch {
      stale = null;
    }
    if (stale && Date.now() - row.fetchedAt.getTime() < 24 * 3600 * 1000) {
      return stale;
    }
  }
  const badges = await Promise.all(
    EXTRA_LEAGUES.map((lg) => espnLeagueBadge(lg.espn ?? lg.id)),
  );
  // A catalogue whose badges mostly failed to answer is a source hiccup,
  // not a new truth: keep the stored one.
  if (stale && badges.filter(Boolean).length < EXTRA_LEAGUES.length / 2) {
    return stale;
  }
  const imgMap = await ownImages(ctx, badges);
  const out = {
    leagues: EXTRA_LEAGUES.map((lg, i) => ({
      id: lg.id,
      nameAr: lg.nameAr,
      nameEn: lg.nameEn,
      logo: swapUrl(imgMap, badges[i] ?? null),
    })),
  };
  await writeSnapshot(ctx, key, out);
  return out;
}

async function loadExtraLeague(ctx: Ctx, leagueId: string): Promise<ExtraLeague> {
  const lg = EXTRA_LEAGUES.find((x) => x.id === leagueId);
  if (!lg) throw new Error("هذا الدوري غير موجود في قائمة المزيد");
  // v2: scorers and playmakers the other-league photo stage filled.
  const key = `extra_league_v2_${lg.id}`;
  const row = await readSnapshotRow(ctx, key);
  let stale: ExtraLeague | null = null;
  if (row) {
    try {
      stale = extraLeagueResponse.parse(JSON.parse(row.payload));
    } catch {
      stale = null;
    }
    if (stale && Date.now() - row.fetchedAt.getTime() < 30 * 60 * 1000) {
      return stale;
    }
  }
  const slug = lg.espn ?? lg.id;
  const [standingsData, statsData, badge] = await Promise.all([
    safe(fetchJson(`${ESPN_BASE}/v2/sports/soccer/${slug}/standings`)),
    safe(fetchJson(`${ESPN_BASE}/site/v2/sports/soccer/${slug}/statistics`)),
    espnLeagueBadge(slug),
  ]);
  const standings = standingsData ? parseEspnStandings(standingsData) : [];
  const scorers = statsData ? parseEspnScorers(statsData) : [];
  const playmakers = statsData ? parseEspnPlaymakers(statsData) : [];
  if (standings.length === 0 && scorers.length === 0) {
    if (stale) return stale;
    throw new Error("تعذّر جلب بيانات هذا الدوري، حاول مرة أخرى بعد قليل");
  }
  // The same current-kit portraits the snapshot's leaders get.
  await fillLeaderPhotos(ctx, {
    leagues: [],
    matches: [],
    standings: {},
    scorers: { [lg.id]: scorers },
    playmakers: { [lg.id]: playmakers },
    news: [],
  });
  const imgMap = await ownImages(ctx, [
    badge,
    ...standings.map((r) => r.logo),
    ...scorers.map((r) => r.photo),
    ...playmakers.map((r) => r.photo),
  ]);
  for (const r of standings) r.logo = swapUrl(imgMap, r.logo);
  for (const r of [...scorers, ...playmakers]) {
    r.photo = ownedOnly(imgMap, r.photo);
    if (!r.photo) r.photoKind = null;
  }
  const out: ExtraLeague = {
    league: {
      id: lg.id,
      nameAr: lg.nameAr,
      nameEn: lg.nameEn,
      logo: swapUrl(imgMap, badge),
    },
    standings,
    scorers,
    playmakers,
  };
  await writeSnapshot(ctx, key, out);
  return out;
}

// ---------------------------------------------------------------------------
// Smart-search index: every club in the leagues the app covers (the eight
// snapshot leagues plus the «المزيد» catalogue) and every senior squad
// player of those clubs. Clubs and their real refs come from the app's own
// snapshot / ESPN tables, so a suggestion can only ever open a team the
// app really has; squads come from the same 365Scores public feed the
// Botola and Saudi squads already use (one stats call naming a
// competition's clubs, one squads call for all of them — verified live
// 2026-12-13 for all 26 competitions, staff rows excluded by position).
// A 365Scores club is accepted only when it matches a club in that
// league's real table, domestic leagues claim their clubs before Europe,
// and the whole index is one snapshot row held for twelve hours. Player
// portraits and extra-league crests are owned on demand for the handful
// of suggestions actually shown, never thousands up front.

const searchIndexResponse = z.object({
  teams: z.array(
    z.object({
      leagueId: z.string(),
      teamId: z.string(),
      name: z.string(),
      logo: z.string().nullable(),
    }),
  ),
  // [player name, team index, 365Scores athlete id, portrait version]
  players: z.array(z.tuple([z.string(), z.number(), z.number(), z.number()])),
});

type SearchIndex = z.infer<typeof searchIndexResponse>;

// 365Scores competition ids, verified live 2026-12-13 through its search
// and stats feeds (each answering with that league's full club list).
const SEARCH_365_LEAGUES: Record<string, number> = {
  botola: 557,
  "eng.1": 7,
  "esp.1": 11,
  "ita.1": 17,
  "ger.1": 25,
  "fra.1": 35,
  "ksa.1": 649,
  "por.1": 73,
  "ned.1": 57,
  "bel.1": 98,
  "tur.1": 78,
  "sco.1": 61,
  "gre.1": 84,
  "aut.1": 111,
  "eng.2": 1,
  "esp.2": 12,
  "ita.2": 18,
  "ger.2": 26,
  "fra.2": 36,
  "mex.1": 141,
  "bra.1": 113,
  "jpn.1": 147,
  "aus.1": 151,
  "uefa.champions": 572,
  "uefa.europa": 573,
  "uefa.europa.conf": 7685,
};

// Domestic leagues first, Europe last: a club belongs to its own league
// in search, and Europe only adds the clubs no domestic table here has.
const SEARCH_LEAGUE_ORDER = Object.keys(SEARCH_365_LEAGUES);

// 365Scores spellings no token rule can reach, mapped to the table's own
// spelling (checked against the live club lists, 2026-12-13).
const SEARCH_CLUB_ALIASES: Record<string, string> = {
  "hamburger sv": "hamburg sv",
  "al faysaly": "al faisaly",
  "al hazm": "al hazem",
  "slavia praha": "slavia prague",
  "sparta praha": "sparta prague",
  "hapoel beer sheva": "hapoel beer",
  "red bull salzburg": "rb salzburg",
  "fk crvena zvezda": "red star belgrade",
  aarhus: "agf",
  hearts: "heart of midlothian",
  stvv: "sint truidense",
  "inter escaldes": "inter d escaldes",
  viseu: "academico de viseu",
  "nacional madeira": "c d nacional",
  "krc genk": "racing genk",
  "la louviere centre": "raal la louviere",
  "lommel united": "lommel sk",
  "sk beveren": "waasland beveren",
  "erzurumspor fk": "erzurum bb",
  "asteras tripolis": "asteras tripoli",
  "scr altach": "sc rheindorf altach",
  wolves: "wolverhampton wanderers",
  "west brom": "west bromwich albion",
  "sheffield utd": "sheffield united",
  qpr: "queens park rangers",
  "celta vigo b": "rc celta fortuna",
  "real sociedad b": "real sociedad ii",
  chivas: "guadalajara",
  "santos laguna": "santos",
  "atletico mineiro": "atletico mg",
  "jef united chiba": "jef united ichihara chiba",
  "n e c nijmegen": "nec nijmegen",
  "fc copenhagen": "f c kobenhavn",
};

interface Search365Club {
  id?: number;
  name?: string;
  longName?: string;
}

const SEARCH_CLUB_STOP = new Set([
  "fc", "cf", "sc", "ac", "as", "cd", "rc", "ud", "sd", "ca", "sk", "fk",
  "club", "de", "da", "do", "la", "el", "al", "the", "of", "1", "sv",
  "vfl", "tsv", "rb", "us", "nk", "kf", "cs", "aif", "ksv", "kvc", "kv",
]);

function searchClubTokens(name: string): Set<string> {
  const norm = normName(name);
  const canonical = CLUB_NAME_ALIASES[norm] ?? norm;
  const tokens = canonical
    .split(" ")
    .filter((t) => t && !SEARCH_CLUB_STOP.has(t));
  return new Set(tokens.length > 0 ? tokens : canonical.split(" ").filter(Boolean));
}

function searchClubSubset(a: string, b: string): boolean {
  const ta = searchClubTokens(a);
  const tb = searchClubTokens(b);
  if (ta.size === 0 || tb.size === 0) return false;
  const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  return [...small].every((t) => big.has(t));
}

// Match one league's 365Scores clubs to its real table rows: exact and
// verified aliases first, then the app's own club-name rule, then a
// relaxed token rule — the looser passes only when the match is unique,
// so Paris FC can never take Paris Saint-Germain's squad.
function matchSearchClubs(
  leagueId: string,
  rows: StandingRow[],
  clubs: Search365Club[],
): Map<string, number> {
  const matched = new Map<string, number>();
  const taken = new Set<number>();
  const namesOf = (club: Search365Club) =>
    [club.name, club.longName].filter((n): n is string => !!n);
  const claim = (row: StandingRow, club: Search365Club) => {
    if (club.id == null || matched.has(row.team) || taken.has(club.id)) return;
    matched.set(row.team, club.id);
    taken.add(club.id);
  };
  if (leagueId === "botola") {
    for (const row of rows) {
      const id = botola365Id(row.teamId, row.team);
      const club = clubs.find((c) => c.id === id);
      if (club) claim(row, club);
    }
    return matched;
  }
  for (const club of clubs) {
    for (const name of namesOf(club)) {
      const norm = normName(name);
      const wanted = SEARCH_CLUB_ALIASES[norm] ?? norm;
      const row = rows.find((r) => normName(r.team) === wanted);
      if (row) {
        claim(row, club);
        break;
      }
    }
  }
  const passes: Array<(row: StandingRow, club: Search365Club) => boolean> = [
    (row, club) => namesOf(club).some((n) => sameClubName(row.team, n)),
    (row, club) => namesOf(club).some((n) => searchClubSubset(row.team, n)),
  ];
  for (const pass of passes) {
    for (const club of clubs) {
      if (club.id == null || taken.has(club.id)) continue;
      const candidates = rows.filter(
        (row) => !matched.has(row.team) && pass(row, club),
      );
      if (candidates.length === 1 && candidates[0]) claim(candidates[0], club);
    }
  }
  return matched;
}

async function searchLeagueRows(
  ctx: Ctx,
  leagueId: string,
  snapshot: Payload | null,
): Promise<StandingRow[]> {
  const main = snapshot?.standings[leagueId];
  if (main && main.length > 0) return main;
  const extra = EXTRA_LEAGUES.find((lg) => lg.id === leagueId);
  if (!extra) return main ?? [];
  // A «المزيد» league already opened keeps its table (and owned crests)
  // in the snapshots table; only a league nobody opened asks ESPN.
  const cached = await readSnapshotRow(ctx, `extra_league_v2_${leagueId}`);
  if (cached) {
    try {
      const rows = extraLeagueResponse.parse(JSON.parse(cached.payload)).standings;
      if (rows.length > 0) return rows;
    } catch {
      // fall through to ESPN
    }
  }
  const data = await safe(
    fetchJson(
      `${ESPN_BASE}/v2/sports/soccer/${extra.espn ?? extra.id}/standings`,
    ),
  );
  return data ? parseEspnStandings(data) : [];
}

async function loadSearchIndex(ctx: Ctx): Promise<SearchIndex> {
  const key = "search_index_v3";
  const row = await readSnapshotRow(ctx, key);
  let stale: SearchIndex | null = null;
  if (row) {
    try {
      stale = searchIndexResponse.parse(JSON.parse(row.payload));
    } catch {
      stale = null;
    }
    if (stale && Date.now() - row.fetchedAt.getTime() < 12 * 3600 * 1000) {
      return stale;
    }
  }
  const snapshotRow = await readSnapshotRow(ctx, SNAPSHOT_KEY);
  let snapshot: Payload | null = null;
  if (snapshotRow) {
    try {
      snapshot = payloadSchema.parse(JSON.parse(snapshotRow.payload));
    } catch {
      snapshot = null;
    }
  }
  if (!snapshot) return stale ?? { teams: [], players: [] };

  const feed =
    "https://webws.365scores.com/web";
  const params = "appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1";
  const leagues = await Promise.all(
    SEARCH_LEAGUE_ORDER.map(async (leagueId) => {
      const competitionId = SEARCH_365_LEAGUES[leagueId];
      const [rows, stats] = await Promise.all([
        searchLeagueRows(ctx, leagueId, snapshot),
        safe(fetchJson(`${feed}/stats/?${params}&competitions=${competitionId}`)),
      ]);
      const clubs =
        (stats as { competitors?: Search365Club[] } | null)?.competitors ?? [];
      const ids = clubs.flatMap((c) => (c.id != null ? [c.id] : []));
      const squadsData =
        ids.length > 0
          ? await safe(
              fetchJson(`${feed}/squads/?${params}&competitors=${ids.join(",")}`),
            )
          : null;
      const squads =
        (
          squadsData as {
            squads?: Array<{ competitorId?: number; athletes?: Scores365Athlete[] }>;
          } | null
        )?.squads ?? [];
      return { leagueId, rows, clubs, squads };
    }),
  );

  const teams: SearchIndex["teams"] = [];
  const players: SearchIndex["players"] = [];
  const claimed = new Set<string>();
  const seenAthletes = new Set<number>();
  for (const league of leagues) {
    // Only Europe gives up a club its domestic league already claimed:
    // Santos in Mexico and Santos in Brazil are two real clubs.
    const rows = league.rows.filter(
      (r) =>
        r.team &&
        !(league.leagueId.startsWith("uefa.") && claimed.has(r.team)),
    );
    const matched = matchSearchClubs(league.leagueId, rows, league.clubs);
    for (const row of rows) {
      claimed.add(row.team);
      const teamIndex = teams.length;
      teams.push({
        leagueId: league.leagueId,
        teamId: row.teamId ?? "",
        name: row.team,
        logo: row.logo,
      });
      const clubId = matched.get(row.team);
      if (clubId == null) continue;
      const athletes =
        league.squads.find((s) => s.competitorId === clubId)?.athletes ?? [];
      for (const athlete of athletes) {
        if (
          !athlete.name ||
          athlete.id == null ||
          athlete.clubId !== clubId ||
          athlete.position?.id == null ||
          athlete.position.id < 1 ||
          athlete.position.id > 4 ||
          seenAthletes.has(athlete.id)
        ) {
          continue;
        }
        seenAthletes.add(athlete.id);
        players.push([
          athlete.name,
          teamIndex,
          athlete.id,
          athlete.imageVersion ?? 1,
        ]);
      }
    }
  }
  const out: SearchIndex = { teams, players };
  // A partial answer from a hiccuping feed never replaces a full index.
  if (stale && players.length < stale.players.length * 0.7) return stale;
  if (teams.length > 300 && players.length > 6000) {
    await writeSnapshot(ctx, key, out);
  }
  return out;
}

const searchImagesResponse = z.object({
  images: z.array(
    z.object({ url: z.string(), owned: z.string().nullable() }),
  ),
});

const languageNewsResponse = z.object({
  news: z.array(newsItem),
  asOf: z.string(),
});


// ---------------------------------------------------------------------------
// Real transfer cards for the الانتقالات tab, from the same 365Scores feed
// the app already trusts for squads and portraits (checked live
// 2026-12-13: /web/transfers/ answers per competition with every move's
// player, origin and target clubs, date, position, status and price —
// a fee like "£124.2M", "Loan", "Free transfer", "Back from loan" or "-"
// when no fee is published). Confirmed player moves and rumours stay in
// separate lists so a rumour is never dressed as a done deal; coaches
// (position 0), contract extensions and sackings never enter. Nothing
// is estimated: a move whose price the feed does not publish stays
// «غير معلنة». Portraits and crests are the feed's own, owned in
// ctx.blobs under the same URLs the squad pass already caches.

const transferCard = z.object({
  id: z.string(),
  player: z.string(),
  photo: z.string().nullable(),
  // 1 keeper, 2 defence, 3 midfield, 4 attack (the feed's own line).
  position: z.number(),
  date: z.string(),
  from: z.object({ name: z.string(), logo: z.string().nullable() }),
  to: z.object({ name: z.string(), logo: z.string().nullable() }),
  kind: z.enum(["transfer", "loan", "free", "return", "unknown"]),
  // The feed's own fee string ("£124.2M"); null when it publishes none.
  fee: z.string().nullable(),
  leagueId: z.string().nullable(),
});

const transfersResponse = z.object({
  latest: z.array(transferCard),
  top: z.array(transferCard),
  rumors: z.array(transferCard),
  asOf: z.string(),
});

type TransferCard = z.infer<typeof transferCard>;

// The leagues whose windows the tab covers: the Botola, the big five,
// Saudi Arabia, Portugal, the Netherlands and Turkey (365Scores ids,
// the ones the search index verified live).
const TRANSFER_LEAGUES: Record<number, string> = {
  557: "botola",
  7: "eng.1",
  11: "esp.1",
  17: "ita.1",
  25: "ger.1",
  35: "fra.1",
  649: "ksa.1",
  73: "por.1",
  57: "ned.1",
  78: "tur.1",
};

interface Scores365TransfersFeed {
  transfers?: Array<{
    id?: number;
    type?: number;
    origin?: number;
    target?: number;
    time?: string;
    price?: string;
    athleteId?: number;
    statusId?: number;
    positionId?: number;
    ImageVersion?: number;
  }>;
  competitors?: Array<{
    id?: number;
    name?: string;
    imageVersion?: number;
    mainCompetitionId?: number;
  }>;
  athletes?: Array<{ id?: number; name?: string; imageVersion?: number }>;
}

function transferFeeValue(price: string): number {
  const m = /^[£€$]([\d.]+)([MK])$/i.exec(price.trim());
  if (!m) return 0;
  return Number(m[1]) * ((m[2] ?? "").toUpperCase() === "M" ? 1000 : 1);
}

async function loadTransfers(
  ctx: Ctx,
): Promise<z.infer<typeof transfersResponse> | null> {
  const competitions = Object.keys(TRANSFER_LEAGUES).join(",");
  const data = await safe(
    fetchJson(
      `https://webws.365scores.com/web/transfers/?appTypeId=5&langId=1&timezoneName=Africa/Casablanca&userCountryId=1&competitions=${competitions}`,
    ),
  );
  const feed = data as Scores365TransfersFeed | null;
  if (!feed?.transfers?.length) return null;
  const athletes = new Map(
    (feed.athletes ?? []).filter((a) => a.id).map((a) => [a.id as number, a]),
  );
  const clubs = new Map(
    (feed.competitors ?? []).filter((c) => c.id).map((c) => [c.id as number, c]),
  );
  type Row = TransferCard & { feeValue: number; athleteId: number; freeTarget: boolean };
  const rows: Array<Row & { rumor: boolean }> = [];
  for (const t of feed.transfers) {
    const position = t.positionId ?? 0;
    const date = (t.time ?? "").slice(0, 10);
    if (
      !t.id ||
      !t.athleteId ||
      position < 1 ||
      position > 4 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !t.origin ||
      !t.target ||
      t.origin === t.target ||
      (t.statusId !== 2 && t.statusId !== 5)
    ) {
      continue;
    }
    const athlete = athletes.get(t.athleteId);
    const from = clubs.get(t.origin);
    const to = clubs.get(t.target);
    if (!athlete?.name || !from?.name || !to?.name) continue;
    const price = (t.price ?? "").trim();
    const feeValue = transferFeeValue(price);
    const kind: TransferCard["kind"] =
      t.type === 3 || price === "Loan"
        ? "loan"
        : t.type === 4 || price === "Back from loan"
          ? "return"
          : feeValue > 0
            ? "transfer"
            : price === "Free transfer"
              ? "free"
              : "unknown";
    const side = (c: { id?: number; name?: string; imageVersion?: number }) => ({
      name: c.name === "Free Agent" ? "بدون نادٍ" : (c.name ?? ""),
      logo:
        c.name === "Free Agent" || !c.id
          ? null
          : scores365Image("Competitors", c.id, c.imageVersion),
    });
    rows.push({
      id: String(t.id),
      player: athlete.name,
      photo: scores365Image(
        "Athletes",
        t.athleteId,
        t.ImageVersion ?? athlete.imageVersion,
      ),
      position,
      date,
      from: side(from),
      to: side(to),
      kind,
      fee: feeValue > 0 ? price : null,
      leagueId:
        TRANSFER_LEAGUES[to.mainCompetitionId ?? 0] ??
        TRANSFER_LEAGUES[from.mainCompetitionId ?? 0] ??
        null,
      feeValue,
      athleteId: t.athleteId,
      freeTarget: to.name === "Free Agent",
      rumor: t.statusId === 5,
    });
  }
  if (rows.length === 0) return null;
  // One move per player, day and origin: the feed sometimes files the
  // release and the signing as two rows (Wydad -> free agent and Wydad
  // -> Botafogo the same day); the real destination wins.
  const dedupe = (list: typeof rows, key: (r: (typeof rows)[number]) => string) => {
    const best = new Map<string, (typeof rows)[number]>();
    for (const r of list) {
      const k = key(r);
      const prev = best.get(k);
      if (
        !prev ||
        (prev.freeTarget && !r.freeTarget) ||
        (prev.freeTarget === r.freeTarget && r.feeValue > prev.feeValue)
      ) {
        best.set(k, r);
      }
    }
    return [...best.values()];
  };
  const now = new Date();
  // The current season's window opens in June; older windows the feed
  // still carries never pose as this season's biggest deals.
  const seasonStart = `${now.getUTCMonth() >= 5 ? now.getUTCFullYear() : now.getUTCFullYear() - 1}-06-01`;
  const confirmed = dedupe(
    rows.filter((r) => !r.rumor),
    (r) => `${r.athleteId}|${r.date}|${r.from.name}`,
  );
  const season = confirmed.filter((r) => r.date >= seasonStart);
  const pool = season.length >= 20 ? season : confirmed;
  const byDate = (a: Row, b: Row) =>
    b.date.localeCompare(a.date) || b.feeValue - a.feeValue;
  const rumorFloor = new Date(now.getTime() - 60 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const lists = {
    latest: [...pool].sort(byDate).slice(0, 40),
    top: pool
      .filter((r) => r.kind === "transfer" && r.feeValue > 0)
      .sort((a, b) => b.feeValue - a.feeValue || byDate(a, b))
      .slice(0, 30),
    rumors: dedupe(
      rows.filter((r) => r.rumor && r.date >= rumorFloor && r.kind !== "return"),
      (r) => `${r.athleteId}|${r.to.name}`,
    )
      .sort(byDate)
      .slice(0, 24),
  };
  const shown = [...lists.latest, ...lists.top, ...lists.rumors];
  const owned = await ownImages(
    ctx,
    shown.flatMap((r) => [r.photo, r.from.logo, r.to.logo]),
  );
  const finish = (list: typeof shown): TransferCard[] =>
    list.map((r) => ({
      id: r.id,
      player: r.player,
      photo: ownedOnly(owned, r.photo),
      position: r.position,
      date: r.date,
      from: { name: r.from.name, logo: ownedOnly(owned, r.from.logo) },
      to: { name: r.to.name, logo: ownedOnly(owned, r.to.logo) },
      kind: r.kind,
      fee: r.fee,
      leagueId: r.leagueId,
    }));
  return {
    latest: finish(lists.latest),
    top: finish(lists.top),
    rumors: finish(lists.rumors),
    asOf: new Date().toISOString(),
  };
}

export const Actions = {
  getAppData: defineAction({
    description:
      "Returns the cached football snapshot (matches, standings, scorers, news) plus the user's followed teams, fetching it from the ESPN and TheSportsDB APIs only when no snapshot exists yet; stale snapshots render immediately and refresh in the background.",
    request: z.object({}),
    response: appDataResponse,
    handler: async (
      ctx,
    ): Promise<z.infer<typeof appDataResponse>> => {
      let row = await readSnapshotRow(ctx, SNAPSHOT_KEY);
      // Cache-first: a full multi-league refresh must never hold the first
      // screen hostage. Existing data renders immediately and the client
      // starts refreshData in the background when it is stale.
      if (!row) {
        try {
          await doRefresh(ctx);
          row = await readSnapshotRow(ctx, SNAPSHOT_KEY);
        } catch {
          // Serve whatever cache exists; the UI labels it with its asOf.
        }
      }
      const favorites = await readFavorites(ctx);
      if (!row) {
        return {
          leagues: LEAGUES.map((lg) => ({
            id: lg.id,
            nameAr: lg.nameAr,
            nameEn: lg.nameEn,
            logo: null,
          })),
          matches: [],
          standings: {},
          scorers: {},
          playmakers: {},
          news: [],
          asOf: null,
          hasData: false,
          favorites,
        };
      }
      const payload = payloadSchema.parse(JSON.parse(row.payload));
      // Matches that can have moved since the snapshot — in play, or
      // kick-off just passed — are re-read from their real source, so
      // a finished match is «انتهت» here and in every counter at once;
      // everything else is the stored snapshot untouched.
      await Promise.all([
        applyCurrentMatchState(ctx, payload.matches),
        repairBotolaLogo(ctx, payload),
      ]);
      return {
        ...payload,
        asOf: row.fetchedAt.toISOString(),
        hasData: true,
        favorites,
      };
    },
  }),

  refreshData: defineAction({
    description:
      "Fetches the latest matches, standings, top scorers and news from the ESPN and TheSportsDB APIs and stores them as the app's snapshot.",
    request: z.object({}),
    response: refreshResponse,
    handler: async (ctx): Promise<z.infer<typeof refreshResponse>> => {
      const { payload, asOf } = await doRefresh(ctx);
      return { ok: true, asOf: asOf.toISOString(), matches: payload.matches.length };
    },
  }),

  getNews: defineAction({
    description:
      "Returns pictured football news or transfer news in exactly one chosen language (Arabic, English or French) from publisher RSS feeds and Bing News, with images owned by the app and the feed text for in-app reading. Cached for twenty minutes.",
    request: z.object({
      lang: z.enum(["ar", "en", "fr"]),
      kind: z.enum(["news", "transfers"]).default("news"),
    }),
    response: languageNewsResponse,
    handler: async (ctx, args): Promise<z.infer<typeof languageNewsResponse>> => {
      const key = `news_v3_${args.lang}_${args.kind}`;
      const cached = await readSnapshotRow(ctx, key);
      if (cached && Date.now() - cached.fetchedAt.getTime() < 20 * 60 * 1000) {
        try { return languageNewsResponse.parse(JSON.parse(cached.payload)); } catch { /* refetch */ }
      }
      const news = await loadLanguageNews(ctx, args.lang, args.kind);
      if (news.length === 0 && cached) {
        try { return languageNewsResponse.parse(JSON.parse(cached.payload)); } catch { /* honest empty below */ }
      }
      const out = { news, asOf: new Date().toISOString() };
      if (news.length > 0) await writeSnapshot(ctx, key, out);
      return out;
    },
  }),

  getTransfers: defineAction({
    description:
      "Returns real transfer cards for the Botola, the big five, Saudi Arabia, Portugal, the Netherlands and Turkey from 365Scores: the latest confirmed moves, this season's biggest fees and clearly separate rumours, each with the player's portrait, both club crests and the published fee, loan or free status. Cached for two hours.",
    request: z.object({}),
    response: transfersResponse,
    handler: async (ctx): Promise<z.infer<typeof transfersResponse>> => {
      const key = "transfers_v2";
      const cached = await readSnapshotRow(ctx, key);
      if (cached && Date.now() - cached.fetchedAt.getTime() < 2 * 3600 * 1000) {
        try { return transfersResponse.parse(JSON.parse(cached.payload)); } catch { /* refetch */ }
      }
      const fresh = await loadTransfers(ctx);
      if (!fresh && cached) {
        try { return transfersResponse.parse(JSON.parse(cached.payload)); } catch { /* honest empty below */ }
      }
      const out = fresh ?? { latest: [], top: [], rumors: [], asOf: new Date().toISOString() };
      if (fresh) await writeSnapshot(ctx, key, out);
      return out;
    },
  }),

  getFavoriteMatchUpdates: defineAction({
    description:
      "Checks only the matches around kick-off that the user's choices ask about — followed clubs, followed players' clubs and chosen national teams — against ESPN or TheSportsDB and returns their current state, score, goal events, published official lineups and each followed player's start, goals and assists for notifications.",
    request: z.object({
      // The player and national-team choices live on the device, so the
      // check is told about them; followed clubs are read from the
      // database as before.
      players: z.array(followedPlayerInput).max(50).default([]),
      nationalTeams: z
        .array(
          z.object({
            id: z.string().regex(/^\d{1,10}$/),
            name: z.string().trim().max(120).default(""),
          }),
        )
        .max(50)
        .default([]),
    }),
    response: favoriteMatchUpdatesResponse,
    handler: async (
      ctx,
      args,
    ): Promise<z.infer<typeof favoriteMatchUpdatesResponse>> => {
      const now = new Date();
      const nowMs = now.getTime();
      // Three hours before kick-off catches the official XI when the
      // source publishes it; eight hours after still catches a delayed
      // or extra-time finish if the app was closed during the match.
      const aroundKickoff = (match: Match) => {
        const kickoffMs = new Date(match.kickoffUtc).getTime();
        return (
          match.sourceId.length > 0 &&
          kickoffMs >= nowMs - 8 * 3600 * 1000 &&
          kickoffMs <= nowMs + 3 * 3600 * 1000
        );
      };
      const nearestFirst = (a: Match, b: Match) =>
        Math.abs(new Date(a.kickoffUtc).getTime() - nowMs) -
        Math.abs(new Date(b.kickoffUtc).getTime() - nowMs);
      const jobs: Array<Promise<FavoriteMatchUpdate | null>> = [];

      const [row, favoriteNames] = await Promise.all([
        readSnapshotRow(ctx, SNAPSHOT_KEY),
        readFavorites(ctx),
      ]);
      const favorites = new Set(favoriteNames);
      const playerTeams = new Set(
        args.players.map((player) => player.teamName).filter(Boolean),
      );
      if (row && (favorites.size > 0 || playerTeams.size > 0)) {
        let payload: Payload | null = null;
        try {
          payload = payloadSchema.parse(JSON.parse(row.payload));
        } catch {
          payload = null;
        }
        const relevant = (payload?.matches ?? [])
          .filter(
            (match) =>
              aroundKickoff(match) &&
              (favorites.has(match.home.name) ||
                favorites.has(match.away.name) ||
                playerTeams.has(match.home.name) ||
                playerTeams.has(match.away.name)),
          )
          .sort(nearestFirst)
          .slice(0, 24);
        for (const match of relevant) {
          jobs.push(
            loadFavoriteMatchUpdate(match, favorites, now, {
              players: args.players.filter(
                (player) =>
                  player.teamName === match.home.name ||
                  player.teamName === match.away.name,
              ),
              matchAlerts:
                favorites.has(match.home.name) ||
                favorites.has(match.away.name),
            }),
          );
        }
      }

      // Chosen national teams, from the same stored schedule their card
      // reads. Two chosen teams meeting each other are one match, not
      // two alerts for every goal.
      const nationalIds = [...new Set(args.nationalTeams.map((t) => t.id))];
      if (nationalIds.length > 0) {
        const schedules = await Promise.all(
          nationalIds.map(async (id) => ({
            id,
            data: await loadNationalTeamMatches(ctx, id),
          })),
        );
        const byMatch = new Map<
          string,
          { match: NationalMatch; teamIds: Set<string> }
        >();
        for (const { id, data } of schedules) {
          for (const match of [...data.lastMatches, ...data.nextMatches]) {
            if (!aroundKickoff(match)) continue;
            const existing = byMatch.get(match.id);
            if (existing) existing.teamIds.add(id);
            else byMatch.set(match.id, { match, teamIds: new Set([id]) });
          }
        }
        const relevant = [...byMatch.values()]
          .sort((a, b) => nearestFirst(a.match, b.match))
          .slice(0, 24);
        for (const { match, teamIds } of relevant) {
          const chosen = new Set(
            [match.home, match.away]
              .filter((side) => side.teamId != null && teamIds.has(side.teamId))
              .map((side) => side.name),
          );
          jobs.push(
            loadFavoriteMatchUpdate(match, chosen, now, {
              matchAlerts: true,
              competition: match.competition,
              espnSlug: match.leagueId,
            }),
          );
        }
      }

      const updates = (await Promise.all(jobs))
        .filter((update): update is FavoriteMatchUpdate => update != null)
        .sort((a, b) => a.match.kickoffUtc.localeCompare(b.match.kickoffUtc));
      // These copies sit over the snapshot while they are newer, so a
      // followed match keeps its real minute — and its full time —
      // here too.
      await applyCurrentMatchState(
        ctx,
        updates.map((update) => update.match),
      );
      return { checkedAt: new Date().toISOString(), updates };
    },
  }),

  getMatchDetail: defineAction({
    description:
      "Returns one match's detail (venue, key events timeline, lineups, match statistics) fetched from the ESPN summary, or for a Botola match from the 365Scores game and statistics feeds over TheSportsDB's fixture, cached per match. Matches outside the cached two-week window (e.g. opened from a team page) pass their league/source ids so the detail can be fetched directly.",
    request: z.object({
      matchId: z.string().min(1).max(120),
      leagueId: z.string().min(1).max(40).optional(),
      sourceId: z.string().min(1).max(40).optional(),
      homeName: z.string().min(1).max(120).optional(),
      awayName: z.string().min(1).max(120).optional(),
      homeTeamId: z.string().max(40).optional(),
      awayTeamId: z.string().max(40).optional(),
      kickoffUtc: z.string().max(40).optional(),
      state: z.enum(["pre", "in", "post"]).optional(),
      homeScore: z.number().nullable().optional(),
      awayScore: z.number().nullable().optional(),
    }),
    response: matchDetailResponse,
    handler: async (ctx, args): Promise<z.infer<typeof matchDetailResponse>> => {
      const empty: MatchDetail = {
        found: false,
        available: false,
        venue: null,
        city: null,
        events: [],
        lineups: [],
        stats: [],
        h2h: null,
        lastFive: [],
        lineupCheckedAt: null,
      };
      let match: Match | undefined;
      const snap = await readSnapshotRow(ctx, SNAPSHOT_KEY);
      if (snap) {
        try {
          const payload = payloadSchema.parse(JSON.parse(snap.payload));
          match = payload.matches.find((m) => m.id === args.matchId);
        } catch {
          // fall through to the direct-fetch context below
        }
      }
      if (!match) {
        // Match opened from a team page, outside the cached window: build
        // the minimal context the detail fetchers need from the request.
        if (!args.leagueId || !args.sourceId) return empty;
        const blank = (
          name: string,
          teamId: string | undefined,
          score: number | null | undefined,
        ): Match["home"] => ({
          name,
          shortName: null,
          logo: null,
          score: score ?? null,
          winner: false,
          teamId: teamId || null,
        });
        match = {
          id: args.matchId,
          leagueId: args.leagueId,
          sourceId: args.sourceId,
          kickoffUtc: args.kickoffUtc ?? new Date().toISOString(),
          state: args.state ?? "post",
          statusLabel: args.state === "pre" ? "" : "FT",
          clock: null,
          round: null,
          home: blank(args.homeName ?? "", args.homeTeamId, args.homeScore),
          away: blank(args.awayName ?? "", args.awayTeamId, args.awayScore),
        };
      }
      if (!match.sourceId) return empty;
      const leagueId = match.leagueId;
      const league = LEAGUES.find((lg) => lg.id === leagueId);
      if (!league) return empty;

      if (league.espn && match.id.startsWith("tsdb-")) {
        const resolved = await resolveEspnMatch(league, match);
        if (resolved) match = resolved;
      }
      if (!match) return empty;
      // detail10: details cached before the last-five lists read each
      // side's own crest are rebuilt once, so no team shows a letter
      // disc where the source has its real crest. The Botola has its
      // own key, so a detail cached while TheSportsDB was its only
      // source cannot keep showing an empty lineup for a day, and the
      // Champions League its own since the other-league photo stage,
      // so a lineup cached with initials rebuilds once.
      // The state is part of the key: a detail cached in the first
      // half used to be served for a day once the match was finished
      // (the finished TTL), so a 5-0 showed one scorer and half-time
      // statistics. Each state rebuilds its own detail.
      const cacheKey =
        (league.id === "botola"
          ? `detail12_botola_${match.id}`
          : league.id === "uefa.champions"
            ? `detail15_ucl_${match.id}`
            : `detail13_${match.id}`) + `_${match.state}`;
      // Official XIs land about an hour before kick-off, so a match
      // inside that window is rechecked every minute and the predicted
      // XI is replaced as soon as the source publishes the real one.
      const msToKickoff = new Date(match.kickoffUtc).getTime() - Date.now();
      const ttl =
        match.state === "post"
          ? 24 * 3600 * 1000
          : match.state === "in"
            ? 45 * 1000
            : msToKickoff <= 3 * 3600 * 1000
              ? 60 * 1000
              : 30 * 60 * 1000;
      const cached = await readSnapshotRow(ctx, cacheKey);
      if (cached && Date.now() - cached.fetchedAt.getTime() < ttl) {
        try {
          return matchDetailResponse.parse(JSON.parse(cached.payload));
        } catch {
          // fall through and refetch
        }
      }

      let detail: Omit<MatchDetail, "found"> | null = null;
      let cacheable = true;
      const espnTeamIds: Record<string, string> = {};
      if (league.espn && !match.id.startsWith("tsdb-")) {
        const data = await safe(
          fetchJson(
            `${ESPN_BASE}/site/v2/sports/soccer/${league.espn}/summary?event=${match.sourceId}`,
          ),
        );
        if (data) {
          detail = parseEspnSummary(data, match.home.name);
          // The roster shells carry the ESPN team ids even before any
          // player is published, which the predicted XI needs.
          for (const r of (data as EspnSummary).rosters ?? []) {
            if (r.homeAway && r.team?.id) espnTeamIds[r.homeAway] = r.team.id;
          }
        }
      } else {
        // Botola matches, plus TSDB-sourced fixtures shown on European
        // team pages: both resolve through the TSDB event lookup. A
        // Botola match also reads its published lineup, events and
        // statistics from 365Scores, which TheSportsDB's free tier
        // never fills; the fixture, score and venue stay TheSportsDB's.
        const [data, botola] = await Promise.all([
          safe(fetchJson(`${TSDB_BASE}/lookupevent.php?id=${match.sourceId}`)),
          league.id === "botola"
            ? loadBotola365Detail(match)
            : Promise.resolve(null),
        ]);
        if (data) detail = parseTsdbDetail(data, match);
        if (league.id === "botola") cacheable = botola?.complete ?? false;
        if (botola) {
          detail ??= {
            available: true,
            venue: null,
            city: null,
            events: [],
            lineups: [],
            stats: [],
            h2h: null,
            lastFive: [],
            lineupCheckedAt: null,
          };
          detail.available = true;
          detail.venue ??= botola.venue;
          if (botola.lineups.length > 0) detail.lineups = botola.lineups;
          if (botola.events.length > 0) detail.events = botola.events;
          if (botola.stats.length > 0) detail.stats = botola.stats;
        }
      }
      if (!detail) {
        return { ...empty, found: true };
      }
      // Lineups: official when the source has published this match's
      // roster, predicted (last official XI) before that, each side
      // with real photos, its coach and its unavailable players.
      const pl =
        league.id === "eng.1" || league.id === "uefa.champions"
          ? await loadPremierLeague(ctx)
          : null;
      if (league.espn && !match.id.startsWith("tsdb-")) {
        const wanted = [
          { homeAway: "home" as const, team: match.home },
          { homeAway: "away" as const, team: match.away },
        ];
        const sides: LineupSide[] = [];
        for (const w of wanted) {
          const official = detail.lineups.find(
            (l) => l.homeAway === w.homeAway,
          );
          if (official) {
            sides.push(official);
            continue;
          }
          if (match.state !== "pre") continue;
          const teamId = espnTeamIds[w.homeAway] ?? w.team.teamId ?? "";
          const predicted = await loadPredictedSide(
            league,
            teamId,
            w.team.name,
            w.homeAway,
            match.kickoffUtc,
            // Champions League uses the Premier League feed for photos
            // only; predicted-XI replacements stay as they were.
            league.id === "eng.1" ? plPlayersFor(pl, w.team.name) : [],
          );
          if (predicted) sides.push(predicted);
        }
        detail.lineups = sides;
      }
      await Promise.all(
        detail.lineups.map((side) =>
          enrichLineupSide(ctx, league, side, plPlayersFor(pl, side.team)),
        ),
      );
      // The Botola feed publishes no player rating and only minutes,
      // goals and assists per man, too thin to calculate one honestly.
      if (league.id !== "botola") computeRatings(detail, match);
      detail.lineupCheckedAt = new Date().toISOString();
      // Own the small crests shown in the H2H / last-five lists.
      const detailImgMap = await ownImages(ctx, [
        ...(detail.h2h?.matches.flatMap((m) => [m.homeLogo, m.awayLogo]) ?? []),
        ...detail.lastFive.flatMap((s) => [
          s.logo,
          ...s.games.flatMap((g) => [g.homeLogo, g.awayLogo]),
        ]),
        ...detail.lineups.flatMap((l) => [
          ...[...l.starters, ...l.subs].map((x) => x.photo),
          l.coach?.photo,
          ...l.unavailable.map((x) => x.photo),
        ]),
      ]);
      for (const l of detail.lineups) {
        for (const x of [...l.starters, ...l.subs]) {
          x.photo = ownedOnly(detailImgMap, x.photo);
          if (!x.photo) x.photoKind = null;
        }
        if (l.coach) l.coach.photo = swapUrl(detailImgMap, l.coach.photo);
        for (const x of l.unavailable) x.photo = ownedOnly(detailImgMap, x.photo);
      }
      if (detail.h2h) {
        for (const m of detail.h2h.matches) {
          m.homeLogo = swapUrl(detailImgMap, m.homeLogo);
          m.awayLogo = swapUrl(detailImgMap, m.awayLogo);
        }
      }
      for (const s of detail.lastFive) {
        s.logo = swapUrl(detailImgMap, s.logo);
        for (const g of s.games) {
          g.homeLogo = swapUrl(detailImgMap, g.homeLogo);
          g.awayLogo = swapUrl(detailImgMap, g.awayLogo);
        }
      }
      const result: MatchDetail = { found: true, ...detail };
      if (cacheable) {
        const db = ctx.db<typeof schema>();
        const json = JSON.stringify(result);
        const fetchedAt = new Date();
        await db
          .insert(schema.snapshots)
          .values({ key: cacheKey, payload: json, fetchedAt })
          .onConflictDoUpdate({
            target: schema.snapshots.key,
            set: { payload: json, fetchedAt },
          });
      }
      return result;
    },
  }),

  getTeamPage: defineAction({
    description:
      "Returns one team's page: club info (stadium, founded year, record, standing summary), its latest results and upcoming fixtures for the season, and its squad with player photos (ESPN headshots where present, otherwise TheSportsDB cutouts matched by exact player name via per-player search). Cached per team for an hour.",
    request: z.object({
      leagueId: z.string().min(1).max(40),
      teamId: z.string().max(40),
      teamName: z.string().trim().min(1).max(120),
    }),
    response: teamPageResponse,
    handler: async (ctx, args): Promise<z.infer<typeof teamPageResponse>> => {
      // Clubs opened from a «المزيد» league's table get their page too.
      const league =
        LEAGUES.find((lg) => lg.id === args.leagueId) ??
        EXTRA_LEAGUES.find((lg) => lg.id === args.leagueId);
      const notFound: TeamPage = {
        found: false,
        name: args.teamName,
        logo: null,
        recordSummary: null,
        standingSummary: null,
        stadium: null,
        formedYear: null,
        lastMatches: [],
        nextMatches: [],
        squad: [],
        coach: null,
        unavailable: [],
      };
      if (!league) return notFound;
      const cacheKey = `${league.tsdb ? "team_v11" : BIG_FIVE_365[args.leagueId] ? "team_v12" : OTHER_365[args.leagueId] ? "team_v14" : "team_v10"}_${args.leagueId}_${args.teamId || args.teamName}`;
      const cached = await readSnapshotRow(ctx, cacheKey);
      if (cached && Date.now() - cached.fetchedAt.getTime() < 3600 * 1000) {
        try {
          return withCurrentTeamMatches(
            ctx,
            teamPageResponse.parse(JSON.parse(cached.payload)),
          );
        } catch {
          // fall through and refetch
        }
      }
      const page = await loadTeamPage(ctx, league, args.teamId, args.teamName);
      if (page.found) {
        // Own every image on the page (club badge, squad photos, crests
        // in the fixture lists) so the phone renders them from the
        // artifact's own storage instead of the remote CDNs.
        const imgMap = await ownImages(ctx, [
          page.logo,
          ...page.squad.map((p) => p.photo),
          page.coach?.photo,
          ...page.unavailable.map((x) => x.photo),
          ...[...page.lastMatches, ...page.nextMatches].flatMap((m) => [
            m.home.logo,
            m.away.logo,
          ]),
        ]);
        page.logo = swapUrl(imgMap, page.logo);
        for (const p of page.squad) {
          p.photo = ownedOnly(imgMap, p.photo);
          if (!p.photo) p.photoKind = null;
        }
        if (page.coach) page.coach.photo = swapUrl(imgMap, page.coach.photo);
        for (const x of page.unavailable) x.photo = ownedOnly(imgMap, x.photo);
        for (const m of [...page.lastMatches, ...page.nextMatches]) {
          m.home.logo = swapUrl(imgMap, m.home.logo);
          m.away.logo = swapUrl(imgMap, m.away.logo);
        }
        const db = ctx.db<typeof schema>();
        const json = JSON.stringify(page);
        const fetchedAt = new Date();
        await db
          .insert(schema.snapshots)
          .values({ key: cacheKey, payload: json, fetchedAt })
          .onConflictDoUpdate({
            target: schema.snapshots.key,
            set: { payload: json, fetchedAt },
          });
      }
      return withCurrentTeamMatches(ctx, page);
    },
  }),

  getPlayerPage: defineAction({
    description:
      "Returns one player's profile page (photo, team, position, nationality, age, height, weight, shirt number, bio and social links) from TheSportsDB, resolved by player id or by exact player name. Cached per player for a day.",
    request: z.object({
      playerId: z.string().max(40).default(""),
      playerName: z.string().trim().max(120).default(""),
      teamName: z.string().trim().max(120).default(""),
    }),
    response: playerPageResponse,
    handler: async (ctx, args): Promise<z.infer<typeof playerPageResponse>> => {
      const notFound: PlayerPage = {
        found: false,
        name: args.playerName,
        team: null,
        teamId: null,
        position: null,
        nationality: null,
        born: null,
        age: null,
        height: null,
        weight: null,
        jersey: null,
        wage: null,
        photo: null,
        photoKind: null,
        banner: null,
        description: null,
        socials: [],
        scorerRace: null,
        career: null,
      };
      if (!args.playerId && !args.playerName) return notFound;
      // v12: the career's national teams carry the current owned flag, so no page
      // cached without Morocco's picture can come back.
      const cacheKey = `player_v13_${args.playerId || args.playerName}|${args.teamName}`;
      const cached = await readSnapshotRow(ctx, cacheKey);
      if (cached && Date.now() - cached.fetchedAt.getTime() < 24 * 3600 * 1000) {
        try {
          return playerPageResponse.parse(JSON.parse(cached.payload));
        } catch {
          // fall through and refetch
        }
      }
      const page = await loadPlayerPage(ctx, args.playerId, args.playerName, args.teamName);
      // A scorer-race fallback carries a live goal total, so it is not
      // kept in the day-long player cache.
      if (page.found && !page.scorerRace) {
        const db = ctx.db<typeof schema>();
        const json = JSON.stringify(page);
        const fetchedAt = new Date();
        await db
          .insert(schema.snapshots)
          .values({ key: cacheKey, payload: json, fetchedAt })
          .onConflictDoUpdate({
            target: schema.snapshots.key,
            set: { payload: json, fetchedAt },
          });
      }
      return page;
    },
  }),

  getPlayerStats: defineAction({
    description:
      "Returns one player's real per-competition season statistics (appearances, minutes, goals, assists, shots, passes, touches, duels, defending and discipline) and his recent matches with calculated ratings, from ESPN's core API. Heatmaps, shot maps and xG are not published by the free sources and are never invented. Cached per player for six hours.",
    request: z.object({
      playerName: z.string().trim().max(120).default(""),
      teamName: z.string().trim().max(120).default(""),
      leagueId: z.string().max(40).default(""),
      espnId: z.string().max(40).default(""),
    }),
    response: playerStatsResponse,
    handler: async (ctx, args): Promise<PlayerStats> => {
      if (!args.playerName && !args.espnId) {
        return { found: false, competitions: [], matches: [] };
      }
      const cacheKey = `playerstats_v3_${args.espnId || args.playerName}|${args.leagueId}`;
      const cached = await readSnapshotRow(ctx, cacheKey);
      if (cached && Date.now() - cached.fetchedAt.getTime() < 6 * 3600 * 1000) {
        try {
          return playerStatsResponse.parse(JSON.parse(cached.payload));
        } catch {
          // fall through and refetch
        }
      }
      const stats = await loadPlayerStats(ctx, args);
      if (stats.found) await writeSnapshot(ctx, cacheKey, stats);
      return stats;
    },
  }),

  toggleFavorite: defineAction({
    description:
      "Stars or unstars a team in the user's followed-teams list and returns the updated list.",
    request: z.object({ team: z.string().trim().min(1).max(80) }),
    response: favoritesResponse,
    handler: async (ctx, args): Promise<z.infer<typeof favoritesResponse>> => {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.favorites)
        .where(eq(schema.favorites.team, args.team))
        .limit(1);
      if (existing[0]) {
        await db
          .delete(schema.favorites)
          .where(eq(schema.favorites.team, args.team));
      } else {
        await db
          .insert(schema.favorites)
          .values({ team: args.team, createdAt: new Date() });
      }
      ctx.invalidateQueries();
      return { favorites: await readFavorites(ctx) };
    },
  }),

  getNationalTeams: defineAction({
    description:
      "Returns the senior national teams with their real badges, from ESPN's international team list, cached for a month.",
    request: z.object({}),
    response: nationalTeamsResponse,
    handler: async (ctx): Promise<z.infer<typeof nationalTeamsResponse>> => {
      return { teams: await loadNationalTeams(ctx) };
    },
  }),

  getNationalTeamMatches: defineAction({
    description:
      "Returns one chosen national team's real upcoming fixtures and latest results across friendlies, qualifiers and tournaments, from ESPN's all-competitions team schedule, cached per team and refreshed within a minute around a match.",
    request: z.object({ teamId: z.string().regex(/^\d{1,10}$/) }),
    response: nationalTeamMatchesResponse,
    handler: async (ctx, args): Promise<NationalTeamMatches> => {
      return loadNationalTeamMatches(ctx, args.teamId);
    },
  }),

  saveFollowedTeams: defineAction({
    description:
      "Saves the clubs chosen in the first-run choices as the user's followed teams, leaving followed clubs outside the offered list untouched.",
    request: z.object({
      selected: z.array(z.string().trim().min(1).max(80)).max(200),
      options: z.array(z.string().trim().min(1).max(80)).max(500),
    }),
    response: favoritesResponse,
    handler: async (ctx, args): Promise<z.infer<typeof favoritesResponse>> => {
      const db = ctx.db<typeof schema>();
      const options = new Set(args.options);
      // Only clubs the choices screen actually offered can be added or
      // removed here, so a followed club missing from the current
      // snapshot is never silently dropped.
      const selected = [...new Set(args.selected)].filter((t) =>
        options.has(t),
      );
      const selectedSet = new Set(selected);
      const existing = await readFavorites(ctx);
      for (const team of existing) {
        if (options.has(team) && !selectedSet.has(team)) {
          await db
            .delete(schema.favorites)
            .where(eq(schema.favorites.team, team));
        }
      }
      const kept = new Set(existing);
      let added = 0;
      for (const team of selected) {
        if (kept.has(team)) continue;
        await db
          .insert(schema.favorites)
          .values({ team, createdAt: new Date(Date.now() + added++) });
      }
      ctx.invalidateQueries();
      return { favorites: await readFavorites(ctx) };
    },
  }),

  getTeamOfRound: defineAction({
    description:
      "Returns one league's team of the round: 365Scores' published eleven and player ratings for the latest round whose matches are all finished (real rounds and completion from TheSportsDB, the formation, pitch places, ratings and current club portraits from 365Scores, ESPN official lineups only to recognise each player for his page and real goals, assists and saves). A newer round still being played is named as such, a completed round the source has not published ratings for is withheld rather than replaced by an older one, and the Botola honestly has none because the source publishes no reliable player ratings for it. Cached per league for half an hour.",
    request: z.object({ leagueId: z.string().min(1).max(40) }),
    response: teamOfRoundResponse,
    handler: async (ctx, args): Promise<TeamOfRound> => {
      return loadTeamOfRound(ctx, args.leagueId);
    },
  }),

  getGoldenBoot: defineAction({
    description:
      "Returns the European Golden Shoe race with the official league-strength points factors and the app's world scorers by domestic-league goals, from ESPN, 365Scores and the Latvian Football Federation, cached for half an hour and naming any league whose source publishes no scorer table.",
    request: z.object({}),
    response: goldenBootResponse,
    handler: async (ctx): Promise<GoldenBoot> => {
      return loadGoldenBoot(ctx);
    },
  }),

  getMoreLeagues: defineAction({
    description:
      "Returns the «المزيد» league catalogue behind the main-leagues strip (Europa League, Conference League, Portuguese, Dutch, Belgian, Turkish and other real ESPN leagues with their badges), cached for a day.",
    request: z.object({}),
    response: moreLeaguesResponse,
    handler: async (ctx): Promise<z.infer<typeof moreLeaguesResponse>> => {
      return loadMoreLeagues(ctx);
    },
  }),

  getExtraLeague: defineAction({
    description:
      "Returns one «المزيد» league's real standings, top scorers and playmakers from ESPN, with current-kit player portraits and owned images, cached per league for half an hour.",
    request: z.object({ leagueId: z.string().min(1).max(40) }),
    response: extraLeagueResponse,
    handler: async (ctx, args): Promise<ExtraLeague> => {
      return loadExtraLeague(ctx, args.leagueId);
    },
  }),

  getSearchIndex: defineAction({
    description:
      "Returns the smart-search index: every club in the eight snapshot leagues and the «المزيد» catalogue with its real ref, and every senior squad player of those clubs from the 365Scores squads feed matched to each league's real table, cached for twelve hours.",
    request: z.object({}),
    response: searchIndexResponse,
    handler: async (ctx): Promise<SearchIndex> => {
      return loadSearchIndex(ctx);
    },
  }),

  getSearchImages: defineAction({
    description:
      "Owns the handful of player portraits and club crests a smart-search suggestion list is about to show, downloading allow-listed source images into the artifact's blobs and returning their owned URLs.",
    request: z.object({
      urls: z.array(z.string().max(500)).max(24),
    }),
    response: searchImagesResponse,
    handler: async (
      ctx,
      args,
    ): Promise<z.infer<typeof searchImagesResponse>> => {
      const urls = [...new Set(args.urls)];
      const owned = await ownImages(ctx, urls);
      return {
        images: urls.map((url) => ({ url, owned: owned.get(url) ?? null })),
      };
    },
  }),
} satisfies ActionsModule;
