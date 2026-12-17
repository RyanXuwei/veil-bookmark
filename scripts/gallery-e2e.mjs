// Bookmark card view (index.html?gallery) and card previews.
// - "從開著的網頁擷取": saving the current page keeps its title, description
//   and a screenshot thumbnail, encrypted in their own records ("vp:").
// - The card page lists, searches and loads pictures as they scroll in.
// - "補抓預覽…" downloads previews of older bookmarks; menu removes one.
// - Edits keep the preview; locking clears the page; backups include them.
// A copy of dist gets host access to all sites, because a test cannot click
// Chrome's activeTab grant or permission prompt.
// Run: npm run build && node scripts/gallery-e2e.mjs [screenshot folder]
import { chromium } from "playwright";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";

const root = resolve(import.meta.dirname, "..");
const shots = process.argv[2];
const dist = mkdtempSync(join(tmpdir(), "veil-gallery-dist-"));
cpSync(resolve(root, "dist"), dist, { recursive: true });
const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
manifest.host_permissions = [...manifest.host_permissions, "<all_urls>"];
writeFileSync(join(dist, "manifest.json"), JSON.stringify(manifest));

// Test site: two pages with share metadata and a share picture.
const PNG_PAGE = (color) =>
  `<!doctype html><meta charset="utf-8"><body style="margin:0;background:${color}">`;
const page = (title, desc, image, body) => `<!doctype html><html><head>
<meta charset="utf-8"><title>${title} (tag)</title>
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:site_name" content="Test Kitchen">
${image ? `<meta property="og:image" content="${image}">` : ""}
</head><body style="font:32px sans-serif;background:#fde9c9;padding:40px">
<h1>${title}</h1><p>${body}</p></body></html>`;
let picture = null; // made below with the browser
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/stew")
    return res
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(page("Beef stew", "Slow-cooked beef stew with carrots", "", "A warm dinner."));
  if (path === "/soup")
    return res
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(page("Miso soup", "Ten-minute miso soup", "/share.png", "Quick lunch."));
  // No share tags: a big picture in the page is used instead.
  if (path === "/noimg")
    return res
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(`<!doctype html><title>Gallery</title><body><img src="/logo.png" width="40"><main><img src="/share.png" width="600" height="315"></main>`);
  // Nothing to show: title only.
  if (path === "/bare")
    return res
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(`<!doctype html><title>Bare page</title><body style="background:#c9def5;font:40px sans-serif"><h1>Bare page</h1>`);
  if (path === "/share.png" && picture)
    return res.writeHead(200, { "content-type": "image/png" }).end(picture);
  if (path === "/color") return res.writeHead(200, { "content-type": "text/html" }).end(PNG_PAGE("#3b7"));
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const SITE = `http://127.0.0.1:${server.address().port}`;

const context = await chromium.launchPersistentContext(
  mkdtempSync(join(tmpdir(), "veil-gallery-profile-")),
  {
    channel: "chromium",
    headless: true,
    locale: "zh-TW",
    viewport: { width: 1280, height: 860 },
    args: [
      "--lang=zh-TW",
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
    ],
  },
);
let popup;
const rpc = (p, type, data = {}) =>
  p.evaluate(
    async ([type, data]) => {
      const r = await chrome.runtime.sendMessage({ type, ...data });
      if (!r.ok) throw Error(r.error);
      return r.data;
    },
    [type, data],
  );
try {
  const color = await context.newPage();
  await color.setViewportSize({ width: 600, height: 315 });
  await color.goto(`${SITE}/color`);
  picture = await color.screenshot({ type: "png" });
  await color.close();

  const worker =
    context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker"));
  const base = `chrome-extension://${new URL(worker.url()).host}/index.html`;
  popup = await context.newPage();
  await popup.setViewportSize({ width: 380, height: 640 });
  await popup.goto(`${base}?popup`);
  await rpc(popup, "CREATE", { password: "1234" });
  await popup.evaluate(() => chrome.storage.local.set({ previewCapture: "page" }));

  // ---- Save the open page: its preview comes along ----------------------
  const tab = await popup.evaluate(async (url) => {
    const w = await chrome.windows.create({ url, focused: false });
    const t = w.tabs[0];
    for (let i = 0; i < 100; i++) {
      const x = await chrome.tabs.get(t.id);
      if (x.status === "complete" && x.title) return x;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw Error("page did not load");
  }, `${SITE}/stew`);
  // The real popup asks for the active tab of the browser window.
  await popup.evaluate((tab) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = async (q) => (q.active && q.currentWindow ? [tab] : query(q));
  }, tab);
  await popup.reload();
  await popup.evaluate((tab) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = async (q) => (q.active && q.currentWindow ? [tab] : query(q));
  }, tab);
  await popup.getByRole("button", { name: "＋ 收藏目前網頁" }).click();
  await popup.getByRole("button", { name: "加密儲存 →" }).click();
  await popup.locator(".overlay").waitFor({ state: "detached" });
  let v = await rpc(popup, "LIST");
  const stew = v.entries.find((x) => x.url.endsWith("/stew"));
  assert.equal(stew.preview.title, "Beef stew");
  assert.equal(stew.preview.description, "Slow-cooked beef stew with carrots");
  assert.equal(stew.preview.site, "Test Kitchen");
  assert.equal(stew.preview.source, "page");
  assert.ok(stew.preview.image.startsWith("\u0000vp:"), "pages get a reference");
  let pics = await rpc(popup, "PREVIEW_IMAGES", { ids: [stew.id] });
  assert.match(pics[stew.id], /^data:image\/webp;base64,/);
  const size = pics[stew.id].length;
  console.log("thumbnail data URL:", size, "characters");
  assert.ok(size < 60_000);
  // Stored as its own record; the bookmark record stays small.
  let st = await popup.evaluate(() => chrome.storage.local.get(null));
  const records = Object.keys(st).filter((k) => k.startsWith("vp:"));
  assert.equal(records.length, 1);
  assert.deepEqual(st.vaultPreviews, [records[0].slice(3)]);
  assert.ok(JSON.stringify(st.vault).length < 4000);
  assert.ok(!JSON.stringify(st.vault).includes("Beef"), "encrypted");

  // An older bookmark without a preview, and one in the private folder.
  await rpc(popup, "UPSERT", { entry: { title: "Soup", url: `${SITE}/soup`, tags: "lunch" } });
  await rpc(popup, "UPSERT", { entry: { title: "Hidden", url: `${SITE}/hidden`, folder: "🕶 無痕專用" } });
  await rpc(popup, "UPSERT", { entry: { title: "NoImg", url: `${SITE}/noimg` } });
  await rpc(popup, "UPSERT", { entry: { title: "Bare", url: `${SITE}/bare` } });

  // ---- Card page ----------------------------------------------------------
  const g = await context.newPage();
  await g.goto(`${base}?gallery`);
  await g.locator(".pvCard").first().waitFor();
  assert.equal(await g.locator(".pvCard").count(), 4, "private folder hidden");
  const stewCard = g.locator(".pvCard", { hasText: "Beef stew" });
  await stewCard.locator(".pvThumb > img").waitFor();
  assert.match(await stewCard.locator(".pvThumb > img").getAttribute("src"), /^data:image\/webp/);
  await stewCard.getByText("Test Kitchen").waitFor();
  // Search covers the description; folder filter and sort exist.
  await g.getByLabel("搜尋書籤").fill("carrots");
  await g.getByText("搜尋結果 · 1").waitFor();
  assert.equal(await g.locator(".pvCard").count(), 1);
  await g.getByLabel("搜尋書籤").fill("#lunch");
  await g.locator(".pvCard", { hasText: "Soup" }).waitFor();
  assert.equal(await g.locator(".pvCard").count(), 1);
  await g.getByLabel("搜尋書籤").fill("");

  // ---- Fetch previews for the older bookmark ------------------------------
  await g.getByText("3 個書籤還沒有預覽圖。").waitFor();
  await g.getByRole("button", { name: "補抓預覽…" }).click();
  await g.getByText(/會連線到 3 個書籤網址/).waitFor();
  await g.getByRole("button", { name: "開始下載" }).click();
  // Honest result: a site without any picture is not a "success".
  await g
    .getByText("已完成：2 個有縮圖，1 個網站沒有提供分享圖（只更新標題與描述），0 個無法連線")
    .waitFor({ timeout: 20000 });
  await g.locator(".pvCard", { hasText: "NoImg" }).locator(".pvThumb > img").waitFor();
  await g.getByRole("button", { name: "關閉" }).click();
  await g.getByText(/其中 1 個網站沒有提供分享圖/).waitFor();
  // Open the page for a screenshot.
  const bare = g.locator(".pvCard", { hasText: "Bare" });
  await bare.getByRole("button", { name: /更多操作/ }).click();
  await g.getByRole("button", { name: "開啟網頁擷取畫面" }).click();
  await g.getByText("已擷取「Bare」的畫面縮圖。").waitFor({ timeout: 20000 });
  await bare.locator(".pvThumb > img").waitFor();
  v = await rpc(popup, "LIST");
  const bareEntry = v.entries.find((x) => x.title === "Bare");
  assert.equal(bareEntry.preview.title, "Bare page");
  assert.equal(bareEntry.preview.source, "page");
  // Updating from the site again keeps the screenshot.
  await bare.getByRole("button", { name: /更多操作/ }).click();
  await g.getByRole("button", { name: "從網站更新預覽" }).click();
  await g.getByText(/已完成：0 個有縮圖，1 個網站沒有提供分享圖/).waitFor({ timeout: 20000 });
  v = await rpc(popup, "LIST");
  assert.ok(v.entries.find((x) => x.title === "Bare").preview.image, "screenshot kept");
  const soupCard = g.locator(".pvCard", { hasText: "Soup" });
  await soupCard.locator(".pvThumb > img").waitFor();
  await soupCard.getByText("Ten-minute miso soup").waitFor();
  v = await rpc(popup, "LIST");
  const soup = v.entries.find((x) => x.title === "Soup");
  assert.equal(soup.preview.source, "fetch");
  assert.equal(soup.preview.title, "Miso soup");
  if (shots) {
    await g.getByRole("button", { name: "關閉" }).click().catch(() => {});
    await g.screenshot({ path: resolve(shots, "gallery.png") });
  }

  // ---- Edits keep the preview ------------------------------------------------
  await rpc(popup, "UPSERT", { entry: { ...soup, tags: "lunch, quick", title: "Soup!" } });
  v = await rpc(popup, "LIST");
  const edited = v.entries.find((x) => x.id === soup.id);
  assert.equal(edited.preview.title, "Miso soup");
  assert.ok(edited.preview.image.startsWith("\u0000vp:"));
  pics = await rpc(popup, "PREVIEW_IMAGES", { ids: [soup.id] });
  assert.match(pics[soup.id], /^data:image\//);

  // ---- Backups include the pictures ---------------------------------------
  const backup = await rpc(popup, "EXPORT");
  assert.ok(backup.ciphertext.length > size, "pictures are in the backup");

  // ---- Remove one preview from the card menu ------------------------------
  await g.locator(".pvCard", { hasText: "Soup!" }).getByRole("button", { name: /更多操作/ }).click();
  await g.getByRole("button", { name: "移除預覽" }).click();
  await g.locator(".pvCard", { hasText: "Soup!" }).locator(".pvPlaceholder").waitFor();
  v = await rpc(popup, "LIST");
  assert.equal(v.entries.find((x) => x.id === soup.id).preview, undefined);
  st = await popup.evaluate(() => chrome.storage.local.get(null));
  assert.equal(Object.keys(st).filter((k) => k.startsWith("vp:")).length, 3, "unused picture removed");

  // ---- Lock and unlock ---------------------------------------------------------
  await rpc(popup, "LOCK");
  await g.getByText("保險庫已上鎖。輸入主密碼以開啟你的書籤。").waitFor();
  assert.equal(await g.locator(".pvCard").count(), 0);
  await g.getByLabel("主密碼").fill("1234");
  await g.getByRole("button", { name: "解鎖保險庫 →" }).click();
  await g.locator(".pvCard", { hasText: "Beef stew" }).locator(".pvThumb > img").waitFor();

  // Dark theme and settings panel.
  await g.getByRole("button", { name: "預覽設定" }).click();
  await g.getByText("從開著的網頁擷取，不連網").waitFor();
  assert.equal(await g.getByRole("radio", { name: "從開著的網頁擷取，不連網" }).isChecked(), true);
  if (shots) {
    await g.evaluate(() => chrome.storage.local.set({ uiTheme: "dark" }));
    await g.waitForTimeout(300);
    await g.screenshot({ path: resolve(shots, "gallery-dark.png") });
    await g.evaluate(() => chrome.storage.local.set({ uiTheme: "system" }));
  }

  // Many bookmarks: drawn a batch at a time.
  for (let i = 0; i < 130; i++)
    await rpc(popup, "UPSERT", { entry: { title: `Many ${i}`, url: `https://many.example/${i}` } });
  await g.reload();
  await g.locator(".pvCard").first().waitFor();
  assert.equal(await g.locator(".pvCard").count(), 60);
  await g.locator(".pvMoreCards").scrollIntoViewIfNeeded();
  await g.waitForFunction(() => document.querySelectorAll(".pvCard").length >= 120);
  await g.mouse.wheel(0, 100000);
  await g.waitForFunction(() => document.querySelectorAll(".pvCard").length === 134);
  assert.equal(await g.locator(".pvMoreCards").count(), 0);
  await g.getByLabel("搜尋書籤").fill("Many 12");
  await g.waitForTimeout(800);
  await g.getByText("搜尋結果 · 12").waitFor();

  // Popup button opens the page.
  const opened = context.waitForEvent("page");
  await popup.getByRole("button", { name: "書籤卡片預覽" }).click();
  const p2 = await opened;
  await p2.waitForURL(/\?gallery/);
  console.log("gallery-e2e passed");
} finally {
  await context.close();
  server.close();
}
