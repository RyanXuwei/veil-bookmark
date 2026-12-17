// Card search and labels, without UI (also used by tests).
import type { Entry } from "./crypto";

export const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
};
/** Words of the query must all appear somewhere in the bookmark. */
export function matchesPreview(x: Entry, query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const p = x.preview;
  const text = [
    x.title,
    x.url,
    x.notes,
    x.folder,
    ...x.tags.map((t) => "#" + t),
    p?.title,
    p?.description,
    p?.site,
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  return words.every((w) => text.includes(w));
}

