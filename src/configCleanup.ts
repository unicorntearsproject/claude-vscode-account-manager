import * as fs from "fs";
import * as path from "path";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Removes what an interrupted write or an abandoned reauthorization left in an
 * account's config folder: temp files (an hour old) and logins moved aside (a week
 * old). Both can hold refresh tokens that are spent or about to be, and nothing else
 * ever reads them. Returns the names removed.
 */
export function cleanAccountDir(dir: string, now = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const maxAge = name.includes(".tmp-")
      ? HOUR_MS
      : /\.(reauth-backup|foreign-login)-/.test(name)
        ? 7 * DAY_MS
        : undefined;
    if (maxAge === undefined) {
      continue;
    }
    const file = path.join(dir, name);
    try {
      if (now - fs.lstatSync(file).mtimeMs > maxAge) {
        fs.rmSync(file, { recursive: true, force: true });
        removed.push(name);
      }
    } catch {
      /* best effort */
    }
  }
  return removed;
}
