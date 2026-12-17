// Notebook "Insert › Mermaid diagram" (drag-and-drop): shapes are dragged
// or tapped from the palette, moved, joined by dragging from the ● handle,
// labelled, deleted and undone; Mermaid draws the result. "Insert diagram"
// puts a free (movable, resizable) picture in the note, tapping it opens the
// editor again with the same shapes, and it all survives saving and
// reopening. "Advanced" shows the text editor without the hidden graph data.
// Nothing is requested from outside the extension; no CSP or page errors.
// Run: npm run build && node scripts/mermaid-e2e.mjs [shots]
import { chromium } from "playwright";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const root = resolve(import.meta.dirname, "..");
const shots = process.argv[2];
const context = await chromium.launchPersistentContext(
  resolve(root, "../../work/mermaid-test-" + Date.now()),
  {
    channel: "chromium",
    headless: true,
    locale: "zh-TW",
    args: [
      "--lang=zh-TW",
      `--disable-extensions-except=${resolve(root, "dist")}`,
      `--load-extension=${resolve(root, "dist")}`,
    ],
  },
);
try {
  const worker =
    context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker"));
  const id = new URL(worker.url()).host;
  const base = `chrome-extension://${id}/index.html`;
  const popup = await context.newPage();
  await popup.goto(`${base}?popup`);
  await popup.locator("input[type=password]").nth(0).fill("1234");
  await popup.locator("input[type=password]").nth(1).fill("1234");
  await popup.locator(".ackRow input").check();
  await popup.getByRole("button", { name: "建立保險庫 →" }).click();
  await popup.locator(".recoveryModal .ackRow input").check();
  await popup.getByRole("button", { name: "完成" }).click();
  await popup.getByRole("tab", { name: "記事本" }).waitFor();

  const nb = await context.newPage();
  const problems = [];
  const outside = [];
  nb.on("console", (m) => {
    if (m.type() === "error" && /Content Security Policy|Refused/.test(m.text()))
      problems.push(m.text());
  });
  nb.on("pageerror", (e) => problems.push(String(e)));
  nb.on("request", (r) => {
    if (!/^(chrome-extension|data|blob):/.test(r.url())) outside.push(r.url());
  });
  await nb.setViewportSize({ width: 1280, height: 900 });
  await nb.goto(`${base}?notes`);
  const editor = nb.locator(".nbEditor").last();
  await editor.waitFor();
  await editor.click();
  await nb.keyboard.insertText("圖表測試");
  await nb.keyboard.press("Enter");

  await nb.getByRole("tab", { name: "插入" }).click();
  await nb.getByRole("button", { name: "Mermaid 圖表" }).click();
  const dialog = nb.getByRole("dialog", { name: "Mermaid 圖表" });
  await dialog.waitFor();
  const canvas = dialog.locator("svg.dgCanvas");
  const result = dialog.locator(".dgResult .mmdSvg svg");
  const nodes = canvas.locator("g.dgNode");
  const ready = () =>
    nb.waitForFunction(
      () => {
        const d = document.querySelector(".mmdDialog");
        return (
          d?.querySelector(".mmdSvg:not(.stale) svg") &&
          !d.querySelector(".mmdError")?.textContent &&
          !d.querySelector(".mmdPrimary")?.disabled
        );
      },
      null,
      { timeout: 20000 },
    );
  assert.equal(await nodes.count(), 3, "starts with start → step → end");
  await result.filter({ hasText: "步驟" }).waitFor({ timeout: 20000 });
  assert.equal(await dialog.locator("textarea").count(), 0, "no Mermaid text shown");

  // Drag "判斷" from the palette onto the canvas.
  const box = await canvas.boundingBox();
  const src = await dialog.locator('.dgShape[data-shape="diamond"]').boundingBox();
  await nb.mouse.move(src.x + src.width / 2, src.y + src.height / 2);
  await nb.mouse.down();
  await nb.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.45, { steps: 8 });
  await nb.mouse.up();
  assert.equal(await nodes.count(), 4);
  const diamond = nodes.last();
  await dialog.getByRole("textbox", { name: "文字" }).fill("通過？");
  await canvas.locator("g.dgNode text", { hasText: "通過？" }).waitFor();

  // Connect "步驟" → "通過？" by dragging from the step's ● handle.
  const step = nodes.filter({ hasText: "步驟" });
  await step.hover();
  const h = await step.locator(".dgHandle").boundingBox();
  const d = await diamond.boundingBox();
  await nb.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await nb.mouse.down();
  await nb.mouse.move(d.x + d.width / 2, d.y + d.height / 2, { steps: 8 });
  await nb.mouse.up();
  assert.equal(await canvas.locator("g.dgEdge").count(), 3);
  await dialog.getByRole("textbox", { name: "箭頭文字" }).fill("送審");

  // Move the diamond by dragging it.
  const before = await diamond.getAttribute("transform");
  const d2 = await diamond.boundingBox();
  await nb.mouse.move(d2.x + d2.width / 2, d2.y + d2.height / 2);
  await nb.mouse.down();
  await nb.mouse.move(d2.x + d2.width / 2 - 60, d2.y + d2.height / 2 + 40, { steps: 5 });
  await nb.mouse.up();
  assert.notEqual(await diamond.getAttribute("transform"), before, "moved");

  // Tap "資料庫": added under the selected shape and joined to it.
  await dialog.locator('.dgShape[data-shape="db"]').click();
  assert.equal(await nodes.count(), 5);
  assert.equal(await canvas.locator("g.dgEdge").count(), 4);
  // Delete removes it with its arrow; undo brings it back; delete again.
  await nb.keyboard.press("Delete");
  assert.equal(await nodes.count(), 4);
  assert.equal(await canvas.locator("g.dgEdge").count(), 3);
  await dialog.getByRole("button", { name: "復原" }).click();
  assert.equal(await nodes.count(), 5);
  await nodes.last().click();
  await dialog.getByRole("button", { name: "刪除" }).click();
  assert.equal(await nodes.count(), 4);

  await result.filter({ hasText: "通過？" }).filter({ hasText: "送審" }).waitFor({ timeout: 20000 });
  await ready();
  assert.equal(await result.locator("foreignObject").count(), 0);
  if (shots) await nb.screenshot({ path: resolve(shots, "diagram-builder.png") });
  await dialog.getByRole("button", { name: "插入圖表" }).click();
  await dialog.waitFor({ state: "detached" });
  const pic = editor.locator("img[data-veil-img]").first();
  await pic.waitFor();
  await nb.waitForFunction(
    () => document.querySelector(".nbEditor img[data-veil-img]")?.naturalWidth > 100,
  );
  assert.equal(await pic.getAttribute("data-veil-mode"), "free", "diagram floats");
  const where = [await pic.getAttribute("data-veil-x"), await pic.getAttribute("data-veil-y")];

  // Tap the diagram: the editor opens with the same shapes.
  const id1 = await pic.getAttribute("data-veil-img");
  await pic.click();
  await dialog.waitFor();
  assert.equal(await dialog.locator(".mmdHead strong").textContent(), "編輯圖表");
  assert.equal(await nodes.count(), 4);
  await nodes.filter({ hasText: "通過？" }).click();
  await dialog.getByRole("textbox", { name: "文字" }).fill("核准？");
  await result.filter({ hasText: "核准？" }).waitFor({ timeout: 20000 });
  await ready();
  await dialog.getByRole("button", { name: "更新圖表" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.notEqual(await pic.getAttribute("data-veil-img"), id1, "picture replaced");
  assert.equal(await pic.getAttribute("data-veil-mode"), "free");
  assert.deepEqual(
    [await pic.getAttribute("data-veil-x"), await pic.getAttribute("data-veil-y")],
    where,
    "stays where it was",
  );
  assert.equal(await editor.locator("img[data-veil-img]").count(), 1);
  if (shots) {
    await nb.keyboard.press("Escape");
    await nb.screenshot({ path: resolve(shots, "diagram-note.png") });
  }

  // Advanced: the text editor, without the hidden graph data.
  await nb.getByRole("button", { name: "Mermaid 圖表" }).click();
  await dialog.getByRole("button", { name: "進階：用語法編輯" }).click();
  const code = dialog.getByRole("textbox", { name: "Mermaid 語法" });
  await code.waitFor();
  assert((await code.inputValue()).startsWith("flowchart"));
  assert(!(await code.inputValue()).includes("veil-graph"));
  await dialog.getByRole("button", { name: "關閉" }).click();
  await dialog.waitFor({ state: "detached" });

  // Saved encrypted; after reopening, tapping the diagram opens its shapes.
  await editor.click({ position: { x: 20, y: 20 } });
  await nb.keyboard.press("Control+s");
  await nb.locator(".nbSave.saved").waitFor({ timeout: 15000 });
  await nb.reload();
  await editor.waitFor();
  const again = nb.locator(".nbEditor img[data-veil-img]").first();
  await again.waitFor();
  await nb.waitForFunction(
    () => document.querySelector(".nbEditor img[data-veil-img]")?.naturalWidth > 100,
  );
  assert.equal(await again.getAttribute("data-veil-mode"), "free");
  await again.click();
  await dialog.waitFor();
  await canvas.locator("g.dgNode text", { hasText: "核准？" }).waitFor();
  await canvas.locator("g.dgEdge text", { hasText: "送審" }).waitFor();
  await nb.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  assert.deepEqual(problems, [], "no CSP or page errors");
  assert.deepEqual(outside, [], "nothing requested outside the extension");
  console.log(
    "PASS diagram tool: palette drag and tap, move, connect by handle, labels, delete and undo, Mermaid result without HTML labels, " +
      "inserted as a free picture, tap reopens the same shapes, update keeps its place, advanced text hides graph data, " +
      "saved and reopened, no outside requests, no CSP errors",
  );
} finally {
  await context.close();
}
