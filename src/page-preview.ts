// Card previews for bookmarks: title, description, site name, a small picture
// and the site icon, saved encrypted with the bookmark.
//
// Network use, by setting (chrome.storage.local `previewCapture`):
//   "off"   (default) nothing is captured.
//   "page"  when a bookmark is saved from the open tab, its title/description
//           are read from the page and a small screenshot of the visible part
//           is taken. No request leaves the computer.
//   "image" as "page", but the page's own share picture (og:image) is
//           downloaded once instead of the screenshot when the site allows it.
// "Fetch previews" in the preview page downloads pages of bookmarks saved
// earlier; it asks for the optional access to all sites first.
// The phone app never downloads anything: it shows what was saved.
import { b64, cleanPreview, type EntryPreview } from "./crypto";

export type PreviewMode = "off" | "page" | "image";
export const PREVIEW_ORIGINS = ["http://*/*", "https://*/*"];
const W = 400,
  H = 225;

export async function previewMode(): Promise<PreviewMode> {
  try {
    const { previewCapture } = await chrome.storage.local.get<{
      previewCapture?: string;
    }>("previewCapture");
    return previewCapture === "page" || previewCapture === "image"
      ? previewCapture
      : "off";
  } catch {
    return "off";
  }
}

export type PageMeta = {
  title?: string;
  description?: string;
  site?: string;
  image?: string;
};
/** Reads the page's own title, description and share picture. Runs inside
 *  the page (chrome.scripting) with no arguments, or on a parsed document. */
export function readPageMeta(doc?: Document, base?: string): PageMeta {
  const d = doc || document;
  const at = base || location.href;
  const pick = (...sel: string[]) => {
    for (const s of sel) {
      const el = d.querySelector(s);
      const v = (
        el?.getAttribute("content") ||
        el?.getAttribute("href") ||
        ""
      ).trim();
      if (v) return v;
    }
    return "";
  };
  const abs = (v: string) => {
    try {
      const u = new URL(v, at);
      return /^https?:$/.test(u.protocol) ? u.href : "";
    } catch {
      return "";
    }
  };
  const cut = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);
  return {
    title: cut(
      pick('meta[property="og:title"]', 'meta[name="twitter:title"]') ||
        d.title ||
        "",
      300,
    ),
    description: cut(
      pick(
        'meta[property="og:description"]',
        'meta[name="description"]',
        'meta[name="twitter:description"]',
      ),
      600,
    ),
    site: cut(
      pick('meta[property="og:site_name"]', 'meta[name="application-name"]'),
      100,
    ),
    image: abs(
      pick(
        'meta[property="og:image:secure_url"]',
        'meta[property="og:image"]',
        'meta[name="og:image"]',
        'meta[name="twitter:image"]',
        'meta[name="twitter:image:src"]',
        'link[rel="image_src"]',
      ),
    ),
  };
}

async function dataUrl(blob: Blob) {
  return `data:${blob.type};base64,${b64(new Uint8Array(await blob.arrayBuffer()))}`;
}
/** A 400×225 picture (cropped to fill), WebP, a few kB. */
export async function thumbnail(
  blob: Blob,
  crop: "top" | "center" = "center",
): Promise<string> {
  const bmp = await createImageBitmap(blob);
  try {
    if (bmp.width < 16 || bmp.height < 16) throw Error("too small");
    const scale = Math.max(W / bmp.width, H / bmp.height);
    const sw = W / scale,
      sh = H / scale;
    const sx = (bmp.width - sw) / 2,
      sy = crop === "top" ? 0 : (bmp.height - sh) / 2;
    const c = new OffscreenCanvas(W, H);
    const g = c.getContext("2d")!;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, W, H);
    g.imageSmoothingQuality = "high";
    g.drawImage(bmp, sx, sy, sw, sh, 0, 0, W, H);
    let out = await c.convertToBlob({ type: "image/webp", quality: 0.6 });
    if (out.type !== "image/webp")
      out = await c.convertToBlob({ type: "image/jpeg", quality: 0.7 });
    return dataUrl(out);
  } finally {
    bmp.close();
  }
}
async function limitedFetch(url: string, accept: RegExp, max: number) {
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), 6000);
  try {
    const r = await fetch(url, {
      signal: controller.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "force-cache",
    });
    const type = r.headers.get("content-type") || "";
    if (!r.ok || !accept.test(type) || !r.body) {
      await r.body?.cancel();
      throw Error("bad response");
    }
    const reader = r.body.getReader(),
      parts: Uint8Array[] = [];
    let size = 0;
    try {
      while (size < max) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        size += value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return { blob: new Blob(parts as BlobPart[], { type }), type };
  } finally {
    clearTimeout(timer);
  }
}
/** Downloads a share picture and makes the card picture from it. */
export async function pictureFrom(url: string) {
  const { blob } = await limitedFetch(url, /^image\/(?!svg)/i, 6_000_000);
  return thumbnail(blob, "center");
}
/** The site icon from Chrome's own icon cache ("favicon" permission): no
 *  request leaves the computer. */
export async function localIcon(pageUrl: string) {
  try {
    const u = new URL(chrome.runtime.getURL("/_favicon/"));
    u.searchParams.set("pageUrl", pageUrl);
    u.searchParams.set("size", "32");
    const r = await fetch(u.href);
    if (!r.ok) return undefined;
    const blob = await r.blob();
    if (!/^image\/(png|webp|jpeg)$/.test(blob.type) || blob.size > 8000)
      return undefined;
    return dataUrl(blob);
  } catch {
    return undefined;
  }
}
export function faviconSrc(pageUrl: string) {
  try {
    const u = new URL(chrome.runtime.getURL("/_favicon/"));
    u.searchParams.set("pageUrl", pageUrl);
    u.searchParams.set("size", "32");
    return u.href;
  } catch {
    return "";
  }
}

/** Preview of the page open in `tab`, when the setting allows it. Needs
 *  access to the tab (the popup's activeTab grant, or the right-click menu). */
export async function capturePreview(
  tab: chrome.tabs.Tab | undefined,
  mode?: PreviewMode,
): Promise<EntryPreview | undefined> {
  mode ||= await previewMode();
  if (mode === "off" || tab?.id === undefined || !/^https?:/.test(tab.url || ""))
    return undefined;
  let meta: PageMeta = {};
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readPageMeta as () => PageMeta,
    });
    meta = (r?.result as PageMeta) || {};
  } catch {}
  let image: string | undefined;
  if (mode === "image" && meta.image)
    image = await pictureFrom(meta.image).catch(() => undefined);
  if (!image && tab.active)
    try {
      const shot = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: "jpeg",
        quality: 85,
      });
      image = await thumbnail(await (await fetch(shot)).blob(), "top");
    } catch {}
  return cleanPreview({
    title: meta.title || tab.title,
    description: meta.description,
    site: meta.site,
    image,
    icon: await localIcon(tab.url!),
    source: "page",
    at: Date.now(),
  });
}

/** Downloads a bookmarked page and builds its preview (preview page only:
 *  needs DOMParser and, for most sites, the optional all-sites access). */
export async function fetchPreview(url: string): Promise<EntryPreview> {
  const { blob, type } = await limitedFetch(
    url,
    /text\/html|application\/xhtml\+xml/i,
    1_000_000,
  );
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let charset = type.match(/charset\s*=\s*["']?([^;\s"']+)/i)?.[1] || "";
  if (!charset) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
    charset = head.match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1] || "utf-8";
  }
  let text: string;
  try {
    text = new TextDecoder(charset).decode(bytes);
  } catch {
    text = new TextDecoder().decode(bytes);
  }
  const doc = new DOMParser().parseFromString(text, "text/html");
  const meta = readPageMeta(doc, url);
  const image = meta.image
    ? await pictureFrom(meta.image).catch(() => undefined)
    : undefined;
  const p = cleanPreview({
    ...meta,
    image,
    icon: await localIcon(url),
    source: "fetch",
    at: Date.now(),
  });
  if (!p) throw Error("no preview");
  return p;
}
