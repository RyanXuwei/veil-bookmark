import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanPreview,
  decrypt,
  emptyVault,
  encrypt,
  derive,
  b64,
  random,
  PREVIEW_MARK,
} from "../src/crypto";
import { deleteEntry, setEntryPreview, upsertEntry } from "../src/entry-ops";
import { matchesPreview } from "../src/preview-search";

const IMG = "data:image/webp;base64," + "A".repeat(200);

test("cleanPreview keeps valid fields and drops bad ones", () => {
  const p = cleanPreview({
    title: "  Hello \n world ",
    description: "d".repeat(900),
    site: "Site",
    image: IMG,
    icon: "data:image/png;base64,AAAA",
    source: "page",
    at: 5,
    extra: "x",
  })!;
  assert.equal(p.title, "Hello world");
  assert.equal(p.description!.length, 600);
  assert.equal(p.image, IMG);
  assert.equal(p.source, "page");
  assert.equal((p as any).extra, undefined);
  // Not data: pictures, scripts, oversize pictures are refused.
  assert.equal(cleanPreview({ title: "a", image: "https://x/y.png", at: 1 })!.image, undefined);
  assert.equal(cleanPreview({ title: "a", image: "data:image/svg+xml;base64,AAAA", at: 1 })!.image, undefined);
  assert.equal(
    cleanPreview({ title: "a", image: "data:image/webp;base64," + "A".repeat(130_000), at: 1 })!.image,
    undefined,
  );
  assert.equal(cleanPreview({ at: 1 }), undefined);
  assert.equal(cleanPreview("nope"), undefined);
  // References only where allowed.
  const ref = PREVIEW_MARK + "a".repeat(64);
  assert.equal(cleanPreview({ title: "a", image: ref, at: 1 })!.image, undefined);
  assert.equal(cleanPreview({ title: "a", image: ref, at: 1 }, () => true)!.image, ref);
});

test("bookmark edits keep the preview while the address stays", () => {
  const v = emptyVault("v");
  const e = upsertEntry(v, {
    title: "A",
    url: "https://a.example/page#top",
    preview: { title: "A page", image: IMG, at: 10 },
  });
  assert.equal(e.preview!.image, IMG);
  // Editor sends the old preview back (same `at`), or nothing: kept.
  let x = upsertEntry(v, { ...e, tags: "x", title: "A2", preview: { ...e.preview, image: PREVIEW_MARK } });
  assert.equal(x.preview!.image, IMG);
  x = upsertEntry(v, { id: e.id, title: "A3", url: "https://a.example/page/" });
  assert.equal(x.preview!.image, IMG);
  // A new capture replaces it.
  x = upsertEntry(v, { id: e.id, url: x.url, preview: { title: "New", at: 20 } });
  assert.equal(x.preview!.title, "New");
  assert.equal(x.preview!.image, undefined);
  // Another address drops it.
  x = upsertEntry(v, { id: e.id, url: "https://b.example/", preview: x.preview });
  assert.equal(x.preview, undefined);
});

test("setEntryPreview and deleteEntry", () => {
  const v = emptyVault("v");
  const e = upsertEntry(v, { title: "A", url: "https://a.example/" });
  const before = e.updated;
  assert.equal(setEntryPreview(v, e.id, { description: "hi", image: IMG, at: 1 }), true);
  assert.equal(v.entries[0].preview!.description, "hi");
  assert.ok(v.entries[0].updated > before);
  assert.equal(setEntryPreview(v, e.id, { at: 1 }), false);
  assert.equal(setEntryPreview(v, e.id, null), true);
  assert.equal(v.entries[0].preview, undefined);
  assert.equal(setEntryPreview(v, e.id, null), false);
  setEntryPreview(v, e.id, { title: "t", at: 1 });
  deleteEntry(v, e.id);
  assert.equal(v.entries[0].preview, undefined);
});

test("previews survive encryption and bad ones are dropped on open", async () => {
  const salt = b64(random(16));
  const key = await derive("pw", salt);
  const v = emptyVault("v");
  const a = upsertEntry(v, { title: "A", url: "https://a.example/", preview: { site: "S", image: IMG, at: 3 } });
  const b = upsertEntry(v, { title: "B", url: "https://b.example/" });
  (b as any).preview = { image: "javascript:alert(1)", at: 1 };
  const out = await decrypt(await encrypt(v, key, salt), key);
  assert.deepEqual(out.entries.find((x) => x.id === a.id)!.preview, { site: "S", image: IMG, at: 3 });
  assert.equal(out.entries.find((x) => x.id === b.id)!.preview, undefined);
});

test("card search covers the preview text", () => {
  const v = emptyVault("v");
  const e = upsertEntry(v, {
    title: "Recipe",
    url: "https://food.example/",
    tags: "dinner",
    preview: { description: "Slow-cooked beef stew", site: "Food Site", at: 1 },
  });
  assert.ok(matchesPreview(e, "beef"));
  assert.ok(matchesPreview(e, "food site"));
  assert.ok(matchesPreview(e, "#dinner stew"));
  assert.ok(!matchesPreview(e, "chicken"));
});
