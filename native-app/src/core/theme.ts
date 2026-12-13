// Same ink-navy + emerald tokens as the Muse version, light and dark.
export interface Colors {
  bg: string; surface: string; surface2: string; text: string; dim: string;
  border: string; accent: string; onAccent: string; accentSoft: string;
  live: string; gold: string; goldSoft: string; hero: string; pitch: string;
}
export const LIGHT: Colors = {
  bg: "#e9eef3", surface: "#ffffff", surface2: "#e7edf3", text: "#0c1622",
  dim: "#56687a", border: "#d7e0e9", accent: "#007a55", onAccent: "#ffffff",
  accentSoft: "#dcf2e9", live: "#d92d20", gold: "#8f6200", goldSoft: "#fbf0cd",
  hero: "#0a2e26", pitch: "#147a4d",
};
export const DARK: Colors = {
  bg: "#080d14", surface: "#111a25", surface2: "#1a2634", text: "#f1f6fa",
  dim: "#9aabb9", border: "#243447", accent: "#2ed99a", onAccent: "#032117",
  accentSoft: "#0c2b21", live: "#ff665e", gold: "#f2c230", goldSoft: "#2c230d",
  hero: "#07231c", pitch: "#0f5c3a",
};
export const radius = 16;
