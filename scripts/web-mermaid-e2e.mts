// Phone: the drag-and-drop diagram editor (tap shapes to add, drag the ●
// handle to connect, "Preview" shows the result) inserts a free picture;
// tapping it opens the editor again with the same shapes, also from the
// reader; it is saved encrypted with its hidden Mermaid text.
// Nothing is requested outside the app except the (mocked) Google APIs.
// Run: npm run build:web && npx tsx scripts/web-mermaid-e2e.mts [shots]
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
seedV.memos.push({
  id: crypto.randomUUID(),
  title: "會議",
  body: "<p>會議流程</p>",
  format: "html",
  images: [],
  updated: now,
  revision: "m1",
  deleted: false,
} as any);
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

const browser = await chromium.launch();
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
const problems: string[] = [];
const outside: string[] = [];
page.on("console", (m) => {
  if (m.type() === "error" && /Content Security Policy|Refused/.test(m.text())) problems.push(m.text());
});
page.on("pageerror", (e) => problems.push(String(e)));
page.on("request", (r) => {
  const u = r.url();
  if (!u.startsWith(APP) && !/^(data|blob):/.test(u) && !/^https:\/\/(www\.googleapis\.com|accounts\.google\.com)\//.test(u))
    outside.push(u);
});
try {
  await page.goto(APP);
  await page.getByLabel("主密碼", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "解鎖保險庫 →" }).click();
  await page.getByRole("tab", { name: /記事本/ }).click();
  await page.getByText("會議").first().click();
  await page.getByRole("dialog").getByRole("button", { name: "編輯" }).click();
  const body = page.getByRole("textbox", { name: "記事內容" });
  await body.getByText("會議流程").waitFor();
  await body.click();
  await page.keyboard.press("End");

  await page.getByRole("button", { name: "Mermaid 圖表" }).click();
  const dialog = page.getByRole("dialog", { name: "Mermaid 圖表" });
  await dialog.waitFor();
  const canvas = dialog.locator("svg.dgCanvas");
  const nodes = canvas.locator("g.dgNode");
  assert.equal(await nodes.count(), 3);
  // The format bar stays out of the way while the editor is open.
  assert.equal(await page.locator(".tools").evaluate((e) => getComputedStyle(e).visibility), "hidden");
  // Tap "判斷" with "步驟" selected: added below it and joined to it.
  await nodes.filter({ hasText: "步驟" }).tap();
  await dialog.locator('.dgShape[data-shape="diamond"]').tap();
  assert.equal(await nodes.count(), 4);
  assert.equal(await canvas.locator("g.dgEdge").count(), 3);
  await dialog.getByRole("textbox", { name: "文字" }).fill("伺服器？");
  // Connect "開始" → the new shape by dragging the ● handle with a finger.
  const startNode = nodes.filter({ hasText: "開始" });
  await startNode.tap();
  const h = (await startNode.locator(".dgHandle").boundingBox())!;
  const d = (await nodes.last().boundingBox())!;
  const cdp = await context.newCDPSession(page);
  const touch = (type: string, x: number, y: number) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y }],
    });
  await touch("touchStart", h.x + h.width / 2, h.y + h.height / 2);
  for (let i = 1; i <= 6; i++)
    await touch(
      "touchMove",
      h.x + h.width / 2 + ((d.x + d.width / 2 - h.x - h.width / 2) * i) / 6,
      h.y + h.height / 2 + ((d.y + d.height / 2 - h.y - h.height / 2) * i) / 6,
    );
  await touch("touchEnd", 0, 0);
  await cdp.detach();
  // Chrome's emulated touch input drops the next tap after a raw touch drag.
  await dialog.locator(".mmdHead strong").tap();
  assert.equal(await canvas.locator("g.dgEdge").count(), 4);
  // Preview shows what Mermaid draws.
  await dialog.getByRole("button", { name: "預覽" }).tap();
  const result = dialog.locator(".dgResult .mmdSvg svg");
  await result.filter({ hasText: "伺服器？" }).waitFor({ timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>(".mmdPrimary")?.disabled, null, { timeout: 20000 });
  if (shot) await page.screenshot({ path: resolve(shot, "phone-diagram-preview.png") });
  await dialog.getByRole("button", { name: "預覽" }).tap();
  if (shot) await page.screenshot({ path: resolve(shot, "phone-diagram-builder.png") });
  await dialog.getByRole("button", { name: "插入圖表" }).tap();
  await dialog.waitFor({ state: "detached" });
  const pic = body.locator("img[data-veil-img]");
  await pic.waitFor();
  await page.waitForFunction(() => (document.querySelector<HTMLImageElement>(".memoBody img[data-veil-img]")?.naturalWidth || 0) > 100);
  assert.equal(await pic.getAttribute("data-veil-mode"), "free");
  if (shot) await page.screenshot({ path: resolve(shot, "phone-diagram-note.png") });

  // Tap the picture: the editor opens with the same shapes.
  await pic.tap();
  await dialog.waitFor();
  assert.equal(await nodes.count(), 4);
  await nodes.filter({ hasText: "伺服器？" }).tap();
  await dialog.getByRole("textbox", { name: "文字" }).fill("你好？");
  await page.waitForFunction(() => document.querySelector(".dgResult .mmdSvg:not(.stale) svg")?.textContent?.includes("你好？") && !document.querySelector<HTMLButtonElement>(".mmdPrimary")?.disabled, null, { timeout: 20000 });
  await dialog.getByRole("button", { name: "更新圖表" }).tap();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await body.locator("img[data-veil-img]").count(), 1);

  await page.getByRole("button", { name: "← 完成" }).click();
  await page.waitForFunction(() => !document.querySelector(".memoEdit"), null, { timeout: 15000 });
  let memo: any;
  for (let i = 0; i < 80 && !memo; i++) {
    try {
      const m = (await current()).memos.find((x) => x.title === "會議");
      if (m?.images?.length) memo = m;
    } catch {}
    if (!memo) await page.waitForTimeout(200);
  }
  assert(memo, "saved to Drive");
  assert.equal(memo.images?.length, 1);
  assert(memo.images[0].mermaid.startsWith("flowchart"));
  assert(memo.images[0].mermaid.includes("你好？"));
  assert(memo.images[0].mermaid.includes("%% veil-graph:"));
  assert(memo.body.includes('data-veil-mode="free"'));

  // From the reader, tapping the diagram opens it in the editor.
  await page.getByText("會議").first().click();
  const reader = page.getByRole("dialog");
  const shown = reader.locator("img[data-veil-img]");
  await shown.waitFor();
  await page.waitForFunction(() => (document.querySelector<HTMLImageElement>(".reader img[data-veil-img]")?.naturalWidth || 0) > 100);
  await shown.tap();
  await page.locator(".dgDialog .mmdHead strong", { hasText: "編輯圖表" }).waitFor();
  await canvas.locator("g.dgNode text", { hasText: "你好？" }).waitFor();
  assert.deepEqual(problems, []);
  assert.deepEqual(outside, []);
  console.log("PASS phone diagram tool: tap to add joined shapes, finger-drag connect, preview, free picture inserted, tap reopens same shapes, saved encrypted with hidden Mermaid text, reader tap opens the editor, no outside requests, no CSP errors");
} finally {
  await browser.close();
  server.close();
}
