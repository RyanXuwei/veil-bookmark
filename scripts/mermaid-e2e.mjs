// Notebook "Insert › Mermaid diagram": every template draws in the live
// preview, a syntax error shows a message, "Insert diagram" puts a picture
// in the note (its Mermaid text kept beside it), the picture can be opened
// again with "Edit diagram" and updated, "Insert as text" adds a ```mermaid
// block, and it all survives saving and reopening. Nothing is requested from
// outside the extension; no CSP or page errors.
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
  const code = dialog.getByRole("textbox", { name: "Mermaid 語法" });
  const svg = dialog.locator(".mmdSvg svg");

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

  // A syntax error shows Mermaid's message and blocks inserting.
  await ready();
  await code.fill("flowchart TD\n  A --> ");
  await dialog.locator(".mmdError").filter({ hasText: "Mermaid:" }).waitFor();
  assert(await dialog.locator(".mmdPrimary").isDisabled());

  // Insert a flowchart as a picture.
  await code.fill("flowchart LR\n  甲[收件] --> 乙{分類}\n  乙 --> 丙[歸檔]");
  await svg.filter({ hasText: "分類" }).waitFor();
  await ready();
  if (shots) await nb.screenshot({ path: resolve(shots, "mermaid-dialog.png") });
  await dialog.getByRole("button", { name: "插入圖表" }).click();
  await dialog.waitFor({ state: "detached" });
  const pic = editor.locator("img[data-veil-img]").first();
  await pic.waitFor();
  await nb.waitForFunction(
    () => document.querySelector(".nbEditor img[data-veil-img]")?.naturalWidth > 100,
  );
  assert(+(await pic.getAttribute("width")) > 50);

  // Every template draws with SVG labels and becomes a picture.
  await nb.getByRole("button", { name: "Mermaid 圖表" }).click();
  const templates = await dialog.locator(".mmdTemplates button").evaluateAll(
    (b) => b.map((x) => x.dataset.template),
  );
  await nb.keyboard.press("Escape");
  assert.equal(templates.length, 9);
  for (const [n, t] of templates.entries()) {
    await editor.click();
    await nb.keyboard.press("Control+End");
    await nb.getByRole("button", { name: "Mermaid 圖表" }).click();
    await dialog.locator(`[data-template="${t}"]`).click();
    await ready();
    assert.equal(await svg.locator("foreignObject").count(), 0, `${t}: SVG labels`);
    await dialog.getByRole("button", { name: "插入圖表" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(await nb.locator(".nbAlert").count(), 0, `${t}: no error`);
    await nb.waitForFunction(
      (k) => {
        const all = document.querySelectorAll(".nbEditor img[data-veil-img]");
        return all.length === k && [...all].every((i) => i.naturalWidth > 20);
      },
      n + 2,
      { timeout: 20000 },
    );
  }

  // Insert a template as ```mermaid text.
  await editor.click();
  await nb.keyboard.press("Control+End");
  await nb.getByRole("button", { name: "Mermaid 圖表" }).click();
  await dialog.locator('[data-template="pie"]').click();
  await dialog.getByRole("button", { name: "插入語法" }).click();
  await dialog.waitFor({ state: "detached" });
  assert((await editor.textContent()).includes("```mermaid"));
  assert((await editor.textContent()).includes("pie title"));

  // Edit the picture again: the dialog opens with its Mermaid text.
  const before = await pic.getAttribute("data-veil-img");
  await pic.click();
  await nb.getByRole("button", { name: "編輯圖表" }).click();
  const edit = nb.getByRole("dialog", { name: "Mermaid 圖表" });
  await edit.waitFor();
  assert.equal(
    await edit.getByRole("textbox").inputValue(),
    "flowchart LR\n  甲[收件] --> 乙{分類}\n  乙 --> 丙[歸檔]",
  );
  await edit.getByRole("textbox").fill("flowchart LR\n  甲[收件] --> 乙{分類}\n  乙 --> 丁[刪除]");
  await edit.locator(".mmdSvg svg").filter({ hasText: "刪除" }).waitFor();
  await nb.waitForFunction(() => !document.querySelector(".mmdPrimary")?.disabled);
  await edit.getByRole("button", { name: "更新圖表" }).click();
  await edit.waitFor({ state: "detached" });
  const after = await pic.getAttribute("data-veil-img");
  assert.notEqual(after, before, "picture replaced");
  assert.equal(await editor.locator("img[data-veil-img]").count(), templates.length + 1);

  // Saved encrypted, and the diagram text comes back after reopening.
  await nb.keyboard.press("Control+s");
  await nb.locator(".nbSave.saved").waitFor({ timeout: 15000 });
  await nb.reload();
  await editor.waitFor();
  const again = nb.locator(".nbEditor img[data-veil-img]").first();
  await again.waitFor();
  await nb.waitForFunction(
    () => document.querySelector(".nbEditor img[data-veil-img]")?.naturalWidth > 100,
  );
  await again.click();
  await nb.getByRole("button", { name: "編輯圖表" }).click();
  await nb.getByRole("dialog").waitFor();
  assert((await nb.getByRole("dialog").getByRole("textbox").inputValue()).includes("丁[刪除]"));
  await nb.keyboard.press("Escape");
  await nb.getByRole("dialog").waitFor({ state: "detached" });

  // The ```mermaid text block still draws in the Markdown preview.
  await nb.getByRole("tab", { name: "檢視" }).click();
  await nb.getByRole("button", { name: "Markdown 預覽" }).click();
  await nb.locator(".mdPreview .mdMermaid.drawn svg").waitFor({ timeout: 20000 });
  if (shots) {
    await nb.getByRole("button", { name: "Markdown 預覽" }).click();
    await nb.screenshot({ path: resolve(shots, "mermaid-note.png") });
  }

  assert.deepEqual(problems, [], "no CSP or page errors");
  assert.deepEqual(outside, [], "nothing requested outside the extension");
  console.log(
    `PASS Mermaid tool: ${templates.length} templates draw with SVG labels, syntax error blocks insert, picture inserted, ` +
      "text block inserted, picture edited and replaced, saved and reopened with its Mermaid text, Markdown preview draws, no outside requests, no CSP errors",
  );
} finally {
  await context.close();
}
