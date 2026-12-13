// Kick-offs are shown in Morocco time, as in the Muse version.
import type { AppLang } from "./i18n";

export const TZ = "Africa/Casablanca";
const locale = (lang: AppLang) => (lang === "ar" ? "ar-u-nu-latn" : lang === "fr" ? "fr-FR" : "en-GB");

export function timeLabel(iso: string, lang: AppLang): string {
  try {
    return new Intl.DateTimeFormat(locale(lang), { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));
  } catch { return iso.slice(11, 16); }
}
export function dayKey(iso: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
  } catch { return iso.slice(0, 10); }
}
export function todayKey(offsetDays = 0): string {
  return dayKey(new Date(Date.now() + offsetDays * 86400000).toISOString());
}
export function dateLabel(iso: string, lang: AppLang): string {
  try {
    return new Intl.DateTimeFormat(locale(lang), { timeZone: TZ, weekday: "short", day: "numeric", month: "short" }).format(new Date(iso));
  } catch { return iso.slice(0, 10); }
}
export function dayStripLabel(key: string, lang: AppLang): { top: string; num: string } {
  const d = new Date(`${key}T12:00:00Z`);
  try {
    return {
      top: new Intl.DateTimeFormat(locale(lang), { weekday: "short" }).format(d),
      num: new Intl.DateTimeFormat(locale(lang), { day: "numeric", month: "numeric" }).format(d),
    };
  } catch { return { top: "", num: key.slice(5) }; }
}
export function isHalftime(m: { state: string; statusLabel: string; clock: string | null }): boolean {
  // The engine marks «استراحة» only when the source itself says halftime.
  return m.state === "in" && m.statusLabel === "استراحة";
}
