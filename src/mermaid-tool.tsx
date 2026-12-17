// Quick Mermaid diagrams for notes (extension notebook and phone): pick a
// starting template, edit the text, see the diagram as you type, then put it
// in the note as a picture (its Mermaid text is kept with the picture, so it
// can be edited again) or as a ```mermaid block for the Markdown preview.
// Everything is drawn on the device; nothing is sent anywhere.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { lang, t } from "./i18n";
import { diagramPicture, mermaidError, renderMermaid } from "./md-preview";
import "./mermaid-tool.css";

/** Longest Mermaid text kept with a diagram picture. */
export const MERMAID_MAX = 20_000;

type Template = { id: string; label: string; zh: string; en: string };

export const MERMAID_TEMPLATES: Template[] = [
  {
    id: "flowchart",
    label: "流程圖",
    zh: `flowchart TD
    A[開始] --> B{條件成立？}
    B -->|是| C[執行動作]
    B -->|否| D[換個方法]
    C --> E[結束]
    D --> B`,
    en: `flowchart TD
    A[Start] --> B{Is it OK?}
    B -->|Yes| C[Do it]
    B -->|No| D[Try again]
    C --> E[Done]
    D --> B`,
  },
  {
    id: "sequence",
    label: "時序圖",
    zh: `sequenceDiagram
    participant 我
    participant 伺服器
    我->>伺服器: 送出請求
    伺服器-->>我: 回傳結果
    我->>我: 整理資料`,
    en: `sequenceDiagram
    participant Me
    participant Server
    Me->>Server: Send request
    Server-->>Me: Reply
    Me->>Me: Tidy up`,
  },
  {
    id: "gantt",
    label: "甘特圖",
    zh: `gantt
    title 專案時程
    dateFormat YYYY-MM-DD
    section 規劃
    需求訪談 :a1, 2026-01-05, 5d
    規格撰寫 :after a1, 4d
    section 開發
    功能實作 :b1, 2026-01-15, 10d
    測試 :after b1, 5d`,
    en: `gantt
    title Project plan
    dateFormat YYYY-MM-DD
    section Plan
    Interviews :a1, 2026-01-05, 5d
    Spec :after a1, 4d
    section Build
    Features :b1, 2026-01-15, 10d
    Testing :after b1, 5d`,
  },
  {
    id: "class",
    label: "類別圖",
    zh: `classDiagram
    class 動物 {
      +名字
      +叫()
    }
    class 狗 {
      +搖尾巴()
    }
    動物 <|-- 狗`,
    en: `classDiagram
    class Animal {
      +name
      +speak()
    }
    class Dog {
      +wagTail()
    }
    Animal <|-- Dog`,
  },
  {
    id: "state",
    label: "狀態圖",
    zh: `stateDiagram-v2
    [*] --> 草稿
    草稿 --> 審核中: 送出
    審核中 --> 已發佈: 通過
    審核中 --> 草稿: 退回
    已發佈 --> [*]`,
    en: `stateDiagram-v2
    [*] --> Draft
    Draft --> Review: Submit
    Review --> Published: Approve
    Review --> Draft: Reject
    Published --> [*]`,
  },
  {
    id: "er",
    label: "關聯圖",
    zh: `erDiagram
    客戶 ||--o{ 訂單 : 下單
    訂單 ||--|{ 品項 : 包含
    商品 ||--o{ 品項 : 出現在`,
    en: `erDiagram
    CUSTOMER ||--o{ ORDER : places
    ORDER ||--|{ LINE_ITEM : contains
    PRODUCT ||--o{ LINE_ITEM : "appears in"`,
  },
  {
    id: "pie",
    label: "圓餅圖",
    zh: `pie title 每月支出
    "房租" : 45
    "餐費" : 25
    "交通" : 10
    "其他" : 20`,
    en: `pie title Monthly spending
    "Rent" : 45
    "Food" : 25
    "Transport" : 10
    "Other" : 20`,
  },
  {
    id: "mindmap",
    label: "心智圖",
    zh: `mindmap
  root((主題))
    想法一
      細節 A
      細節 B
    想法二
    想法三`,
    en: `mindmap
  root((Topic))
    Idea one
      Detail A
      Detail B
    Idea two
    Idea three`,
  },
  {
    id: "timeline",
    label: "時間軸",
    zh: `timeline
    title 年度回顧
    一月 : 開始新專案
    四月 : 第一版上線
    八月 : 手機版推出
    十二月 : 年終整理`,
    en: `timeline
    title Year in review
    January : New project
    April : First release
    August : Phone app
    December : Wrap-up`,
  },
];

export const templateText = (x: Template) =>
  lang().startsWith("zh") ? x.zh : x.en;

export type DiagramResult = { picture: Blob; width: number; source: string };

/** The diagram editor. `source` set: editing an existing diagram. */
export function MermaidDialog({
  source,
  editing = !!source,
  onPicture,
  onCode,
  onClose,
}: {
  source?: string;
  /** Updating a diagram already in the note. */
  editing?: boolean;
  onPicture: (x: DiagramResult) => Promise<void> | void;
  onCode?: (source: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(
    source ?? templateText(MERMAID_TEMPLATES[0]),
  );
  const [svg, setSvg] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const shown = useRef("");
  useEffect(() => {
    area.current?.focus({ preventScroll: true });
  }, []);
  // Redraw shortly after typing stops; keep the last good drawing meanwhile.
  useEffect(() => {
    let stale = false;
    const timer = setTimeout(async () => {
      if (!text.trim()) {
        setSvg("");
        setError("");
        return;
      }
      try {
        const out = await renderMermaid(text);
        if (stale) return;
        shown.current = text;
        setSvg(out);
        setError("");
      } catch (e) {
        if (!stale) setError(mermaidError(e));
      }
    }, 250);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [text]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [busy, onClose]);

  const ready = !!svg && !error && shown.current === text && !busy;
  async function picture() {
    if (!ready) return;
    setBusy(true);
    try {
      const { blob, width } = await diagramPicture(svg);
      await onPicture({
        picture: blob,
        width,
        source: text.slice(0, MERMAID_MAX),
      });
    } catch (e) {
      setError(t((e as Error).message));
      setBusy(false);
    }
  }

  return createPortal(
    <div
      className="mmdBackdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="mmdDialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("Mermaid 圖表")}
      >
        <div className="mmdHead">
          <strong>{editing ? t("編輯圖表") : t("Mermaid 圖表")}</strong>
          <button
            type="button"
            className="mmdClose"
            aria-label={t("關閉")}
            disabled={busy}
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <div className="mmdTemplates" role="group" aria-label={t("範本")}>
          {MERMAID_TEMPLATES.map((x) => (
            <button
              key={x.id}
              type="button"
              data-template={x.id}
              aria-pressed={text === templateText(x)}
              onClick={() => {
                setText(templateText(x));
                area.current?.focus({ preventScroll: true });
              }}
            >
              {t(x.label)}
            </button>
          ))}
        </div>
        <div className="mmdBody">
          <textarea
            ref={area}
            className="mmdCode"
            aria-label={t("Mermaid 語法")}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            maxLength={MERMAID_MAX}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // Tab indents instead of leaving the box.
              if (e.key !== "Tab" || e.shiftKey) return;
              e.preventDefault();
              const el = e.currentTarget;
              el.setRangeText("  ", el.selectionStart, el.selectionEnd, "end");
              setText(el.value);
            }}
          />
          <div className="mmdPreview" aria-live="polite">
            {svg ? (
              <div
                className={"mmdSvg" + (error ? " stale" : "")}
                dangerouslySetInnerHTML={{ __html: svg }}
              />
            ) : (
              <p className="mmdEmpty">
                {t("輸入 Mermaid 語法，圖表會即時出現在這裡")}
              </p>
            )}
          </div>
        </div>
        <p className="mmdError" role="alert">
          {error && "Mermaid: " + error}
        </p>
        <div className="mmdFoot">
          <a
            className="mmdHelp"
            href="https://mermaid.js.org/intro/syntax-reference.html"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("語法說明")}
          </a>
          <span className="mmdSpacer" />
          {onCode && !editing && (
            <button
              type="button"
              className="mmdSecondary"
              disabled={!text.trim() || busy}
              title={t("插入 ```mermaid 文字，可在 Markdown 預覽中看到圖表")}
              onClick={() => onCode(text.slice(0, MERMAID_MAX))}
            >
              {t("插入語法")}
            </button>
          )}
          <button
            type="button"
            className="mmdPrimary"
            disabled={!ready}
            onClick={() => void picture()}
          >
            {busy ? t("處理中…") : editing ? t("更新圖表") : t("插入圖表")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Picture of a diagram, as notebook image data with its Mermaid text. */
export async function diagramImage(
  x: DiagramResult,
  importImage: (b: Blob) => Promise<import("./crypto").MemoImage>,
) {
  return { ...(await importImage(x.picture)), mermaid: x.source };
}

/** Shown width (page units) for a new diagram picture. */
export const diagramWidth = (x: DiagramResult) =>
  Math.max(32, Math.min(720, x.width));

/** A ```mermaid block as plain text lines, for the Markdown preview. */
export const mermaidBlock = (source: string) =>
  "```mermaid\n" + source.replace(/\s+$/, "") + "\n```";
