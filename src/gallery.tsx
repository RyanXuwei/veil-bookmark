// Full-page bookmark cards (index.html?gallery): every bookmark as a card
// with its saved preview, searchable, scrolling up and down.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Entry, Vault } from "./crypto";
import { isPrivate, pathLabel, PRIVATE_FOLDER, within } from "./folders";
import { t, tError } from "./i18n";
import { matchesPreview, PreviewCard } from "./preview-card";
import {
  faviconSrc,
  fetchPreview,
  localIcon,
  PREVIEW_ORIGINS,
  readPageMeta,
  thumbnail,
  type PageMeta,
  type PreviewMode,
} from "./page-preview";
import "./gallery.css";

type Rpc = (type: string, data?: Record<string, unknown>) => Promise<any>;
const ALL = "";

/** The capture setting, with what each choice sends over the network. */
export function PreviewSettings() {
  const [mode, setMode] = useState<PreviewMode | null>(null);
  const [granted, setGranted] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void chrome.storage.local
      .get<{ previewCapture?: string }>("previewCapture")
      .then(({ previewCapture: m }) =>
        setMode(m === "page" || m === "image" ? m : "off"),
      );
    const check = () =>
      void chrome.permissions
        .contains({ origins: PREVIEW_ORIGINS })
        .then(setGranted)
        .catch(() => setGranted(false));
    check();
    chrome.permissions.onAdded.addListener(check);
    chrome.permissions.onRemoved.addListener(check);
    const changed = (c: any, area: string) => {
      if (area === "local" && c.previewCapture) {
        const m = c.previewCapture.newValue;
        setMode(m === "page" || m === "image" ? m : "off");
      }
    };
    chrome.storage.onChanged.addListener(changed);
    return () => {
      chrome.permissions.onAdded.removeListener(check);
      chrome.permissions.onRemoved.removeListener(check);
      chrome.storage.onChanged.removeListener(changed);
    };
  }, []);
  if (!mode) return null;
  const choices: [PreviewMode, string][] = [
    ["off", t("不擷取（預設）")],
    ["page", t("從開著的網頁擷取，不連網")],
    ["image", t("另外下載網站分享圖")],
  ];
  return (
    <div className="pvSettings">
      <div className="modeChoice" role="radiogroup" aria-label={t("書籤卡片預覽")}>
        {choices.map(([m, label]) => (
          <label key={m}>
            <input
              type="radio"
              name="previewCapture"
              checked={mode === m}
              onChange={() => {
                setMode(m);
                chrome.storage.local
                  .set({ previewCapture: m })
                  .catch(() => setError("設定儲存失敗，請重試"));
              }}
            />
            {label}
          </label>
        ))}
      </div>
      <p className="small muted">
        {mode === "off"
          ? t(
              "收藏網頁時不保存預覽，卡片只顯示名稱、網域與 Chrome 本機的網站圖示。",
            )
          : mode === "page"
            ? t(
                "收藏目前網頁時，從網頁讀取標題與描述，並擷取畫面縮圖，和書籤一起加密保存。不會連到任何網站；縮圖可能包含畫面上的內容。",
              )
            : t(
                "同上，另外向該網站下載一次它的分享圖（og:image）當縮圖，下載失敗時改用畫面縮圖。下載不帶 Cookie，也不送出來源網址。",
              )}
      </p>
      {granted && (
        <p className="small muted">
          {t("已允許讀取所有網站（補抓預覽用）。")}{" "}
          <button
            className="linkButton"
            onClick={() =>
              void chrome.permissions
                .remove({ origins: PREVIEW_ORIGINS })
                .then(() => setGranted(false))
            }
          >
            {t("撤銷授權")}
          </button>
        </p>
      )}
      {error && <p className="small note">{t(error)}</p>}
    </div>
  );
}

type Fetching = {
  total: number;
  done: number;
  // Done with a picture / with only the title and description / not at all.
  pictures: number;
  failed: number;
  stop: boolean;
};
// Cards are drawn a batch at a time; the next batch when the end is near.
const BATCH = 60;

export function GalleryPage({ rpc }: { rpc: Rpc }) {
  const params = new URLSearchParams(location.search);
  const [status, setStatus] = useState<any>(null);
  const [vault, setVault] = useState<Vault | null>(null);
  const [query, setQuery] = useState("");
  const [folder, setFolder] = useState(params.get("folder") || ALL);
  const [sort, setSort] = useState<"new" | "name" | "site">("new");
  const [images, setImages] = useState<Record<string, string>>({});
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [limit, setLimit] = useState(BATCH);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [fetching, setFetching] = useState<Fetching | null>(null);
  const job = useRef<Fetching | null>(null);
  const epoch = useRef(0);
  const asked = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    const e = epoch.current;
    const s = await rpc("STATUS");
    if (e !== epoch.current) return;
    setStatus(s);
    if (!s.unlocked) {
      setVault(null);
      setImages({});
      asked.current.clear();
      return;
    }
    const v = await rpc("LIST");
    if (e !== epoch.current) return;
    setVault(v);
  }, [rpc]);

  useEffect(() => {
    document.title = `${t("書籤卡片預覽")} · Veil Bookmark`;
    void refresh().catch((e) => setError(e.message));
    let timer = 0;
    const changed = (c: any, area: string) => {
      if (area === "session" && "session" in c && !c.session.newValue) {
        epoch.current++;
        if (job.current) job.current.stop = true;
        setVault(null);
        setImages({});
        asked.current.clear();
        setStatus((s: any) => (s ? { ...s, unlocked: false } : s));
        return;
      }
      // Edits from the popup, the side panel or a sync.
      if (area === "local" && c.vault) {
        clearTimeout(timer);
        timer = window.setTimeout(() => void refresh().catch(() => {}), 300);
      }
    };
    chrome.storage.onChanged.addListener(changed);
    return () => {
      clearTimeout(timer);
      chrome.storage.onChanged.removeListener(changed);
    };
  }, [refresh]);

  const privateView = !!status?.incognito;
  const entries = useMemo(
    () =>
      (vault?.entries || []).filter(
        (x) => !x.deleted && (privateView || !isPrivate(x.folder)),
      ),
    [vault, privateView],
  );
  const folders = useMemo(
    () =>
      [...new Set(entries.map((x) => x.folder).filter(Boolean))].sort((a, b) =>
        a.localeCompare(b),
      ),
    [entries],
  );
  const shown = useMemo(() => {
    const list = entries.filter(
      (x) =>
        (folder === ALL || x.folder === folder || within(x.folder, folder)) &&
        matchesPreview(x, query),
    );
    const site = (x: Entry) => x.preview?.site || new URL(x.url).hostname;
    return list.sort((a, b) =>
      sort === "name"
        ? a.title.localeCompare(b.title)
        : sort === "site"
          ? site(a).localeCompare(site(b)) || a.title.localeCompare(b.title)
          : b.updated - a.updated,
    );
  }, [entries, folder, query, sort]);

  // Pictures load as their cards scroll into view.
  const pending = useRef(new Set<string>());
  const flush = useRef(0);
  const load = useCallback(() => {
    flush.current = 0;
    const ids = [...pending.current].slice(0, 60);
    pending.current = new Set([...pending.current].slice(60));
    if (!ids.length) return;
    const e = epoch.current;
    rpc("PREVIEW_IMAGES", { ids })
      .then((r: Record<string, string>) => {
        if (e === epoch.current) setImages((m) => ({ ...m, ...r }));
      })
      .catch(() => {})
      .finally(() => {
        if (pending.current.size && !flush.current)
          flush.current = window.setTimeout(load, 30);
      });
  }, [rpc]);
  const observer = useMemo(
    () =>
      new IntersectionObserver(
        (items) => {
          for (const it of items) {
            if (!it.isIntersecting) continue;
            const id = (it.target as HTMLElement).dataset.id!;
            observer.unobserve(it.target);
            if (asked.current.has(id)) continue;
            asked.current.add(id);
            pending.current.add(id);
          }
          if (pending.current.size && !flush.current)
            flush.current = window.setTimeout(load, 40);
        },
        { rootMargin: "600px 0px" },
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [load],
  );
  useEffect(() => () => observer.disconnect(), [observer]);
  // A new search, folder or order starts again from the first batch.
  useEffect(() => setLimit(BATCH), [query, folder, sort]);
  // The next batch when the end of the list comes near.
  const more = useMemo(
    () =>
      new IntersectionObserver(
        (items) => {
          if (items.some((it) => it.isIntersecting))
            setLimit((n) => n + BATCH);
        },
        { rootMargin: "800px 0px" },
      ),
    [],
  );
  useEffect(() => () => more.disconnect(), [more]);
  const sentinel = useCallback(
    (el: HTMLElement | null) => {
      more.disconnect();
      if (el) more.observe(el);
    },
    [more],
  );
  const cardRef = (x: Entry) => (el: HTMLElement | null) => {
    if (el && x.preview?.image && !asked.current.has(x.id)) observer.observe(el);
  };

  // Opens in a new tab; this page stays.
  async function open(x: Entry) {
    setError("");
    try {
      await rpc("OPEN", { id: x.id, incognito: false });
    } catch (err) {
      setError((err as Error).message);
    }
  }
  async function setPreview(items: { id: string; preview: unknown }[]) {
    await rpc("PREVIEW_SET", { items });
  }
  // Downloads pages of bookmarks saved without a picture.
  async function fetchMany(list: Entry[]) {
    // Inside the click: Chrome asks for the optional all-sites access.
    const ok = await chrome.permissions
      .request({ origins: PREVIEW_ORIGINS })
      .catch(() => false);
    if (!ok) {
      setError("需要允許讀取網站，才能下載書籤網頁的預覽");
      return;
    }
    const state: Fetching = {
      total: list.length,
      done: 0,
      pictures: 0,
      failed: 0,
      stop: false,
    };
    job.current = state;
    setFetching({ ...state });
    const queue = [...list];
    let batch: { id: string; preview: unknown }[] = [];
    const got: Record<string, string> = {};
    const save = async () => {
      if (!batch.length) return;
      const items = batch;
      batch = [];
      await setPreview(items);
      setImages((m) => ({ ...m, ...got }));
    };
    const worker = async () => {
      while (queue.length && !state.stop) {
        const x = queue.shift()!;
        try {
          const p = await fetchPreview(x.url);
          // A site without a share picture keeps a screenshot taken before.
          batch.push({
            id: x.id,
            preview: p.image || !x.preview?.image ? p : { ...p, image: x.preview.image },
          });
          if (p.image) {
            got[x.id] = p.image;
            state.pictures++;
          }
          asked.current.add(x.id);
        } catch {
          state.failed++;
        }
        state.done++;
        setFetching({ ...state });
        if (batch.length >= 5) await save();
      }
    };
    try {
      await Promise.all([worker(), worker(), worker(), worker()]);
      if (!state.stop) await save();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      job.current = null;
      setFetching(state.stop ? null : { ...state });
      await refresh().catch(() => {});
    }
  }
  const missing = entries.filter(
    (x) => !x.preview?.image && !x.incognito && !isPrivate(x.folder),
  );
  // Tried already: the site has no share picture.
  const noPicture = missing.filter((x) => x.preview?.source === "fetch").length;

  // Opens the page in a tab for a moment and takes a screenshot of it: for
  // sites without a share picture, or that need the user signed in.
  async function screenshot(x: Entry) {
    const ok = await chrome.permissions
      .request({ origins: PREVIEW_ORIGINS })
      .catch(() => false);
    if (!ok) {
      setError("需要允許讀取網站，才能擷取網頁畫面");
      return;
    }
    setError("");
    setNotice(t("正在開啟網頁擷取畫面…"));
    const self = await chrome.tabs.getCurrent();
    let tab: chrome.tabs.Tab | undefined;
    try {
      tab = await chrome.tabs.create({
        url: x.url,
        active: true,
        ...(self?.windowId !== undefined && { windowId: self.windowId }),
      });
      for (let i = 0; i < 150; i++) {
        const now = await chrome.tabs.get(tab.id!);
        if (now.status === "complete") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      // Let pictures and fonts settle.
      await new Promise((r) => setTimeout(r, 1500));
      const shot = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: "jpeg",
        quality: 85,
      });
      let meta: PageMeta = {};
      try {
        const [r] = await chrome.scripting.executeScript({
          target: { tabId: tab.id! },
          func: readPageMeta as () => PageMeta,
        });
        meta = (r?.result as PageMeta) || {};
      } catch {}
      const image = await thumbnail(await (await fetch(shot)).blob(), "top");
      const p = x.preview;
      await setPreview([
        {
          id: x.id,
          preview: {
            title: meta.title || p?.title,
            description: meta.description || p?.description,
            site: meta.site || p?.site,
            icon: (await localIcon(x.url)) || p?.icon,
            image,
            source: "page",
            at: Date.now(),
          },
        },
      ]);
      asked.current.add(x.id);
      setImages((m) => ({ ...m, [x.id]: image }));
      setNotice(t("已擷取「{title}」的畫面縮圖。", { title: x.title }));
    } catch (e) {
      setNotice("");
      setError(
        t("無法擷取這個網頁的畫面：{reason}", {
          reason: tError((e as Error).message),
        }),
      );
    } finally {
      if (tab?.id !== undefined) await chrome.tabs.remove(tab.id).catch(() => {});
      if (self?.id !== undefined)
        await chrome.tabs.update(self.id, { active: true }).catch(() => {});
      await refresh().catch(() => {});
    }
  }

  if (!status) return <div className="pvLoading">{t("正在讀取…")}</div>;
  if (!status.unlocked)
    return (
      <div className="pvLocked">
        <form
          className="pvLockCard"
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            setError("");
            rpc("UNLOCK", { password })
              .then(async () => {
                setPassword("");
                await refresh();
              })
              .catch((e) => setError(e.message))
              .finally(() => setBusy(false));
          }}
        >
          <img src="icons/128.png" alt="" width="64" height="64" />
          <h1>{t("書籤卡片預覽")}</h1>
          <p>
            {status.exists
              ? t("保險庫已上鎖。輸入主密碼以開啟你的書籤。")
              : t("請先在工具列浮框建立保險庫。")}
          </p>
          {status.exists && (
            <>
              <input
                type="password"
                autoFocus
                autoComplete="current-password"
                aria-label={t("主密碼")}
                placeholder={t("輸入主密碼")}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
              <button className="primary" disabled={busy}>
                {busy ? t("處理中…") : t("解鎖保險庫 →")}
              </button>
            </>
          )}
          {error && <p className="note">{tError(error)}</p>}
        </form>
      </div>
    );

  return (
    <div className="pvPage" onClick={() => setMenu(null)}>
      <header className="pvHeader">
        <div className="pvBrand">
          <img src="icons/48.png" alt="" width="28" height="28" />
          <h1>{t("書籤卡片預覽")}</h1>
        </div>
        <input
          className="pvSearch"
          type="search"
          autoFocus
          aria-label={t("搜尋書籤")}
          placeholder={t("搜尋名稱、網址、描述、標籤或備註")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label={t("資料夾")}
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
        >
          <option value={ALL}>{t("全部書籤")}</option>
          {folders.map((f) => (
            <option key={f} value={f}>
              {pathLabel(f).replace(PRIVATE_FOLDER, t(PRIVATE_FOLDER))}
            </option>
          ))}
        </select>
        <select
          aria-label={t("排序")}
          value={sort}
          onChange={(e) => setSort(e.target.value as typeof sort)}
        >
          <option value="new">{t("最近更新")}</option>
          <option value="name">{t("依名稱")}</option>
          <option value="site">{t("依網站")}</option>
        </select>
        <button
          className={showSettings ? "pvTool on" : "pvTool"}
          aria-expanded={showSettings}
          onClick={(e) => {
            e.stopPropagation();
            setShowSettings(!showSettings);
          }}
        >
          {t("預覽設定")}
        </button>
      </header>
      {showSettings && (
        <section className="pvPanel" onClick={(e) => e.stopPropagation()}>
          <h2>{t("收藏網頁時保存預覽")}</h2>
          <PreviewSettings />
        </section>
      )}
      {fetching ? (
        <div className="pvBar" role="status">
          <span>
            {fetching.done < fetching.total && job.current
              ? t("正在下載預覽 {done}／{total}", {
                  done: fetching.done,
                  total: fetching.total,
                })
              : t(
                  "已完成：{pictures} 個有縮圖，{text} 個網站沒有提供分享圖（只更新標題與描述），{failed} 個無法連線",
                  {
                    pictures: fetching.pictures,
                    text: fetching.done - fetching.failed - fetching.pictures,
                    failed: fetching.failed,
                  },
                )}
          </span>
          <progress max={fetching.total} value={fetching.done} />
          {job.current ? (
            <button onClick={() => job.current && (job.current.stop = true)}>
              {t("停止")}
            </button>
          ) : (
            <button onClick={() => setFetching(null)}>{t("關閉")}</button>
          )}
        </div>
      ) : asking ? (
        <div className="pvBar pvAsk" role="dialog" aria-label={t("補抓預覽")}>
          <p>
            {t(
              "會連線到 {count} 個書籤網址，下載網頁與分享圖來製作預覽（不帶 Cookie、不送出來源網址），結果和書籤一起加密保存。Chrome 會詢問是否允許讀取所有網站，可隨時在預覽設定撤銷。無痕專用的書籤不會下載。",
              { count: missing.length },
            )}
          </p>
          <button
            className="primary"
            onClick={() => {
              setAsking(false);
              void fetchMany(missing);
            }}
          >
            {t("開始下載")}
          </button>
          <button onClick={() => setAsking(false)}>{t("取消")}</button>
        </div>
      ) : (
        missing.length > 0 && (
          <div className="pvBar">
            <span>
              {t("{count} 個書籤還沒有預覽圖。", { count: missing.length })}
              {noPicture > 0 &&
                " " +
                  t(
                    "其中 {count} 個網站沒有提供分享圖，可在卡片的「⋯」選單用「開啟網頁擷取畫面」。",
                    { count: noPicture },
                  )}
            </span>
            <button onClick={() => setAsking(true)}>{t("補抓預覽…")}</button>
          </div>
        )
      )}
      {notice && (
        <p className="pvNotice" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="pvError" role="alert">
          {tError(error)}
        </p>
      )}
      <main className="pvMain">
        <div className="pvCount">
          {query || folder
            ? t("搜尋結果 ·") + " " + shown.length
            : t("{count} 個私人書籤", { count: shown.length })}
        </div>
        <div className="pvGrid">
          {shown.slice(0, limit).map((x) => (
            <PreviewCard
              key={x.id}
              x={x}
              image={images[x.id]}
              icon={faviconSrc(x.url)}
              onOpen={() => void open(x)}
              cardRef={cardRef(x)}
              moreLabel={t("更多操作：{title}", { title: x.title })}
              onMore={() => setMenu(menu === x.id ? null : x.id)}
            >
              {menu === x.id && (
                <div className="pvMenu" onClick={(e) => e.stopPropagation()}>
                  <button
                    onClick={() => {
                      setMenu(null);
                      void fetchMany([x]);
                    }}
                  >
                    {t("從網站更新預覽")}
                  </button>
                  {!x.incognito && !isPrivate(x.folder) && (
                    <button
                      onClick={() => {
                        setMenu(null);
                        void screenshot(x);
                      }}
                    >
                      {t("開啟網頁擷取畫面")}
                    </button>
                  )}
                  {x.preview && (
                    <button
                      onClick={() => {
                        setMenu(null);
                        void setPreview([{ id: x.id, preview: null }])
                          .then(() => {
                            setImages((m) => {
                              const n = { ...m };
                              delete n[x.id];
                              return n;
                            });
                            return refresh();
                          })
                          .catch((e) => setError(e.message));
                      }}
                    >
                      {t("移除預覽")}
                    </button>
                  )}
                </div>
              )}
            </PreviewCard>
          ))}
        </div>
        {shown.length > limit && (
          <div className="pvMoreCards" key={limit} ref={sentinel}>
            <button onClick={() => setLimit((n) => n + BATCH)}>
              {t("載入更多（還有 {count} 個）", { count: shown.length - limit })}
            </button>
          </div>
        )}
        {!shown.length && (
          <div className="pvEmpty">
            <p>{query ? t("沒有符合的書籤") : t("還沒有私人書籤")}</p>
            <small>
              {query ? t("試試其他關鍵字") : t("按上方「收藏目前網頁」開始收藏。")}
            </small>
          </div>
        )}
      </main>
    </div>
  );
}
