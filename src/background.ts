import { captureSummary, SUMMARY_TTL } from "./summary-capture";
import { applyActionMode as applyMode, getActionMode, privatePopup } from "./side-panel";
import { bookmarkKey, lookupBookmarkTitle } from "./bookmark-title";
import type { SummarySource } from "./local-summary";
import {
  b64,
  unb64,
  derive,
  cleanDrawing,
  cleanRecordings,
  cleanImages,
  imageBytes,
  VAULT_IMAGE_BYTES,
  decrypt,
  merge,
  emptyVault,
  safeUrl,
  seal,
  newDataKey,
  exportKey,
  importKey,
  setPassword,
  setRecovery,
  openWithPassword,
  openWithRecovery,
  newRecoveryCode,
  parseRecoveryCode,
  verifySlots,
  validateEnvelope,
  type Memo,
  MEMO_MAX,
  type Envelope,
  type SealedEnvelope,
  type KeySlots,
  type Vault,
  type Entry,
  type Folder,
  type FolderKind,
  cleanFolderName,
  folderId,
  isPreviewRef,
  PREVIEW_MARK,
  type EntryPreview,
} from "./crypto";
import { capturePreview } from "./page-preview";
import { deleteMemo, upsertMemo } from "./memo-ops";
import { clipNote, fetchPicture, type Clip } from "./clip";
import { loadLang, t } from "./i18n";
import {
  folderTree,
  isPrivate,
  joinPath,
  parentOf,
  PRIVATE_FOLDER,
  within,
} from "./folders";
import {
  clearClientId,
  clearTokens,
  listSnapshots,
  oauthSource,
  readRemote,
  removeSnapshots,
  setClientId,
  upload,
  userClientId,
} from "./drive";
import { mergeSnapshots, VaultMismatch } from "./sync-core";
import { deleteEntry, setEntryPreview, upsertEntry } from "./entry-ops";
const TIMEOUT = 15 * 60 * 1000;
type Session = {
  key: string; // data key (DEK), raw base64
  id: string;
  // Password key and salt, kept only to read legacy v1 snapshots in Drive.
  legacy?: { salt: string; kek: string };
  expires: number;
  nonce: string;
  windowIds: number[];
};
let queue = Promise.resolve();
let lockGeneration = 0;
async function lock() {
  lockGeneration++;
  clearCaches(); // no decrypted data stays in memory once locked
  await chrome.storage.session.remove([
    "session",
    "capture",
    "passwordProof",
    "summaryJobs",
    "currentFolder",
    "currentFolderIncognito",
  ]);
  await chrome.alarms.clear("veilmark-lock");
}
async function session(): Promise<Session> {
  const { session: s } = await chrome.storage.session.get<{
    session?: Session;
  }>("session");
  if (!s) throw Error(LOCKED);
  if (s.expires <= Date.now()) {
    await lock();
    throw Error(LOCKED);
  }
  const windows = await chrome.windows.getAll({
    windowTypes: ["normal", "popup"],
  });
  if (!s.windowIds?.some((id) => windows.some((w) => w.id === id))) {
    await lock();
    throw Error("瀏覽器工作階段已結束，請重新解鎖");
  }
  return s;
}
async function keyOf(s: Session) {
  return importKey(s.key);
}
async function touch(s: Session, initial = false, generation = lockGeneration) {
  if (!initial && (await session()).nonce !== s.nonce)
    throw Error("已上鎖，請重新解鎖");
  if (generation !== lockGeneration) throw Error("已上鎖，請重新解鎖");
  s.windowIds = (
    await chrome.windows.getAll({ windowTypes: ["normal", "popup"] })
  )
    .filter((w) => w.id !== undefined)
    .map((w) => w.id!);
  if (!s.windowIds.length)
    throw Error("請開啟 Chrome 視窗後使用 Veil Bookmark");
  s.expires = Date.now() + TIMEOUT;
  await chrome.storage.session.set({ session: s });
  await chrome.alarms.create("veilmark-lock", { when: s.expires });
}
type Opened = {
  v: Vault;
  dek: CryptoKey;
  sealed: SealedEnvelope;
  legacy?: { salt: string; kek: CryptoKey };
};
/** Opens a v1 or v3 envelope with the master password. A v1 envelope is
 *  migrated to v3 with a fresh data key (same password and salt). */
async function openPassword(input: unknown, password: string): Promise<Opened> {
  const e = validateEnvelope(input);
  if (e.version === 1) {
    const kek = await derive(password, e.salt);
    const v = await decrypt(e, kek);
    const dek = await newDataKey();
    const keys = await setPassword(dek, e.id, password, undefined, e.salt);
    return {
      v,
      dek,
      sealed: await seal(v, dek, keys),
      legacy: { salt: e.salt, kek },
    };
  }
  const { dek, kek } = await openWithPassword(e, password);
  const v = await decrypt(e, dek);
  return { v, dek, sealed: e, legacy: { salt: e.keys.salt, kek } };
}
async function startSession(o: Opened, generation = lockGeneration) {
  await touch(
    {
      key: await exportKey(o.dek),
      id: o.sealed.id,
      ...(o.legacy && {
        legacy: { salt: o.legacy.salt, kek: await exportKey(o.legacy.kek) },
      }),
      expires: 0,
      nonce: crypto.randomUUID(),
      windowIds: [],
    },
    true,
    generation,
  );
}
async function local() {
  return (await chrome.storage.local.get("vault")).vault as
    Envelope | undefined;
}

// ---- Local storage layout --------------------------------------------------
// Layout 3 keeps three kinds of encrypted records:
//   vault        bookmarks + all folder records (memos: [])
//   vaultMemos   notes: text, drawings and the picture/audio details, where
//                each picture or clip's data is replaced by a reference
//                ("\u0000vm:<SHA-256 of the data>")
//   vm:<hash>    one picture or audio clip, encrypted on its own
//   vaultMedia   the hashes the notes refer to
//   vaultLayout  3
// Editing a bookmark re-encrypts only the bookmark part; editing a note's
// text re-encrypts only the note text; a picture is encrypted once, when it
// is added, and identical pictures are stored once. Each save writes all of
// its records in one chrome.storage.local.set (atomic). Pictures no longer
// referenced are removed only after that write. Layout 2 (no media records)
// and the older single envelope are read as before and converted on the
// next save. Google Drive snapshots and backup files keep one envelope with
// everything, including the picture data.
type Part = "entries" | "memos" | "all";
const NOTES_MISSING =
  "記事資料不完整，無法開啟。請從 Google Drive 或加密備份還原。";
const MEDIA_MISSING =
  "記事的圖片或錄音資料不完整。請從 Google Drive 或加密備份還原。";
const MARK = "\u0000vm:";
const isMark = (d: string) => d.startsWith(MARK);
// Decrypted parts by ciphertext, so each request does not decrypt the notes
// again. Callers get a copy: requests modify the vault in place. Cleared when
// the vault locks.
const partCache = new Map<string, Vault>();
const mediaCache = new Map<string, string>(); // hash -> picture/audio data
const hashOf = new Map<string, string>(); // picture/audio data -> hash
// Bookmark card pictures: like note pictures, each is its own encrypted
// record ("vp:<hash>", list in "vaultPreviews"), and the bookmark part holds
// a reference, so editing a bookmark does not re-encrypt every picture.
// A missing picture only drops that picture (it can be captured again).
const previewCache = new Map<string, string>(); // hash -> data: URL
const previewHashOf = new Map<string, string>();
function clearCaches() {
  partCache.clear();
  mediaCache.clear();
  hashOf.clear();
  previewCache.clear();
  previewHashOf.clear();
}
async function decryptPart(e: Envelope, dek: CryptoKey) {
  const key = e.version === 3 ? `${e.id}|${e.iv}` : "";
  let v = key ? partCache.get(key) : undefined;
  if (!v) {
    v = await decrypt(e, dek);
    if (key) {
      if (partCache.size > 4) partCache.clear();
      partCache.set(key, v);
    }
  }
  return structuredClone(v);
}
const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) =>
  hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
type MediaRecord = { iv: string; ciphertext: string };
const mediaAad = (vaultId: string, hash: string, kind = "media") =>
  new TextEncoder().encode(`Veilmark|${kind}|${vaultId}|${hash}`);
async function sealMedia(
  dek: CryptoKey,
  vaultId: string,
  hash: string,
  data: string,
  kind = "media",
): Promise<MediaRecord> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: mediaAad(vaultId, hash, kind) },
    dek,
    new TextEncoder().encode(data),
  );
  return { iv: b64(iv), ciphertext: b64(new Uint8Array(ct)) };
}
async function openMedia(
  dek: CryptoKey,
  vaultId: string,
  hash: string,
  r: MediaRecord,
  kind = "media",
) {
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: unb64(r.iv),
        additionalData: mediaAad(vaultId, hash, kind),
      },
      dek,
      unb64(r.ciphertext),
    );
    const data = new TextDecoder().decode(pt);
    if ((await sha256(data)) === hash) return data;
  } catch {}
  throw Error(MEDIA_MISSING);
}
/** Every picture and audio clip in the notes. */
function mediaItems(v: Vault) {
  const out: { data: string }[] = [];
  for (const m of v.memos) {
    for (const i of m.images || []) out.push(i);
    for (const r of m.recordings || []) out.push(r);
  }
  return out;
}
/** Puts the picture and audio data back in place of the references. */
async function withMedia(v: Vault, dek: CryptoKey) {
  const need = new Set<string>();
  for (const x of mediaItems(v))
    if (isMark(x.data) && !mediaCache.has(x.data.slice(MARK.length)))
      need.add(x.data.slice(MARK.length));
  if (need.size) {
    const keys = [...need].map((h) => "vm:" + h);
    const st = await chrome.storage.local.get(keys);
    for (const h of need) {
      const r = st["vm:" + h] as MediaRecord | undefined;
      try {
        if (r) {
          const data = await openMedia(dek, v.id, h, r);
          mediaCache.set(h, data);
          hashOf.set(data, h);
        }
      } catch {}
    }
  }
  // A missing or damaged record keeps its reference: the vault still opens,
  // nothing is dropped, and backups / Drive refuse with a clear message.
  for (const x of mediaItems(v))
    if (isMark(x.data) && mediaCache.has(x.data.slice(MARK.length)))
      x.data = mediaCache.get(x.data.slice(MARK.length))!;
  return v;
}
/** Card pictures by hash (from the cache or their records). */
async function previewData(dek: CryptoKey, vaultId: string, hashes: string[]) {
  const need = [...new Set(hashes)].filter((h) => !previewCache.has(h));
  if (need.length) {
    const st = await chrome.storage.local.get(need.map((h) => "vp:" + h));
    for (const h of need) {
      const r = st["vp:" + h] as MediaRecord | undefined;
      if (!r) continue;
      try {
        const data = await openMedia(dek, vaultId, h, r, "preview");
        if (previewCache.size > 3000) previewCache.clear();
        previewCache.set(h, data);
        previewHashOf.set(data, h);
      } catch {}
    }
  }
  return previewCache;
}
const previewRef = (e: Entry) =>
  e.preview?.image && isPreviewRef(e.preview.image)
    ? e.preview.image.slice(PREVIEW_MARK.length)
    : "";
/** Puts the card pictures back in place of their references. */
async function withPreviews(v: Vault, dek: CryptoKey) {
  const refs = v.entries.map(previewRef).filter(Boolean);
  if (!refs.length) return v;
  const cache = await previewData(dek, v.id, refs);
  for (const e of v.entries) {
    const h = previewRef(e);
    if (!h) continue;
    if (cache.has(h)) e.preview!.image = cache.get(h);
    else delete e.preview!.image;
  }
  return v;
}
/** The vault on this computer. With `full` false, pictures and audio stay as
 *  references (for the popup, which never shows them); such a vault must
 *  never be uploaded or exported. */
async function readVault(dek: CryptoKey, full = true): Promise<Vault> {
  const st = await chrome.storage.local.get([
    "vault",
    "vaultMemos",
    "vaultLayout",
  ]);
  if (!st.vault) throw Error("尚無保險庫");
  const a = await decryptPart(validateEnvelope(st.vault), dek);
  if (full) await withPreviews(a, dek);
  if (st.vaultLayout !== 2 && st.vaultLayout !== 3) return a; // one envelope
  if (!st.vaultMemos) throw Error(NOTES_MISSING);
  const b = await decryptPart(validateEnvelope(st.vaultMemos), dek);
  if (b.id !== a.id) throw Error(NOTES_MISSING);
  if (full) await withMedia(b, dek);
  // A union, so nothing is lost even if an older release wrote "vault".
  return merge(a, b);
}
/** Refuses to let references leave this computer (Drive, backups). */
function assertFull(v: Vault) {
  if (mediaItems(v).some((x) => isMark(x.data))) throw Error(MEDIA_MISSING);
  return v;
}
const entriesPart = (v: Vault): Vault => ({ ...v, memos: [] });
const memosPart = (v: Vault): Vault => ({ ...v, entries: [], folders: [] });
/** Saves the vault on this computer; `part` says what changed. Other values
 *  in `extra` are written in the same atomic call. */
async function writeVault(
  v: Vault,
  dek: CryptoKey,
  keys: KeySlots,
  part: Part = "all",
  extra: Record<string, unknown> = {},
) {
  const st = await chrome.storage.local.get([
    "vault",
    "vaultMemos",
    "vaultLayout",
    "vaultMedia",
    "vaultPreviews",
  ]);
  const old = st.vault as Envelope | undefined;
  // Every part unless the stored layout already matches and keys are equal.
  if (
    st.vaultLayout !== 3 ||
    !st.vaultMemos ||
    !old ||
    old.version !== 3 ||
    old.id !== v.id ||
    JSON.stringify(old.keys) !== JSON.stringify(keys)
  )
    part = "all";
  const set: Record<string, unknown> = { ...extra, vaultLayout: 3 };
  const stored = new Set<string>(
    st.vaultLayout === 3 && Array.isArray(st.vaultMedia) ? st.vaultMedia : [],
  );
  let unused: string[] = [];
  let unusedPreviews: string[] = [];
  if (part !== "memos") {
    // Card pictures become references; new ones get their own record.
    const storedPreviews = new Set<string>(
      st.vaultLayout === 3 && Array.isArray(st.vaultPreviews)
        ? st.vaultPreviews
        : [],
    );
    const refs = new Set<string>();
    const entries: Entry[] = [];
    for (const e of v.entries) {
      const img = e.preview?.image;
      if (!img) {
        entries.push(e);
        continue;
      }
      let hash: string;
      if (isPreviewRef(img)) hash = img.slice(PREVIEW_MARK.length);
      else {
        hash = previewHashOf.get(img) || (await sha256(img));
        previewCache.set(hash, img);
        previewHashOf.set(img, hash);
        if (!storedPreviews.has(hash) && !set["vp:" + hash])
          set["vp:" + hash] = await sealMedia(dek, v.id, hash, img, "preview");
      }
      refs.add(hash);
      entries.push({ ...e, preview: { ...e.preview!, image: PREVIEW_MARK + hash } });
    }
    set.vault = await seal({ ...entriesPart(v), entries }, dek, keys);
    set.vaultPreviews = [...refs];
    unusedPreviews = [...storedPreviews].filter((h) => !refs.has(h));
  }
  if (part !== "entries") {
    // Notes: each picture/clip becomes a reference; new ones are encrypted
    // into their own record in this same write.
    // A copy of the note records (the caller's vault keeps the real data).
    const notes: Vault = {
      ...memosPart(v),
      memos: v.memos.map((m) => ({
        ...m,
        ...(m.images && { images: m.images.map((i) => ({ ...i })) }),
        ...(m.recordings && {
          recordings: m.recordings.map((r) => ({ ...r })),
        }),
      })),
    };
    const refs = new Set<string>();
    for (const x of mediaItems(notes)) {
      let hash: string;
      if (isMark(x.data)) hash = x.data.slice(MARK.length);
      else {
        // Known pictures are not hashed again on every save.
        hash = hashOf.get(x.data) || (await sha256(x.data));
        mediaCache.set(hash, x.data);
        hashOf.set(x.data, hash);
        if (!stored.has(hash) && !set["vm:" + hash])
          set["vm:" + hash] = await sealMedia(dek, v.id, hash, x.data);
        x.data = MARK + hash;
      }
      refs.add(hash);
    }
    set.vaultMemos = await seal(notes, dek, keys);
    set.vaultMedia = [...refs];
    unused = [...stored].filter((h) => !refs.has(h));
  }
  await chrome.storage.local.set(set);
  // Only after the notes no longer refer to them.
  if (unused.length || unusedPreviews.length)
    await chrome.storage.local.remove([
      ...unused.map((h) => "vm:" + h),
      ...unusedPreviews.map((h) => "vp:" + h),
    ]);
}
/** Removes picture/audio records nothing refers to (e.g. a cleanup cut
 *  short). Run on unlock; cheap with chrome.storage.local.getKeys. */
async function pruneMedia() {
  const st = await chrome.storage.local.get([
    "vaultLayout",
    "vaultMedia",
    "vaultPreviews",
  ]);
  if (st.vaultLayout !== 3 || !Array.isArray(st.vaultMedia)) return;
  const local = chrome.storage.local as unknown as {
    getKeys?: () => Promise<string[]>;
  };
  const all = local.getKeys
    ? await local.getKeys()
    : Object.keys(await chrome.storage.local.get(null));
  const keep = new Set(st.vaultMedia.map((h: string) => "vm:" + h));
  const keepPreviews = new Set(
    (Array.isArray(st.vaultPreviews) ? st.vaultPreviews : []).map(
      (h: string) => "vp:" + h,
    ),
  );
  const extra = all.filter(
    (k) =>
      (k.startsWith("vm:") && !keep.has(k)) ||
      (k.startsWith("vp:") && !keepPreviews.has(k)),
  );
  if (extra.length) await chrome.storage.local.remove(extra);
}
/** One envelope with everything, for Google Drive and backup files. */
async function combined(dek: CryptoKey) {
  const e = await local();
  if (!e || e.version !== 3) throw Error("請先建立或還原保險庫");
  return seal(assertFull(await readVault(dek)), dek, e.keys);
}
async function localKeys(): Promise<KeySlots> {
  const e = await local();
  if (!e || e.version !== 3) throw Error("請先建立或還原保險庫");
  return e.keys;
}
async function save(v: Vault, s: Session, keys?: KeySlots, part: Part = "all") {
  await session();
  const k = keys || (await localKeys());
  await writeVault(v, await keyOf(s), k, keys ? "all" : part);
}
async function rateLimited<T>(fn: () => Promise<T>) {
  const { attempts = 0, nextAttempt = 0 } = await chrome.storage.session.get<{
    attempts?: number;
    nextAttempt?: number;
  }>(["attempts", "nextAttempt"]);
  if (Date.now() < nextAttempt) throw Error("嘗試次數過多，請稍後再試");
  try {
    const r = await fn();
    await chrome.storage.session.remove(["attempts", "nextAttempt"]);
    return r;
  } catch (err) {
    await chrome.storage.session.set({
      attempts: attempts + 1,
      nextAttempt:
        Date.now() + Math.min(60000, 1000 * 2 ** Math.min(attempts, 6)),
    });
    throw err;
  }
}
const OTHER_VAULT =
  "Drive 含有另一個保險庫。請保留本機備份，於新安裝中從 Drive 還原，避免覆蓋。";
// Drive holds a vault with a different key: sync stops and the user chooses
// which copy to keep in Sync & backup (DRIVE_USE_REMOTE / DRIVE_REPLACE).
const DRIVE_CONFLICT =
  "Google Drive 已有另一個保險庫，請在「同步與備份」選擇要保留哪一份。";
async function conflict() {
  await chrome.storage.local.set({ driveConflict: true });
  return Error(DRIVE_CONFLICT);
}
/** Opens and merges the Drive snapshots with the Drive vault's password. */
async function openDrive(envelopes: Envelope[], password: string) {
  if (!envelopes.length) throw Error("Drive 尚無 Veil Bookmark 備份");
  // Open with the newest key slots so a password reset elsewhere is honoured.
  const sealedOnes = envelopes
    .filter((x): x is SealedEnvelope => x.version === 3)
    .sort((a, b) => b.keys.updated - a.keys.updated);
  const first = sealedOnes[0] || envelopes[0];
  const o = await rateLimited(() => openPassword(first, password));
  let v = o.v;
  for (const e of envelopes) {
    if (e.id !== o.sealed.id)
      throw Error("Drive 含有不同保險庫，請改用加密檔案還原");
    try {
      v = merge(
        v,
        e.version === 1
          ? await decrypt(e, await derive(password, e.salt))
          : await decrypt(e, o.dek),
      );
    } catch {
      throw Error("Drive 含有不同保險庫，請改用加密檔案還原");
    }
  }
  return { ...o, v, sealed: await seal(v, o.dek, o.sealed.keys) };
}
// One sync at a time. Reading and writing Google Drive (the slow part) runs
// outside the request queue so the popup and the notebook stay responsive;
// only merging into this computer's vault waits in the queue, and it reads
// the local vault there, so edits made meanwhile are never overwritten.
let syncChain: Promise<unknown> = Promise.resolve();
async function sync(interactive = false, inQueue = false): Promise<Vault> {
  const run = async () => {
    await session();
    const { t, envelopes, ids } = await readRemote(interactive);
    const step = async () => {
      const s = await session();
      const dek = await keyOf(s);
      const e = await local();
      if (!e) throw Error("請先建立或還原保險庫");
      let keys = await localKeys();
      const before = await readVault(dek);
      let merged;
      try {
        merged = await mergeSnapshots({
          v: before,
          dek,
          keys,
          envelopes,
          ...(s.legacy && {
            legacy: {
              salt: s.legacy.salt,
              kek: await importKey(s.legacy.kek),
            },
          }),
        });
      } catch (err) {
        if (err instanceof VaultMismatch) throw await conflict();
        throw err;
      }
      const v = merged.v;
      const keysChanged = JSON.stringify(keys) !== JSON.stringify(merged.keys);
      keys = merged.keys;
      await session();
      // Only the parts Drive changed are written here.
      const same = (a: Vault, b: Vault) =>
        JSON.stringify(merge(a, a)) === JSON.stringify(merge(b, b));
      const entriesChanged = !same(entriesPart(v), entriesPart(before));
      const memosChanged = !same(memosPart(v), memosPart(before));
      if (keysChanged || entriesChanged || memosChanged)
        await writeVault(
          v,
          dek,
          keys,
          keysChanged || (entriesChanged && memosChanged)
            ? "all"
            : entriesChanged
              ? "entries"
              : "memos",
        );
      return { v, dek, keys, upload: merged.upload, damaged: merged.damaged };
    };
    const r = inQueue ? await step() : await serialized(step);
    if (r.upload) {
      await upload(t, await seal(assertFull(r.v), r.dek, r.keys));
      // Snapshots that could not be read are kept, never deleted.
      await removeSnapshots(
        t,
        ids.filter((_, i) => !r.damaged.includes(i)),
      );
    }
    await chrome.storage.local.set({
      lastSync: Date.now(),
      syncError: "",
      driveConflict: false,
    });
    return r.v;
  };
  // A sync requested from a page already holds the request queue.
  if (inQueue) return run();
  const task = syncChain.then(run, run);
  syncChain = task.catch(() => {});
  return task;
}
const LOCKED = "已上鎖，請重新解鎖";
// Requests from the popup that work without picture and audio data.
const LITE_OK = new Set([
  "LIST",
  "UPSERT",
  "DELETE",
  "MEMO_META",
  "MEMO_DELETE",
  "REORDER",
  "FOLDER_ORDER",
  "FOLDER_CREATE",
  "FOLDER_RENAME",
  "FOLDER_DELETE",
  "TOUCH",
  "OPEN",
  "PREVIEW_SET",
  "PREVIEW_IMAGES",
]);
// The popup is often open for only a few seconds, so background sync must not
// wait for the 5-minute tick: pull right after unlocking and push about a
// second after each change. The alarm is a fallback in case Chrome stops the
// service worker before the timer fires. Changes made while sync could not run
// (locked, offline) stay in the local vault and are merged on the next sync.
const QUICK_SYNC_MS = 1000;
let quickTimer: ReturnType<typeof setTimeout> | undefined;
async function requestSync(delay = QUICK_SYNC_MS) {
  const { driveEnabled } = await chrome.storage.local.get("driveEnabled");
  if (!driveEnabled) return;
  await chrome.alarms.create("veilmark-sync-soon", { delayInMinutes: 0.5 });
  clearTimeout(quickTimer);
  // Returns the sync (Chrome ignores it; tests can wait for it).
  quickTimer = setTimeout(() => backgroundSync(), delay);
}
async function backgroundSync() {
  const { driveEnabled } = await chrome.storage.local.get("driveEnabled");
  if (!driveEnabled) return;
  try {
    await session();
  } catch {
    return; // Locked: nothing to sync until the next unlock; not an error.
  }
  try {
    await sync();
    await chrome.alarms.clear("veilmark-sync-soon");
  } catch (e) {
    try {
      await session();
    } catch {
      return; // Locked while syncing.
    }
    await chrome.storage.local.set({ syncError: (e as Error).message });
  }
}
function folderKind(k: unknown): FolderKind {
  if (k !== "entry" && k !== "memo") throw Error("未知操作");
  return k;
}
/** Folder paths in use (records, items and their ancestors). */
function liveFolders(v: Vault, kind: FolderKind) {
  const items: { folder?: string; deleted: boolean }[] =
    kind === "entry" ? v.entries : v.memos;
  return folderTree(
    kind,
    v.folders,
    items.filter((x) => !x.deleted),
  );
}
/** A folder record for the path and each missing ancestor. */
function ensureFolder(v: Vault, kind: FolderKind, path: string) {
  const chain: string[] = [];
  for (let p = path; p; p = parentOf(p)) chain.unshift(p);
  for (const p of chain) {
    const rec = (v.folders || []).find(
      (f) => f.id === folderId(kind, p) && !f.deleted,
    );
    if (!rec) upsertFolder(v, kind, p);
  }
}
/** Renames (or moves) a folder with everything below it. */
function renameTree(v: Vault, kind: FolderKind, from: string, to: string) {
  if (!from || !to || from === to) return;
  if (within(to, from)) throw Error("不能把資料夾移到它自己的子資料夾");
  const live = liveFolders(v, kind);
  const moving = live.filter((p) => within(p, from));
  for (const p of moving) {
    const next = to + p.slice(from.length);
    if (live.includes(next) && !within(next, from))
      throw Error("已有同名資料夾");
  }
  ensureFolder(v, kind, parentOf(to));
  for (const p of moving) {
    const next = to + p.slice(from.length);
    const old = (v.folders || []).find(
      (f) => f.id === folderId(kind, p) && !f.deleted,
    );
    upsertFolder(v, kind, next, old?.order);
    removeFolder(v, kind, p);
    moveItems(v, kind, p, next);
  }
}
function upsertFolder(
  v: Vault,
  kind: FolderKind,
  name: string,
  order?: number,
) {
  const folders = (v.folders ||= []);
  const id = folderId(kind, name);
  const old = folders.find((f) => f.id === id);
  const next =
    order ??
    (old && !old.deleted ? old.order : undefined) ??
    Math.max(
      -1,
      ...folders
        .filter((f) => f.kind === kind && !f.deleted)
        .map((f) => f.order),
    ) + 1;
  if (old && !old.deleted && old.order === next) return;
  const f: Folder = {
    id,
    kind,
    name,
    order: next,
    updated: Math.max(Date.now(), (old?.updated || 0) + 1),
    revision: crypto.randomUUID(),
    deleted: false,
  };
  v.folders = folders.filter((x) => x.id !== id).concat(f);
}
function removeFolder(v: Vault, kind: FolderKind, name: string) {
  const f = (v.folders || []).find((x) => x.id === folderId(kind, name));
  if (!f || f.deleted) return;
  f.deleted = true;
  f.updated = Math.max(Date.now(), f.updated + 1);
  f.revision = crypto.randomUUID();
}
function moveItems(v: Vault, kind: FolderKind, from: string, to: string) {
  const items: {
    folder?: string;
    order?: number;
    updated: number;
    revision: string;
    deleted: boolean;
  }[] = kind === "entry" ? v.entries : v.memos;
  for (const x of items)
    if (!x.deleted && (x.folder || "") === from && from) {
      x.folder = to;
      if (!to) delete x.order;
      x.updated = Math.max(Date.now(), x.updated + 1);
      x.revision = crypto.randomUUID();
    }
}
async function handle(m: any, sender: chrome.runtime.MessageSender) {
  if (m.type === "SUMMARY_GET" || m.type === "SUMMARY_SAVE") {
    const s = await session();
    const { summaryJobs = {} } = await chrome.storage.session.get<{
      summaryJobs?: Record<string, SummarySource>;
    }>("summaryJobs");
    const source = Object.hasOwn(summaryJobs, m.id)
      ? summaryJobs[m.id]
      : undefined;
    if (!source || Date.now() - source.at > SUMMARY_TTL)
      throw Error("摘要頁面已過期，請重新右鍵擷取");
    if (m.type === "SUMMARY_GET") return { source, authorization: s.nonce };
    if (m.authorization !== s.nonce) throw Error("已上鎖，請重新解鎖");
    if (
      typeof m.summary !== "string" ||
      !m.summary.trim() ||
      m.summary.length > 30000
    )
      throw Error("摘要內容無效");
    const v = await readVault(await keyOf(s), true);
    const clip = clipNote({
      text:
        t("本機 AI 摘要") +
        "\n" +
        m.summary +
        "\n\n" +
        new Date(source.at).toISOString() +
        (source.truncated ? "\n" + t("本摘要僅涵蓋頁面前段文字") : ""),
      pageTitle: source.title,
      pageUrl: source.url,
    });
    clip.title = (t("摘要") + " · " + source.title).slice(0, 200);
    const memo = upsertMemo(v, clip);
    await save(v, s, undefined, "memos");
    await touch(s);
    delete summaryJobs[m.id];
    await chrome.storage.session.set({ summaryJobs });
    void requestSync();
    return { id: memo.id };
  }
  if (m.type === "OPEN_PRIVATE") {
    await chrome.windows.create({ incognito: true });
    return;
  }
  if (m.type === "OPEN_SETTINGS") {
    await chrome.tabs.create({
      url: `chrome://extensions/?id=${chrome.runtime.id}`,
    });
    return;
  }
  const sourceId = m.sourceWindowId ?? sender.tab?.windowId;
  const sourceWindow = Number.isInteger(sourceId)
    ? await chrome.windows.get(sourceId)
    : await chrome.windows.getCurrent();
  if (m.type === "STATUS") {
    let unlocked = false;
    try {
      await session();
      unlocked = true;
    } catch {}
    const e = await local();
    const settings = await chrome.storage.local.get([
      "driveEnabled",
      "driveConflict",
      "lastSync",
      "syncError",
    ]);
    return {
      incognito: !!sourceWindow.incognito,
      allowed: await chrome.extension.isAllowedIncognitoAccess(),
      exists: !!e,
      hasRecovery: e?.version === 3 && !!e.keys.recovery,
      unlocked,
      configured: !!(await oauthSource()),
      oauthSource: await oauthSource(),
      oauthClientId: (await userClientId()) || "",
      redirectUrl: chrome.identity?.getRedirectURL?.() || "",
      ...settings,
      // Older versions recorded "locked" as a sync error on every tick.
      syncError: settings.syncError === LOCKED ? "" : settings.syncError || "",
    };
  }
  if (m.type === "LOCK") {
    await lock();
    return;
  }
  if (m.type === "CREATE") {
    if (await local()) throw Error("已有保險庫");
    if (typeof m.password !== "string" || m.password.length < 4)
      throw Error("主密碼至少 4 個字元");
    const generation = lockGeneration;
    const id = crypto.randomUUID();
    const v: Vault = emptyVault(id);
    const dek = await newDataKey();
    const code = newRecoveryCode();
    let keys = await setPassword(dek, id, m.password);
    keys = await setRecovery(dek, id, code.bytes, keys);
    await writeVault(v, dek, keys);
    const sealed = (await local()) as SealedEnvelope;
    await startSession({ v, dek, sealed }, generation);
    return { recoveryKey: code.code };
  }
  if (m.type === "UNLOCK") {
    const generation = lockGeneration;
    const e = await local();
    if (!e) throw Error("尚無保險庫");
    const o = await rateLimited(() => openPassword(e, m.password));
    // "vault" may hold only the bookmarks: read both parts.
    const v = o.sealed === e ? await readVault(o.dek) : o.v;
    if (o.sealed !== e) await writeVault(v, o.dek, o.sealed.keys); // v1 → v3
    await startSession({ ...o, v }, generation);
    await applyClips(v);
    await applyBookmarkClips(v);
    void serialized(pruneMedia).catch(() => {});
    await requestSync(0);
    return v;
  }
  if (m.type === "RESTORE") {
    if (await local()) throw Error("只可在空白安裝還原，請先保留現有備份");
    const generation = lockGeneration;
    const o = await rateLimited(() => openPassword(m.envelope, m.password));
    await writeVault(o.v, o.dek, o.sealed.keys);
    await startSession(o, generation);
    return o.v;
  }
  if (m.type === "RECOVER") {
    // Forgot the master password: unlock with the recovery key, set a new
    // password and issue a new recovery key (the old one is now exposed).
    const generation = lockGeneration;
    if (typeof m.newPassword !== "string" || m.newPassword.length < 4)
      throw Error("主密碼至少 4 個字元");
    const existing = await local();
    if (existing && m.envelope)
      throw Error("只可在空白安裝還原，請先保留現有備份");
    const e = validateEnvelope(existing || m.envelope);
    if (e.version !== 3) throw Error("這個保險庫尚未建立救援金鑰");
    const bytes = parseRecoveryCode(m.recoveryKey);
    const dek = await rateLimited(() => openWithRecovery(e, bytes));
    const v = existing ? await readVault(dek) : await decrypt(e, dek);
    const code = newRecoveryCode();
    let keys = await setPassword(dek, e.id, m.newPassword, e.keys);
    keys = await setRecovery(dek, e.id, code.bytes, keys);
    await writeVault(v, dek, keys);
    const sealed = (await local()) as SealedEnvelope;
    await startSession({ v, dek, sealed }, generation);
    await requestSync(0);
    return { recoveryKey: code.code };
  }
  if (m.type === "DRIVE_PROBE") {
    // New installation: is there a vault in Drive to restore? Only lists the
    // app-data folder (nothing is downloaded). Without `interactive` it never
    // shows a Google prompt, so it only answers when this Google account has
    // already authorised Veil Bookmark.
    if (await local()) return { state: "exists" };
    if (!(await oauthSource())) return { state: "unavailable" };
    try {
      const { ids } = await listSnapshots(m.interactive === true);
      return { state: ids.length ? "found" : "empty" };
    } catch (e) {
      if (m.interactive === true) throw e;
      return { state: "unknown" };
    }
  }
  if (m.type === "RESTORE_DRIVE") {
    if (await local()) throw Error("只可在空白安裝從 Drive 還原");
    const generation = lockGeneration;
    const { envelopes } = await readRemote(true);
    const o = await openDrive(envelopes, m.password);
    await writeVault(o.v, o.dek, o.sealed.keys, "all", {
      driveEnabled: true,
      driveConflict: false,
      syncError: "",
    });
    await startSession(o, generation);
    await requestSync(0);
    return o.v;
  }
  if (m.type === "DISCONNECT") {
    await chrome.storage.local.set({
      driveEnabled: false,
      driveConflict: false,
      syncError: "",
    });
    await clearTokens();
    return;
  }
  if (m.type === "SET_CLIENT_ID") {
    await setClientId(m.clientId);
    return;
  }
  if (m.type === "CLEAR_CLIENT_ID") {
    await chrome.storage.local.set({
      driveEnabled: false,
      driveConflict: false,
      syncError: "",
    });
    await clearClientId();
    return;
  }
  if (m.type === "EXPORT") {
    // Backups always hold everything in one envelope.
    return combined(await keyOf(await session()));
  }
  if (m.type === "SYNC") {
    const v = await sync(true, true);
    await chrome.storage.local.set({ driveEnabled: true });
    return v;
  }
  const s = await session();
  const key = await keyOf(s);
  const e = await local();
  if (!e) throw Error("尚無保險庫");
  // Pages other than the notebook never show pictures or audio: for their
  // everyday requests the notes keep references instead of the data.
  let v = await readVault(key, !(m.lite && LITE_OK.has(m.type)));
  if (m.type === "LIST") return v;
  if (m.type === "VERIFY_PASSWORD") {
    if (e.version !== 3) throw Error("請先建立或還原保險庫");
    const opened = await rateLimited(() => openWithPassword(e, m.password));
    if ((await exportKey(opened.dek)) !== s.key) throw Error(OTHER_VAULT);
    if ((await session()).nonce !== s.nonce) throw Error("已上鎖，請重新解鎖");
    const proof = {
      verificationToken: crypto.randomUUID(),
      expires: Date.now() + 5 * 60 * 1000,
      nonce: s.nonce,
      id: e.id,
      keysAuth: e.keys.auth,
    };
    await chrome.storage.session.set({ passwordProof: proof });
    return {
      verificationToken: proof.verificationToken,
      expires: proof.expires,
    };
  }
  if (m.type === "CHANGE_PASSWORD") {
    if (typeof m.newPassword !== "string" || m.newPassword.length < 4)
      throw Error("主密碼至少 4 個字元");
    if (m.newPassword !== m.confirmPassword) throw Error("兩次密碼不一致");
    const { passwordProof: p } = await chrome.storage.session.get<{
      passwordProof?: {
        verificationToken: string;
        expires: number;
        nonce: string;
        id: string;
        keysAuth: string;
      };
    }>("passwordProof");
    if (
      e.version !== 3 ||
      !p ||
      p.verificationToken !== m.verificationToken ||
      p.expires <= Date.now() ||
      p.nonce !== s.nonce ||
      p.id !== e.id ||
      p.keysAuth !== e.keys.auth
    )
      throw Error("原密碼驗證已失效，請重新驗證");
    await chrome.storage.session.remove("passwordProof");
    const generation = lockGeneration;
    const keys = await setPassword(key, e.id, m.newPassword, e.keys);
    if (generation !== lockGeneration || (await session()).nonce !== s.nonce)
      throw Error("已上鎖，請重新解鎖");
    await save(v, s, keys);
    await touch(s);
    await requestSync();
    return;
  }
  if (m.type === "RECOVERY_CREATE") {
    // Re-confirm the password: a recovery key is as powerful as the password.
    if (e.version !== 3) throw Error("請先建立或還原保險庫");
    const opened = await rateLimited(() => openWithPassword(e, m.password));
    if ((await exportKey(opened.dek)) !== s.key) throw Error(OTHER_VAULT);
    const code = newRecoveryCode();
    const keys = await setRecovery(key, e.id, code.bytes, e.keys);
    await save(v, s, keys);
    await touch(s);
    await requestSync();
    return { recoveryKey: code.code };
  }
  if (m.type === "DRIVE_USE_REMOTE") {
    // Conflict choice 1: replace this computer's vault with the one in Drive.
    // The page downloads a backup of this vault first.
    const generation = lockGeneration;
    const { envelopes } = await readRemote(true);
    if (envelopes.length && envelopes.every((x) => x.id === e.id))
      return sync(true, true); // Already the same vault (resolved elsewhere).
    const o = await openDrive(envelopes, m.password);
    if (generation !== lockGeneration || (await session()).nonce !== s.nonce)
      throw Error("已上鎖，請重新解鎖");
    await writeVault(o.v, o.dek, o.sealed.keys, "all", {
      driveEnabled: true,
      driveConflict: false,
      syncError: "",
      lastSync: Date.now(),
    });
    await startSession(o, generation);
    return o.v;
  }
  if (m.type === "DRIVE_REPLACE") {
    // Conflict choice 2: keep this computer's vault and delete the Drive one.
    // Re-confirm this vault's password: Drive's copy cannot be recovered.
    if (e.version !== 3) throw Error("請先建立或還原保險庫");
    if (m.confirm !== true) throw Error("請先確認 Drive 上的舊資料將被刪除");
    const opened = await rateLimited(() => openWithPassword(e, m.password));
    if ((await exportKey(opened.dek)) !== s.key) throw Error(OTHER_VAULT);
    const { t, ids } = await listSnapshots(true);
    await session();
    // Upload first: if a delete fails, Drive still has this vault and the
    // choice can be repeated.
    // Everything, never one part or references.
    await upload(t, await seal(assertFull(await readVault(key)), key, e.keys));
    await removeSnapshots(t, ids);
    await chrome.storage.local.set({
      driveEnabled: true,
      driveConflict: false,
      syncError: "",
      lastSync: Date.now(),
    });
    return v;
  }
  if (m.type === "TOUCH") {
    await touch(s);
    return;
  }
  if (m.type === "UPSERT") {
    upsertEntry(v, m.entry || {});
    await save(v, s, undefined, "entries");
    await touch(s);
  } else if (m.type === "PREVIEW_IMAGES") {
    // Card pictures for the preview page, a screenful at a time.
    const ids = new Set((Array.isArray(m.ids) ? m.ids : []).slice(0, 80));
    const want = v.entries.filter((e) => ids.has(e.id) && !e.deleted);
    const cache = await previewData(key, v.id, want.map(previewRef).filter(Boolean));
    const out: Record<string, string> = {};
    for (const e of want) {
      const img = e.preview?.image;
      const h = previewRef(e);
      if (h && cache.has(h)) out[e.id] = cache.get(h)!;
      else if (img && !h) out[e.id] = img;
    }
    await touch(s);
    return out;
  } else if (m.type === "PREVIEW_SET") {
    // One or more previews: [{ id, preview }] (preview null removes it).
    const items: { id: string; preview: unknown }[] = Array.isArray(m.items)
      ? m.items.slice(0, 50)
      : [{ id: m.id, preview: m.preview }];
    let changed = false;
    for (const x of items)
      changed = setEntryPreview(v, String(x.id), x.preview ?? null) || changed;
    if (changed) await save(v, s, undefined, "entries");
    await touch(s);
  } else if (m.type === "DELETE") {
    if (deleteEntry(v, m.id)) await save(v, s, undefined, "entries");
    await touch(s);
  } else if (m.type === "MEMO_UPSERT") {
    const memo = upsertMemo(v, m.memo || {});
    await save(v, s, undefined, "memos");
    await touch(s);
    await requestSync();
    return memo;
  } else if (m.type === "MEMO_DELETE") {
    if (deleteMemo(v, m.id)) await save(v, s, undefined, "memos");
    await touch(s);
  } else if (m.type === "MEMO_META") {
    // Title / folder only, from the popup's quick menu (body untouched).
    const x = v.memos.find((y) => y.id === m.id && !y.deleted);
    if (!x) throw Error("記事不存在");
    if (m.title !== undefined)
      x.title = String(m.title || "")
        .trim()
        .slice(0, 300);
    if (m.folder !== undefined) {
      const folder = cleanFolderName(m.folder);
      if (folder !== (x.folder || "")) delete x.order;
      x.folder = folder;
    }
    x.updated = Math.max(Date.now(), x.updated + 1);
    x.revision = crypto.randomUUID();
    await save(v, s, undefined, "memos");
    await touch(s);
  } else if (m.type === "REORDER") {
    // Drag and drop: the full new order of one folder, which may now also
    // contain an item dragged in from another folder.
    const kind = folderKind(m.kind);
    const folder = cleanFolderName(m.folder);
    const ids: string[] = Array.isArray(m.ids) ? m.ids.slice(0, 20000) : [];
    const list: {
      id: string;
      folder?: string;
      order?: number;
      updated: number;
      revision: string;
      deleted: boolean;
    }[] = kind === "entry" ? v.entries : v.memos;
    const byId = new Map(list.filter((x) => !x.deleted).map((x) => [x.id, x]));
    ids.forEach((id, i) => {
      const x = byId.get(String(id));
      if (!x || (x.order === i && (x.folder || "") === folder)) return;
      x.order = i;
      x.folder = folder;
      x.updated = Math.max(Date.now(), x.updated + 1);
      x.revision = crypto.randomUUID();
    });
    if (folder) ensureFolder(v, kind, folder);
    await save(v, s);
    await touch(s);
  } else if (m.type === "FOLDER_ORDER") {
    const kind = folderKind(m.kind);
    const names: string[] = (Array.isArray(m.names) ? m.names : [])
      .slice(0, 5000)
      .map(cleanFolderName)
      .filter(Boolean);
    names.forEach((name, i) => upsertFolder(v, kind, name, i));
    await save(v, s);
    await touch(s);
  } else if (m.type === "FOLDER_CREATE") {
    const kind = folderKind(m.kind);
    const name = cleanFolderName(m.name);
    if (!name) throw Error("請輸入資料夾名稱");
    if (liveFolders(v, kind).includes(name)) throw Error("已有同名資料夾");
    ensureFolder(v, kind, name);
    await save(v, s);
    await touch(s);
  } else if (m.type === "FOLDER_RENAME") {
    const kind = folderKind(m.kind);
    const from = cleanFolderName(m.from);
    const to = cleanFolderName(m.to);
    if (!to) throw Error("請輸入資料夾名稱");
    if (kind === "entry" && (from === PRIVATE_FOLDER || to === PRIVATE_FOLDER))
      throw Error("無痕專用資料夾不能改名、移動或刪除");
    // Renaming, or moving to another parent ("to" is the new full path).
    renameTree(v, kind, from, to);
    // Optional new order of the siblings at the destination.
    if (Array.isArray(m.order))
      m.order
        .slice(0, 5000)
        .map(cleanFolderName)
        .filter(Boolean)
        .forEach((name: string, i: number) => upsertFolder(v, kind, name, i));
    await save(v, s);
    await touch(s);
  } else if (m.type === "FOLDER_DELETE") {
    // The folder goes away; its bookmarks or notes and its subfolders move
    // up one level (to "Unfiled" for a top-level folder).
    const kind = folderKind(m.kind);
    const name = cleanFolderName(m.name);
    if (kind === "entry" && name === PRIVATE_FOLDER)
      throw Error("無痕專用資料夾不能改名、移動或刪除");
    const up = parentOf(name);
    const live = liveFolders(v, kind);
    for (const p of live.filter((p) => within(p, name) && p !== name)) {
      const next = joinPath(up, p.slice(name.length + 1));
      const old = (v.folders || []).find(
        (f) => f.id === folderId(kind, p) && !f.deleted,
      );
      if (!live.includes(next)) upsertFolder(v, kind, next, old?.order);
      removeFolder(v, kind, p);
      moveItems(v, kind, p, next);
    }
    removeFolder(v, kind, name);
    moveItems(v, kind, name, up);
    await save(v, s);
    await touch(s);
  } else if (m.type === "OPEN") {
    const x = v.entries.find((x) => x.id === m.id && !x.deleted);
    if (!x) throw Error("書籤不存在");
    const url = safeUrl(x.url);
    // A bookmark saved in an incognito window opens in one from anywhere.
    if (
      m.incognito ||
      ((x.incognito || isPrivate(x.folder)) && !sourceWindow.incognito)
    )
      await chrome.windows.create({ url, incognito: true });
    else if (Number.isInteger(m.targetTabId)) {
      const tab = await chrome.tabs.get(m.targetTabId);
      if (tab.windowId !== sourceWindow.id)
        throw Error("目標分頁不在目前視窗，請重新開啟浮框再試");
      await chrome.tabs.update(m.targetTabId, { url });
    } else {
      if (sourceWindow.id === undefined)
        throw Error("目前視窗已關閉，請重新開啟浮框");
      await chrome.tabs.create({ url, windowId: sourceWindow.id });
    }
    await touch(s);
    return;
  } else throw Error("未知操作");
  await requestSync();
  return v;
}
function withoutPreviewPictures(v: Vault): Vault {
  if (!v.entries.some((e) => e.preview?.image && !isPreviewRef(e.preview.image)))
    return v;
  return {
    ...v,
    entries: v.entries.map((e) =>
      e.preview?.image && !isPreviewRef(e.preview.image)
        ? { ...e, preview: { ...e.preview, image: PREVIEW_MARK } }
        : e,
    ),
  };
}
function lite(v: Vault): Vault {
  return {
    ...v,
    memos: v.memos.map(
      ({ images: _i, recordings: _r, drawing: _d, ...rest }) => rest,
    ),
  };
}
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const task = queue.then(fn, fn);
  queue = task.then(
    () => {},
    () => {},
  );
  return task;
}
chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (
    sender.id !== chrome.runtime.id ||
    !sender.url?.startsWith(chrome.runtime.getURL("index.html"))
  )
    return;
  (m.type === "LOCK"
    ? lock()
    : serialized(async () => {
        const data = await handle(m, sender);
        if (data && "entries" in data) {
          await session();
          // Card pictures go to pages only through PREVIEW_IMAGES.
          const out = withoutPreviewPictures(data as Vault);
          // The popup lists notes but never shows their pictures, audio or
          // drawings: leave those out so large vaults stay quick.
          if (m.lite) return lite(out);
          return out;
        }
        return data;
      })
  ).then(
    (data) => respond({ ok: true, data }),
    (e) => respond({ ok: false, error: e.message }),
  );
  return true;
});
{
  chrome.idle.setDetectionInterval(900);
  chrome.idle.onStateChanged.addListener((state) => {
    if (state !== "active") void lock();
  });
  chrome.windows.onCreated.addListener(() => {
    void serialized(async () => {
      try {
        const s = await session();
        s.windowIds = (await chrome.windows.getAll())
          .filter((w) => w.id !== undefined)
          .map((w) => w.id!);
        await chrome.storage.session.set({ session: s });
      } catch {}
    });
  });
  chrome.windows.onRemoved.addListener(() => {
    void (async () => {
      if (
        !(await chrome.windows.getAll({ windowTypes: ["normal", "popup"] }))
          .length
      )
        await lock();
    })();
  });
  chrome.runtime.onStartup.addListener(() => {
    void lock();
    void menus();
    void applyActionMode();
  });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === "veil-bookmark-expire") {
      void serialized(async () => {
        const { bookmarkClips = [] } = await chrome.storage.session.get<{
          bookmarkClips?: PendingBookmark[];
        }>("bookmarkClips");
        const fresh = bookmarkClips.filter((x) => Date.now() - x.at < CLIP_TTL);
        if (fresh.length) {
          await chrome.storage.session.set({ bookmarkClips: fresh });
          await chrome.alarms.create("veil-bookmark-expire", {
            when: fresh[0].at + CLIP_TTL,
          });
        } else await chrome.storage.session.remove("bookmarkClips");
      });
      return;
    }
    if (a.name.startsWith("veil-summary-expire:")) {
      void serialized(async () => {
        const { summaryJobs = {} } = await chrome.storage.session.get<{
          summaryJobs?: Record<string, SummarySource>;
        }>("summaryJobs");
        const id = a.name.slice("veil-summary-expire:".length);
        delete summaryJobs[id];
        await chrome.storage.session.set({ summaryJobs });
      });
      return;
    }
    if (a.name === "veilmark-lock") {
      void session().catch(() => {});
      return;
    }
    if (a.name.startsWith("veilmark-sync")) {
      void backgroundSync(); // queues only its merge step
      return;
    }
    void serialized(async () => {
      if (a.name === "veilmark-lock") {
        try {
          await session();
        } catch {}
      }
    });
  });
}
void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

// ---- Right-click "Add to Veil notes" -----------------------------------------
// Selected text or a picture becomes a note. While the vault is locked the
// note waits in chrome.storage.session (memory only, never written to disk,
// gone when Chrome closes) for up to 30 minutes and is saved encrypted as
// soon as the vault is unlocked.
const CLIP_TTL = 30 * 60_000;
type Pending = { at: number; clip: Clip };
async function menus() {
  await loadLang();
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: "veil-bookmark",
    title: t("快速加入 Veil 書籤"),
    contexts: ["page", "link"],
    documentUrlPatterns: ["http://*/*", "https://*/*"],
  });
  chrome.contextMenus.create({
    id: "veil-note-text",
    title: t("加入 Veil 記事本"),
    contexts: ["selection"],
  });
  chrome.contextMenus.create({
    id: "veil-note-image",
    title: t("圖片加入 Veil 記事本"),
    contexts: ["image"],
  });
  chrome.contextMenus.create({
    id: "veil-summary",
    title: t("用本機 AI 摘要並存入 Veil"),
    contexts: ["page", "selection"],
    documentUrlPatterns: ["http://*/*", "https://*/*"],
  });
}
chrome.runtime.onInstalled.addListener(() => {
  void menus();
  void applyActionMode();
});
chrome.storage.onChanged.addListener((c, area) => {
  if (area === "local" && c.uiLang) void menus();
  if (area === "local" && c.actionMode) void applyActionMode();
});
// Toolbar icon: popup (default) or side panel (see applyActionMode).
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.incognito && tab.id !== undefined) privatePopup(tab.id);
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (tab.incognito && change.status === "loading") privatePopup(tabId);
});
void applyActionMode();
function applyActionMode() {
  return applyMode().catch(() => {});
}
(globalThis as any).veilApplyActionMode = applyActionMode;
/** Shows the Veil page after a right-click while locked (popup or panel). */
async function showUi(tab?: chrome.tabs.Tab) {
  try {
    if (
      tab?.windowId !== undefined &&
      !tab.incognito &&
      (await getActionMode()) === "panel"
    )
      await chrome.sidePanel.open({ windowId: tab.windowId });
    else await chrome.action.openPopup();
  } catch {}
}
function badge(text: string, title: string) {
  void chrome.action.setBadgeBackgroundColor({ color: "#335a49" });
  void chrome.action.setBadgeText({ text });
  void chrome.action.setTitle({ title });
  if (text === "✓")
    setTimeout(() => {
      void chrome.action.setBadgeText({ text: "" });
      void chrome.action.setTitle({
        title: chrome.i18n.getMessage("actionTitle"),
      });
    }, 2500);
}
/** Saves notes clipped while locked (called once the vault is open). */
async function applyClips(v: Vault) {
  const { clips = [] } = await chrome.storage.session.get<{
    clips?: Pending[];
  }>("clips");
  await chrome.storage.session.remove("clips");
  const fresh = clips.filter((c) => Date.now() - c.at < CLIP_TTL);
  void chrome.action.setBadgeText({ text: "" });
  if (!fresh.length) return;
  for (const c of fresh) upsertMemo(v, c.clip);
  await save(v, await session(), undefined, "memos");
  badge("✓", t("已加入記事本"));
}
chrome.contextMenus.onClicked.addListener(
  (info, tab) => void onClip(info, tab),
);
// Also reachable from the extension's own tests (the menu cannot be clicked
// by automation); other pages cannot reach the service worker's globals.
(globalThis as any).veilOnClip = (
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab,
) => onClip(info, tab);
async function onClip(
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab,
) {
  if (info.menuItemId === "veil-bookmark") {
    try {
      await loadLang();
      const url = safeUrl(info.linkUrl || info.pageUrl || tab?.url || "");
      const title = await lookupBookmarkTitle(url, tab);
      // The page itself (not a link on it): its card preview, if enabled.
      const preview =
        !info.linkUrl && tab?.url && bookmarkKey(tab.url) === bookmarkKey(url)
          ? await capturePreview(tab).catch(() => undefined)
          : undefined;
      const entry: QuickBookmark = {
        url,
        title,
        incognito: !!tab?.incognito,
        folder: tab?.incognito ? PRIVATE_FOLDER : "",
        ...(preview && { preview }),
      };
      const saved = await serialized(async () => {
        let s: Session;
        try {
          s = await session();
        } catch {
          const { bookmarkClips = [] } = await chrome.storage.session.get<{
            bookmarkClips?: PendingBookmark[];
          }>("bookmarkClips");
          const keep = bookmarkClips.filter(
            (x) => Date.now() - x.at < CLIP_TTL,
          );
          if (
            !keep.some(
              (x) =>
                bookmarkKey(x.entry.url) === bookmarkKey(url) &&
                x.entry.incognito === entry.incognito,
            )
          )
            keep.push({ at: Date.now(), entry });
          await chrome.storage.session.set({ bookmarkClips: keep.slice(-20) });
          await chrome.alarms.create("veil-bookmark-expire", {
            when: keep.slice(-20)[0].at + CLIP_TTL,
          });
          badge(String(Math.min(20, keep.length)), t("解鎖後會把網址加入書籤"));
          return false;
        }
        const v = await readVault(await keyOf(s), true);
        const added = addQuickBookmark(v, entry);
        if (added) await save(v, s, undefined, "entries");
        await touch(s);
        badge("✓", t(added ? "已加入書籤" : "已收藏過此網址"));
        return true;
      });
      if (saved) void requestSync();
      else await showUi(tab);
    } catch {
      badge("!", t("無法加入書籤，請確認網址後重試"));
    }
    return;
  }
  if (info.menuItemId === "veil-summary") {
    try {
      if (tab?.id === undefined) throw Error();
      await captureSummary(tab.id);
    } catch {
      badge("!", t("無法擷取此頁面，請在一般網頁重試"));
    }
    return;
  }
  if (
    info.menuItemId !== "veil-note-text" &&
    info.menuItemId !== "veil-note-image"
  )
    return;
  await (async () => {
    await loadLang();
    const image = info.menuItemId === "veil-note-image";
    const picture =
      image && info.srcUrl ? await fetchPicture(info.srcUrl) : null;
    const clip = clipNote({
      text: image ? "" : info.selectionText || "",
      pageTitle: tab?.title || "",
      pageUrl: info.pageUrl || tab?.url || "",
      picture,
      pictureUrl: image ? info.srcUrl : "",
    });
    try {
      await serialized(async () => {
        const s = await session();
        const v = await readVault(await keyOf(s), true);
        upsertMemo(v, clip);
        await save(v, s, undefined, "memos");
        await touch(s);
      });
      void requestSync();
      badge("✓", t("已加入記事本"));
    } catch {
      // Locked: keep it in memory until the vault is unlocked.
      const { clips = [] } = await chrome.storage.session.get<{
        clips?: Pending[];
      }>("clips");
      const keep = [
        ...clips.filter((c) => Date.now() - c.at < CLIP_TTL),
        { at: Date.now(), clip },
      ].slice(-20);
      await chrome.storage.session.set({ clips: keep });
      badge(String(keep.length), t("解鎖後會把選取的內容加入記事本"));
      await showUi(tab);
    }
  })();
}
type QuickBookmark = {
  url: string;
  title: string;
  incognito: boolean;
  folder: string;
  preview?: EntryPreview;
};
type PendingBookmark = { at: number; entry: QuickBookmark };
function addQuickBookmark(v: Vault, entry: QuickBookmark) {
  const key = bookmarkKey(entry.url);
  const existing = v.entries.some(
    (x) =>
      !x.deleted &&
      bookmarkKey(x.url) === key &&
      !!x.incognito === entry.incognito &&
      isPrivate(x.folder) === entry.incognito,
  );
  if (existing) return false;
  upsertEntry(v, entry);
  return true;
}
async function applyBookmarkClips(v: Vault) {
  const { bookmarkClips = [] } = await chrome.storage.session.get<{
    bookmarkClips?: PendingBookmark[];
  }>("bookmarkClips");
  const fresh = bookmarkClips.filter((x) => Date.now() - x.at < CLIP_TTL);
  let added = false;
  for (const { entry } of fresh) added = addQuickBookmark(v, entry) || added;
  if (added) await save(v, await session(), undefined, "entries");
  await chrome.storage.session.remove("bookmarkClips");
  await chrome.alarms.clear("veil-bookmark-expire");
  if (fresh.length) badge("✓", t(added ? "已加入書籤" : "已收藏過此網址"));
}
void chrome.alarms.get("veilmark-sync").then((alarm) => {
  if (!alarm)
    return chrome.alarms.create("veilmark-sync", { periodInMinutes: 5 });
});
