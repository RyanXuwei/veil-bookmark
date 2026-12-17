// Bookmark edits, shared by the extension's background service and the
// mobile web app.
import {
  cleanFolderName,
  cleanPreview,
  isPreviewRef,
  safeUrl,
  type Entry,
  type EntryPreview,
  type Vault,
} from "./crypto";

/** Same page for preview purposes: ignores the #fragment and a final "/". */
export function samePage(a: string, b: string) {
  const key = (s: string) => {
    try {
      const u = new URL(s);
      u.hash = "";
      return u.href.replace(/\/$/, "");
    } catch {
      return s;
    }
  };
  return key(a) === key(b);
}

/** Adds or replaces a bookmark from form input (tags as "a, b"). */
export function upsertEntry(
  v: Vault,
  x: {
    id?: string;
    title?: unknown;
    url?: unknown;
    folder?: unknown;
    tags?: unknown;
    notes?: unknown;
    incognito?: unknown;
    preview?: unknown;
  },
): Entry {
  const old = v.entries.find((y) => y.id === x.id);
  const url = safeUrl(String(x.url));
  // A new preview from the page, else the old one while the address stays.
  // Editors may send the old preview back (same `at`): that is not new.
  const fresh = cleanPreview(x.preview);
  const keep = old?.preview && samePage(old.url, url) ? old.preview : undefined;
  const preview: EntryPreview | undefined =
    fresh && fresh.at !== old?.preview?.at ? fresh : keep;
  const entry: Entry = {
    id: old?.id || crypto.randomUUID(),
    title: String(x.title || "")
      .trim()
      .slice(0, 300),
    url,
    folder: String(x.folder || "")
      .trim()
      .slice(0, 100),
    tags: String(x.tags || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 30),
    notes: String(x.notes || "").slice(0, 5000),
    ...(old?.order !== undefined && old.folder === cleanFolderName(x.folder)
      ? { order: old.order }
      : {}),
    // Left out by editors that do not show it (the phone): keep as it was.
    ...((x.incognito === undefined ? old?.incognito : x.incognito === true)
      ? { incognito: true }
      : {}),
    ...(preview && { preview }),
    updated: Math.max(Date.now(), (old?.updated || 0) + 1),
    revision: crypto.randomUUID(),
    deleted: false,
  };
  if (!entry.title)
    entry.title = new URL(entry.url).hostname.replace(/^www\./i, "");
  v.entries = v.entries.filter((y) => y.id !== entry.id).concat(entry);
  return entry;
}

/** Marks a bookmark deleted (a tombstone, so the deletion syncs). */
export function deleteEntry(v: Vault, id: string) {
  const x = v.entries.find((y) => y.id === id);
  if (!x || x.deleted) return false;
  x.deleted = true;
  delete x.preview;
  x.updated = Math.max(Date.now(), x.updated + 1);
  x.revision = crypto.randomUUID();
  return true;
}

/** Sets or removes (null) a bookmark's card preview. */
export function setEntryPreview(v: Vault, id: string, p: unknown) {
  const x = v.entries.find((y) => y.id === id && !y.deleted);
  if (!x) return false;
  const next = p === null ? undefined : cleanPreview(p, isPreviewRef);
  if (p !== null && !next) return false;
  if (next) x.preview = next;
  else if (x.preview) delete x.preview;
  else return false;
  x.updated = Math.max(Date.now(), x.updated + 1);
  x.revision = crypto.randomUUID();
  return true;
}
