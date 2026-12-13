# كرة القدم — تطبيق Android أصلي (Native)

تطبيق أصلي حقيقي بـ React Native / Expo: ماشي موقع، ماشي PWA، ماشي WebView.
السحب للتحديث هو تحديث التطبيق الأصلي، بلا سهم متصفح.

A real native Android app (React Native + Expo SDK 58), not a website,
PWA or WebView. Arabic first (RTL), English and French.

## What works

- **Language first** (العربية / English / Français), then favourite teams,
  both saved on the phone. Light/dark with the app's own sun/moon icons.
- **Matches**: 15-day strip, league strip, live filter, my teams, real
  crests, «استراحة» at half-time, Morocco time, pull-to-refresh.
- **Match page**: lineup first (official or predicted, labelled), both
  teams on a pitch with official photos, ratings, blue-star man of the
  match only after full time, bench, events, statistics.
- **Standings** for Botola, Premier League, LaLiga, Serie A, Bundesliga,
  Ligue 1, Champions League and Saudi Pro League.
- **Scorers / playmakers / Golden Boot, world scorers and contributions.**
- **News | Transfers**: news only in the chosen language, read inside the
  app; transfer cards with player photo, previous club → new club and the
  published fee / loan / free / undisclosed.
- **Team pages** (overview, matches, squad with photos), **player pages**
  (profile, real season stats, recent matches, season-by-season career
  with competition logos, transfers, national team at the end).
- **Search** teams, leagues and scorers/playmakers; **favourites** tab.

## Data — the same live engine, on the phone

`src/data/engine.ts` is the same live-data logic as the Muse version
(ESPN, TheSportsDB, 365Scores, Fantasy Premier League portraits, Ligue 1 /
Serie A official feeds, publisher RSS, Wikipedia career tables). A native
app is not bound by browser CORS, so the phone calls those free public
APIs directly. No API key, no paid service, no invented scores.

What changed versus the server version, honestly:

| Server version | Native app |
| --- | --- |
| Snapshot in a server database, refreshed by cron every 4 h | Snapshot rows in AsyncStorage on the phone; cache-first open, background refresh when older than 10 minutes, pull-to-refresh |
| Images downloaded into server blobs | Source's own resized image URL, cached by the phone; initials/monogram if a picture fails |
| Followed teams in the database | Followed teams on the phone only (no account yet) |
| First load served from a warm cache | **First load is slower** (measured ~70 s here for all leagues, photos and news), then cached and fast |

Not in this first native version yet: push notifications, reminders,
calendar/ICS export, team-of-the-round screen, extra-leagues catalogue
screen, national-team pages, player comparison, accounts/login, ads, and
the future paid predictions (see `src/features/predictions/`). The data
engine already contains most of those calls; they need screens, not a
rewrite. The web UI's fine polish (pitch spacing, photo framing, search
aliases) is simpler here and needs a real-phone pass.

## Structure (modular on purpose)

```
App.tsx                  shell only: language, onboarding, tabs, stack
src/core/                theme, i18n table, formatting, app context
src/data/                engine.ts (live data) · runtime.ts (on-device DB)
                         api.ts (the ONLY door screens use)
src/components/          Crest, Headshot, MatchRow, chips, cards
src/navigation/types.ts  one typed route union
src/features/            matches · standings · scorers · news · favorites
                         match-detail · team · player · search · predictions
tests/                   unit tests (node --test)
.github/workflows/       free APK build on GitHub Actions
```

**Paid predictions later, without rebuilding:** the model and any odds key
stay on a server, the app adds one client beside `api.ts` implementing
`PredictionProvider`, one route and one feature folder. Details and the
honesty rules are in `src/features/predictions/README.md`. Nothing paid,
no odds and no placeholder numbers ship today.

## Libraries (reviewed, open source only)

Checked on GitHub on 2026-12-13 (stars / licence / last push) before use:

- **expo/expo** — MIT, official React Native framework; SDK 58, Hermes.
- **react-native-async-storage** — MIT, the standard on-device storage.
- **react-native-safe-area-context**, **react-native-svg** — Expo SDK
  compatible versions, installed with `expo install`.
- **lucide** icons, **zod** for the engine's schemas.
- Reviewed and *not* added yet, to keep the first APK small and the build
  simple: react-navigation (the typed stack here is enough for now),
  Shopify FlashList (worth it when lists grow), MMKV (AsyncStorage is
  enough at this size), expo-notifications (needs a push design first).

No FotMob/SofaScore code or assets, no unreviewed scripts, no scraped
private APIs. Original code; public free data sources named above.

## Build the APK for free

**GitHub Actions (recommended, no account beyond GitHub):** push this
folder to the repository, open **Actions → Android APK → Run workflow**,
then download the `football-app-apk` artifact. It typechecks, runs the
tests, generates the native Android project and builds a release APK.

> The Actions APK is signed with the debug key, which is fine for testing
> on your own phone and sharing directly. Google Play needs your own
> release keystore — keep that file private, never commit it.

**Expo EAS (alternative):** `npx eas-cli@latest build -p android --profile preview`
(free tier, needs a free Expo account).

**Locally:** `npm install`, then `npx expo start` for development, or
`npx expo prebuild --platform android` + Android Studio.

## Checks run here

- `npx tsc --noEmit` — clean.
- `npm test` — 5/5.
- `npx expo-doctor` — 20/20.
- `npx expo export --platform android` — Hermes bundle built (3028 modules).
- Live engine, real sources: 156 matches, 8 leagues with logos, full
  standings (Botola 16), scorers with photos, Arabic news, transfers
  (40 latest / 30 top / 21 rumours), a match with both official XIs and
  stats, Arsenal squad 33 (29 photos), Haaland career with transfers and
  Norway totals.

**Not yet verified:** no Java/Android SDK in this environment, so the APK
itself was not compiled here, and nothing has been tested on a real phone.
First real-phone pass should check RTL layout, pitch spacing, photo
framing, first-load time on mobile data, and pull-to-refresh feel.


## Repository layout note

In this repository the native app lives in `native-app/` on the
`native-app` branch; the older web app on `main` is untouched. PNG assets
are stored as `assets/*.png.b64` text and restored byte-for-byte by
`scripts/restore-assets.sh` (the GitHub Actions workflow runs it before
building). Run that script once after cloning, before `npm install`.
