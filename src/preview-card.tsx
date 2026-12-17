// Bookmark card: picture on top, then site, title, description, tags.
// Shared by the extension's preview page and the phone app.
import React from "react";
import type { Entry } from "./crypto";
import "./preview-card.css";
import { hostOf } from "./preview-search";
export { hostOf, matchesPreview } from "./preview-search";

function hue(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
const isData = (s?: string) => !!s && s.startsWith("data:image/");

export function PreviewCard({
  x,
  image,
  icon,
  href,
  onOpen,
  onMore,
  moreLabel,
  cardRef,
  children,
}: {
  x: Entry;
  /** Picture to show (data: URL); undefined while loading or without one. */
  image?: string;
  /** Site icon URL; falls back to the saved icon, then a letter. */
  icon?: string;
  href?: string;
  onOpen?: (e: React.MouseEvent) => void;
  onMore?: () => void;
  moreLabel?: string;
  cardRef?: (el: HTMLElement | null) => void;
  children?: React.ReactNode;
}) {
  const p = x.preview;
  const host = hostOf(x.url);
  const letter = (x.title.trim()[0] || host[0] || "·").toUpperCase();
  const shownIcon = icon || (isData(p?.icon) ? p!.icon : "");
  const picture = isData(image) ? image : "";
  const description = p?.description || x.notes.trim();
  const h = hue(host);
  const body = (
    <>
      <span className="pvThumb">
        {picture ? (
          <img src={picture} alt="" loading="lazy" decoding="async" />
        ) : (
          <span
            className="pvPlaceholder"
            style={{
              background: `linear-gradient(135deg, hsl(${h} 38% 86%), hsl(${(h + 40) % 360} 42% 74%))`,
            }}
          >
            {shownIcon ? (
              <img src={shownIcon} alt="" width="40" height="40" />
            ) : (
              <span>{letter}</span>
            )}
          </span>
        )}
      </span>
      <span className="pvBody">
        <span className="pvSite">
          {shownIcon ? (
            <img src={shownIcon} alt="" width="16" height="16" />
          ) : (
            <span className="pvLetter" style={{ background: `hsl(${h} 35% 45%)` }}>
              {letter}
            </span>
          )}
          <span>{p?.site || host}</span>
        </span>
        <strong className="pvTitle">{x.title}</strong>
        {description && <span className="pvDesc">{description}</span>}
        {x.tags.length > 0 && (
          <span className="pvTags">
            {x.tags.map((tag) => (
              <span key={tag}>#{tag}</span>
            ))}
          </span>
        )}
      </span>
    </>
  );
  return (
    <article className="pvCard" ref={cardRef} data-id={x.id}>
      {href ? (
        <a
          className="pvOpen"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
          title={x.url}
        >
          {body}
        </a>
      ) : (
        <button
          className="pvOpen"
          title={x.url}
          onClick={onOpen}
          onAuxClick={(e) => e.button === 1 && onOpen?.(e)}
        >
          {body}
        </button>
      )}
      {onMore && (
        <button
          className="pvMore"
          aria-label={moreLabel}
          onClick={(e) => {
            e.stopPropagation();
            onMore();
          }}
        >
          ⋯
        </button>
      )}
      {children}
    </article>
  );
}
