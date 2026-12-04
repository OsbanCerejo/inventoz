// Purchasing design tokens (R0.5). The values come from the reviewed prototypes, so the built screens match
// what the owner approved. Used only inside the Purchasing section; the rest of Inventoz is unchanged.
// Every text/background pair is checked for contrast by test/purchasing/contrast.test.ts.

export const tokens = {
  color: {
    bg: "#eef1f5",
    surface: "#ffffff",
    surface2: "#f7f9fc",
    ink: "#18212d",
    muted: "#5d6778",
    line: "#dde3ec",
    accent: "#2a4cae",
    accentSoft: "#e6ecfb",
    bar: "#1d2b45",
    barInk: "#e9eef8",
  },
  // Status tones: always shown with a text label, never by colour alone.
  tone: {
    neutral: { fg: "#4a5568", bg: "#edf0f4" },
    info: { fg: "#2a4cae", bg: "#e6ecfb" },
    ok: { fg: "#11724a", bg: "#e0f3e8" },
    warn: { fg: "#8a5200", bg: "#fdf0d8" },
    bad: { fg: "#b3261e", bg: "#fde7e4" },
    held: { fg: "#6b3fa0", bg: "#f1e9fb" },
  },
  radius: 8,
  font: {
    numeric: '"Roboto", "Segoe UI", system-ui, sans-serif',
    mono: 'ui-monospace, "Cascadia Mono", Consolas, monospace',
  },
} as const;

export type Tone = keyof typeof tokens.tone;

/** 4-pixel spacing scale. */
export const space = (n: number): number => n * 4;
