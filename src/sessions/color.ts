/** Colors the user picks for accounts, projects and sessions, kept readable. No DOM, no Node. */
export type ColorKind = "account" | "project" | "session";
export type ColorChoices = Record<ColorKind, Record<string, string>>;

/** WCAG AA for normal text. */
export const MIN_CONTRAST = 4.5;

export const isHex = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);

type Rgb = [number, number, number];
const toRgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const toHex = (rgb: Rgb): string => "#" + rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("");

function luminance(hex: string): number {
  const [r, g, b] = toRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Black or white, whichever reads better; one of them always passes {@link MIN_CONTRAST}. */
export function textOn(background: string): string {
  return contrast("#ffffff", background) >= contrast("#000000", background) ? "#ffffff" : "#000000";
}

/** `color`, moved towards white or black only as far as it takes to be readable on `background`. */
export function readableOn(color: string, background: string): string {
  const target = toRgb(textOn(background));
  const from = toRgb(color);
  for (let step = 0; step <= 20; step++) {
    const mixed = toHex(from.map((c, i) => c + (target[i] - c) * (step / 20)) as Rgb);
    if (contrast(mixed, background) >= MIN_CONTRAST) return mixed;
  }
  return toHex(target);
}

/** Stored choices with anything malformed left out. */
export function cleanChoices(raw: unknown): ColorChoices {
  const result: ColorChoices = { account: {}, project: {}, session: {} };
  if (typeof raw !== "object" || raw === null) return result;
  for (const kind of Object.keys(result) as ColorKind[]) {
    const entries = (raw as Record<string, unknown>)[kind];
    if (typeof entries !== "object" || entries === null) continue;
    for (const [key, value] of Object.entries(entries)) if (isHex(value) && key !== "__proto__") result[kind][key] = value;
  }
  return result;
}
