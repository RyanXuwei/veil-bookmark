// Phone card view: the ▦ button shows bookmarks as cards with the previews
// the extension saved (the phone downloads nothing), search covers the
// preview text, and editing a bookmark on the phone keeps its preview.
// Run: npm run build:web && npx tsx scripts/web-cards-e2e.mts [shots]
import { chromium, devices } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import assert from "node:assert/strict";
import {
  decrypt,
  emptyVault,
  newDataKey,
  newRecoveryCode,
  seal,
  setPassword,
  setRecovery,
  type Vault,
} from "../src/crypto";

const root = resolve(import.meta.dirname, "..");
const PASSWORD = "share-test-1234";
const shot = process.argv[2];
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
};
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url!, "http://x").pathname);
  if (req.method !== "GET") return res.writeHead(405).end(); // like static hosting
  // A blank page (no CSP) to send the POST from, as Android's share sheet does.
  if (path === "/__share")
    return res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><meta charset="utf-8"><body>');
  let file = resolve(root, "web-dist", "." + path);
  if (path.endsWith("/")) file = resolve(file, "index.html");
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      "content-type": types[extname(file)] || "application/octet-stream",
    });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const APP = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

// ---- Drive with an existing vault ------------------------------------------
const dek = await newDataKey();
const id = crypto.randomUUID();
let keys = await setPassword(dek, id, PASSWORD);
keys = await setRecovery(dek, id, newRecoveryCode().bytes, keys);
const seedV = emptyVault(id);
const now = Date.now();
// Card pictures: two coloured JPEGs made with the browser.
const browser = await chromium.launch();
const painter = await browser.newPage({ viewport: { width: 400, height: 225 } });
const pictures: string[] = [];
for (const bg of ["linear-gradient(135deg,#f6a35b,#c2453b)", "linear-gradient(135deg,#7fc4a8,#2d6b5a)"]) {
  await painter.setContent(`<body style="margin:0;height:100vh;background:${bg}">`);
  pictures.push("data:image/jpeg;base64," + (await painter.screenshot({ type: "jpeg", quality: 60 })).toString("base64"));
}
await painter.close();
for (const [title, url, folder, preview] of [
  ["燉牛肉", "https://food.example/stew", "", { title: "Beef stew", description: "Slow-cooked beef stew with carrots", site: "Test Kitchen", image: pictures[0], at: 5 }],
  ["味噌湯", "https://food.example/soup", "Lunch", { title: "Miso soup", description: "Ten-minute miso soup", site: "Test Kitchen", image: pictures[1], at: 6 }],
  ["沒有預覽", "https://plain.example/", "", undefined],
] as const)
  seedV.entries.push({
    id: crypto.randomUUID(),
    title,
    url,
    folder,
    tags: [],
    notes: "",
    ...(preview && { preview: { ...preview } }),
    updated: now,
    revision: crypto.randomUUID(),
    deleted: false,
  });
const remote = new Map<string, unknown>([["v-0", await seal(seedV, dek, keys)]]);
let next = 1;
const current = async (): Promise<Vault> => {
  assert.equal(remote.size, 1);
  return decrypt([...remote.values()][0] as any, dek);
};
// 1x1 green PNG
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const context = await browser.newContext({
  ...devices["Pixel 7"],
  locale: "zh-TW",
} as any);
await context.addInitScript(() => {
  if (localStorage.getItem("veilTestSeeded")) return;
  localStorage.setItem("veilTestSeeded", "1");
  localStorage.setItem(
    "veilAccount:share-user",
    JSON.stringify({
      id: "share-user",
      email: "share@example.com",
      name: "Share",
      token: "synthetic-token",
      expires: Date.now() + 3600_000,
    }),
  );
  sessionStorage.setItem("veilActiveAccount", "share-user");
});
await context.route("**/config.json", (r) =>
  r.fulfill({ json: { clientId: "test-client.apps.googleusercontent.com" } }),
);
await context.route("https://accounts.google.com/**", (r) =>
  r.fulfill({ body: "google sign-in", contentType: "text/plain" }),
);
await context.route("https://www.googleapis.com/**", async (route) => {
  const req = route.request();
  const u = req.url();
  if (u.includes("/about?"))
    return route.fulfill({
      json: { user: { permissionId: "share-user", emailAddress: "share@example.com", displayName: "Share" } },
    });
  if (req.method() === "POST") {
    const json = (req.postData() || "")
      .split("Content-Type: application/json\r\n\r\n")[1]
      .split("\r\n--")[0];
    const fid = "v-" + next++;
    remote.set(fid, JSON.parse(json));
    return route.fulfill({ json: { id: fid } });
  }
  const fid = decodeURIComponent(u.split("/files/")[1]?.split("?")[0] || "");
  if (req.method() === "DELETE")
    return route.fulfill({ status: remote.delete(fid) ? 204 : 404, body: "" });
  if (u.includes("alt=media"))
    return route.fulfill({ body: JSON.stringify(remote.get(fid)), contentType: "application/json" });
  return route.fulfill({ json: { files: [...remote.keys()].map((id) => ({ id })) } });
});

const page = await context.newPage();
const unlock = async () => {
  await page.getByLabel("主密碼", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "解鎖保險庫 →" }).click();
  await page.getByText("一般書籤").waitFor();
};
async function waitDrive<T>(pick: (v: Vault) => T | undefined): Promise<T> {
  for (let i = 0; ; i++) {
    const v = await current().catch(() => null);
    const x = v && pick(v);
    if (x) return x;
    if (i > 100) throw Error("not saved to Drive");
    await page.waitForTimeout(100);
  }
}
const chips = page.locator(".chips").first();
const trail = page.locator(".folderTrail");
try {
  await page.goto(APP);
  await page.getByLabel("主密碼", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "解鎖保險庫 →" }).click();
  await page.getByText("燉牛肉").waitFor();
  assert.equal(await page.locator(".pvCard").count(), 0, "list view first");
  await page.getByRole("button", { name: "卡片預覽" }).click();
  await page.locator(".pvCard").first().waitFor();
  assert.equal(await page.locator(".pvCard").count(), 3);
  const stew = page.locator(".pvCard", { hasText: "燉牛肉" });
  assert.match((await stew.locator(".pvThumb > img").getAttribute("src"))!, /^data:image\/jpeg/);
  await stew.getByText("Slow-cooked beef stew with carrots").waitFor();
  await page.locator(".pvCard", { hasText: "沒有預覽" }).locator(".pvPlaceholder").waitFor();
  // Only data: pictures, and no request leaves for the bookmarked sites.
  const outside: string[] = [];
  page.on("request", (r) => {
    if (!r.url().startsWith(APP) && !r.url().startsWith("data:") && !r.url().includes("googleapis"))
      outside.push(r.url());
  });
  if (shot) await page.screenshot({ path: resolve(shot, "phone-cards.png") });
  // Search finds words of the description.
  await page.getByRole("searchbox", { name: "搜尋書籤" }).fill("carrots");
  await page.waitForFunction(() => document.querySelectorAll(".pvCard").length === 1);
  await page.getByRole("searchbox", { name: "搜尋書籤" }).fill("");
  // The choice is remembered.
  await page.reload();
  await page.getByLabel("主密碼", { exact: true }).fill(PASSWORD).catch(() => {});
  if (await page.getByRole("button", { name: "解鎖保險庫 →" }).count())
    await page.getByRole("button", { name: "解鎖保險庫 →" }).click();
  await page.locator(".pvCard").first().waitFor();
  // Editing on the phone keeps the preview.
  await page.locator(".pvCard", { hasText: "燉牛肉" }).getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("button", { name: "編輯", exact: true }).click();
  await page.getByLabel("名稱").fill("燉牛肉（改）");
  await page.getByRole("button", { name: "加密儲存 →" }).click();
  await page.getByText("燉牛肉（改）").waitFor();
  const e = await waitDrive((v) => v.entries.find((x) => x.title === "燉牛肉（改）"));
  assert.equal(e.preview?.image, pictures[0]);
  assert.equal(e.preview?.description, "Slow-cooked beef stew with carrots");
  assert.deepEqual(outside, []);
  console.log("PASS phone cards: saved previews shown, search, remembered, edits keep previews, no outside requests");
} finally {
  await browser.close();
  server.close();
}
