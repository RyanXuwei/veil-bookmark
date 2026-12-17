// Drag-and-drop diagram editor for notes (extension notebook and phone).
// Shapes are dragged (or tapped) from the palette onto the canvas, moved by
// dragging, and joined by dragging from a shape's ● handle to another shape.
// The finished diagram is drawn by Mermaid and put in the note as a picture
// that can be moved and resized; the Mermaid text is kept hidden beside it.
// Diagrams typed as Mermaid text (1.24.0, or "Edit as text") open in the
// text editor instead. Everything is drawn on the device.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { lang, t } from "./i18n";
import { diagramPicture, mermaidError, renderMermaid } from "./md-preview";
import {
  CANVAS_H,
  CANVAS_W,
  edgePoint,
  graphOf,
  MAX_NODES,
  newId,
  nodeSize,
  SHAPE_LABELS,
  SHAPES,
  starterGraph,
  toMermaid,
  type Graph,
  type GraphNode,
  type Shape,
} from "./diagram-graph";
import { MERMAID_MAX, MermaidDialog, type DiagramResult } from "./mermaid-tool";
import "./mermaid-tool.css";

type Pick = { kind: "node" | "edge"; id: string } | null;

/** The outline of a shape centred on (0, 0). */
function ShapePath({ shape, w, h }: { shape: Shape; w: number; h: number }) {
  const x = -w / 2,
    y = -h / 2;
  switch (shape) {
    case "round":
      return <rect x={x} y={y} width={w} height={h} rx={h / 2} />;
    case "diamond":
      return <path d={`M0 ${y}L${-x} 0L0 ${-y}L${x} 0Z`} />;
    case "circle":
      return <circle r={w / 2} />;
    case "io":
      return <path d={`M${x + 12} ${y}H${-x}L${-x - 12} ${-y}H${x}Z`} />;
    case "hex": {
      const k = Math.min(14, w / 4);
      return (
        <path
          d={`M${x + k} ${y}H${-x - k}L${-x} 0L${-x - k} ${-y}H${x + k}L${x} 0Z`}
        />
      );
    }
    case "db":
      return (
        <>
          <path
            d={`M${x} ${y + 6}A${w / 2} 6 0 0 1 ${-x} ${y + 6}V${-y - 6}A${w / 2} 6 0 0 1 ${x} ${-y - 6}Z`}
          />
          <path d={`M${x} ${y + 6}A${w / 2} 6 0 0 0 ${-x} ${y + 6}`} />
        </>
      );
    default:
      return <rect x={x} y={y} width={w} height={h} rx={3} />;
  }
}

function ShapeIcon({ shape }: { shape: Shape }) {
  const size =
    shape === "circle"
      ? { w: 22, h: 22 }
      : shape === "diamond"
        ? { w: 30, h: 22 }
        : { w: 30, h: 18 };
  return (
    <svg className="dgIcon" viewBox="-17 -13 34 26" aria-hidden="true">
      <ShapePath shape={shape} {...size} />
    </svg>
  );
}

/** Opens the editor that fits the diagram: drag-and-drop, or Mermaid text. */
export function DiagramDialog({
  source,
  onPicture,
  onClose,
}: {
  source?: string;
  onPicture: (x: DiagramResult) => Promise<void> | void;
  onClose: () => void;
}) {
  const kept = useMemo(() => (source ? graphOf(source) : null), [source]);
  const [text, setText] = useState<string | null>(
    source && !kept ? source : null,
  );
  if (text !== null)
    return (
      <MermaidDialog
        source={text}
        editing={!!source}
        onPicture={onPicture}
        onClose={onClose}
      />
    );
  return (
    <Builder
      initial={kept}
      editing={!!source}
      onPicture={onPicture}
      onClose={onClose}
      onText={(code) => setText(code)}
    />
  );
}

function Builder({
  initial,
  editing,
  onPicture,
  onClose,
  onText,
}: {
  initial: Graph | null;
  editing: boolean;
  onPicture: (x: DiagramResult) => Promise<void> | void;
  onClose: () => void;
  onText: (code: string) => void;
}) {
  const zh = lang().startsWith("zh");
  const [graph, setGraph] = useState<Graph>(() => initial || starterGraph(zh));
  const g = useRef(graph);
  g.current = graph;
  const history = useRef<Graph[]>([]);
  const [pick, setPick] = useState<Pick>(null);
  const [linkFrom, setLinkFrom] = useState<string | null>(null);
  const [drag, setDrag] = useState<{
    x: number;
    y: number;
    from: string;
  } | null>(null);
  const [ghost, setGhost] = useState<{
    shape: Shape;
    x: number;
    y: number;
  } | null>(null);
  const [svg, setSvg] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const canvas = useRef<SVGSVGElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  // The canvas is drawn 1:1 with the screen (at least 520 × 400 units, so
  // a phone shows it a little smaller) and grows to keep every shape in view.
  const [view, setView] = useState({ w: 760, h: 520 });
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const fit = () =>
      setView({
        w: Math.max(520, Math.round(el.clientWidth)),
        h: Math.max(400, Math.round(el.clientHeight)),
      });
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const vw = Math.max(
    view.w,
    ...graph.nodes.map((n) => n.x + nodeSize(n).w / 2 + 20),
  );
  const vh = Math.max(
    view.h,
    ...graph.nodes.map((n) => n.y + nodeSize(n).h / 2 + 20),
  );
  const textBox = useRef<HTMLInputElement>(null);
  const code = useMemo(() => toMermaid(graph), [graph]);
  const shown = useRef("");

  function commit(next: Graph) {
    history.current = [...history.current.slice(-49), g.current];
    g.current = next;
    setGraph(next);
  }
  function undo() {
    const prev = history.current.pop();
    if (!prev) return;
    g.current = prev;
    setGraph(prev);
    setPick(null);
  }
  const node = (id: string) => g.current.nodes.find((n) => n.id === id);
  const selectedNode =
    pick?.kind === "node"
      ? graph.nodes.find((n) => n.id === pick.id)
      : undefined;
  const selectedEdge =
    pick?.kind === "edge"
      ? graph.edges.find((e) => e.id === pick.id)
      : undefined;

  // Mermaid draws the finished diagram shortly after each change.
  useEffect(() => {
    let stale = false;
    const timer = setTimeout(async () => {
      if (!graph.nodes.length) {
        setSvg("");
        setError("");
        shown.current = code;
        return;
      }
      try {
        const out = await renderMermaid(code);
        if (stale) return;
        shown.current = code;
        setSvg(out);
        setError("");
      } catch (e) {
        if (!stale) setError(mermaidError(e));
      }
    }, 300);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [code, graph.nodes.length]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.matches?.("input, textarea");
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        if (linkFrom) setLinkFrom(null);
        else onClose();
      } else if (
        (e.key === "Delete" || e.key === "Backspace") &&
        !typing &&
        pick
      ) {
        e.preventDefault();
        remove();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "z" &&
        !typing
      ) {
        e.preventDefault();
        undo();
      }
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  });

  /** Screen point → canvas units. */
  function at(clientX: number, clientY: number) {
    const m = canvas.current?.getScreenCTM();
    if (!m) return { x: 0, y: 0 };
    const p = new DOMPoint(clientX, clientY).matrixTransform(m.inverse());
    return { x: p.x, y: p.y };
  }
  const clamp = (x: number, y: number) => ({
    x: Math.round(
      Math.max(
        50,
        Math.min(
          Math.min(CANVAS_W, Math.max(view.w, vw === view.w ? 0 : vw)) - 50,
          x,
        ),
      ),
    ),
    y: Math.round(
      Math.max(
        30,
        Math.min(
          Math.min(CANVAS_H, Math.max(view.h, vh === view.h ? 0 : vh)) - 30,
          y,
        ),
      ),
    ),
  });
  function nodeAt(x: number, y: number, except?: string) {
    return [...g.current.nodes].reverse().find((n) => {
      if (n.id === except) return false;
      const { w, h } = nodeSize(n);
      return Math.abs(x - n.x) <= w / 2 + 6 && Math.abs(y - n.y) <= h / 2 + 6;
    });
  }
  function addNode(shape: Shape, x?: number, y?: number) {
    if (g.current.nodes.length >= MAX_NODES) return;
    let p: { x: number; y: number };
    if (x === undefined || y === undefined) {
      // A free spot below the selected shape (or beside it), else anywhere.
      const base = selectedNode || { x: vw / 2, y: -40 };
      const free = (q: { x: number; y: number }) =>
        q.y < vh - 30 &&
        q.x > 50 &&
        q.x < vw - 50 &&
        !g.current.nodes.some(
          (m) => Math.abs(m.x - q.x) < 140 && Math.abs(m.y - q.y) < 90,
        );
      const tries = [0, 1, 2, 3, 4].flatMap((k) =>
        [0, 170, -170, 340, -340].map((dx) => ({
          x: base.x + dx,
          y: base.y + 110 + k * 100,
        })),
      );
      p = tries.find(free) || {
        x: 80 + ((g.current.nodes.length * 97) % Math.max(100, vw - 160)),
        y: 60 + ((g.current.nodes.length * 53) % Math.max(100, vh - 120)),
      };
    } else p = { x, y };
    const n: GraphNode = {
      id: newId("n"),
      shape,
      text: t(SHAPE_LABELS[shape]),
      ...clamp(p.x, p.y),
    };
    const edges = [...g.current.edges];
    // A shape added (not dropped) under the selected one is joined to it.
    if (x === undefined && selectedNode)
      edges.push({ id: newId("e"), from: selectedNode.id, to: n.id, text: "" });
    commit({ nodes: [...g.current.nodes, n], edges });
    setPick({ kind: "node", id: n.id });
  }
  function link(from: string, to: string) {
    if (from === to) return;
    if (g.current.edges.some((e) => e.from === from && e.to === to)) return;
    const e = { id: newId("e"), from, to, text: "" };
    commit({ ...g.current, edges: [...g.current.edges, e] });
    setPick({ kind: "edge", id: e.id });
  }
  function remove() {
    if (!pick) return;
    const cur = g.current;
    commit(
      pick.kind === "node"
        ? {
            nodes: cur.nodes.filter((n) => n.id !== pick.id),
            edges: cur.edges.filter(
              (e) => e.from !== pick.id && e.to !== pick.id,
            ),
          }
        : { ...cur, edges: cur.edges.filter((e) => e.id !== pick.id) },
    );
    setPick(null);
  }
  /** Change without a new undo step (typing in a label). */
  function patch(next: Graph) {
    g.current = next;
    setGraph(next);
  }

  function nodeDown(e: React.PointerEvent, n: GraphNode) {
    e.stopPropagation();
    e.preventDefault();
    if (linkFrom) {
      link(linkFrom, n.id);
      setLinkFrom(null);
      return;
    }
    setPick({ kind: "node", id: n.id });
    const target = e.currentTarget as Element;
    target.setPointerCapture(e.pointerId);
    const start = at(e.clientX, e.clientY);
    const before = g.current;
    let moved = false;
    const move = (ev: PointerEvent) => {
      const p = at(ev.clientX, ev.clientY);
      if (!moved && Math.hypot(p.x - start.x, p.y - start.y) < 4) return;
      moved = true;
      const pos = clamp(n.x + p.x - start.x, n.y + p.y - start.y);
      patch({
        ...g.current,
        nodes: g.current.nodes.map((m) =>
          m.id === n.id ? { ...m, ...pos } : m,
        ),
      });
    };
    const up = () => {
      target.removeEventListener("pointermove", move as EventListener);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
      if (moved) history.current = [...history.current.slice(-49), before];
    };
    target.addEventListener("pointermove", move as EventListener);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  }
  function handleDown(e: React.PointerEvent, n: GraphNode) {
    e.stopPropagation();
    e.preventDefault();
    const target = e.currentTarget as Element;
    target.setPointerCapture(e.pointerId);
    setDrag({ ...at(e.clientX, e.clientY), from: n.id });
    const move = (ev: PointerEvent) =>
      setDrag({ ...at(ev.clientX, ev.clientY), from: n.id });
    const up = (ev: PointerEvent) => {
      target.removeEventListener("pointermove", move as EventListener);
      target.removeEventListener("pointerup", up as EventListener);
      target.removeEventListener("pointercancel", up as EventListener);
      setDrag(null);
      const p = at(ev.clientX, ev.clientY);
      const to = nodeAt(p.x, p.y, n.id);
      if (to && ev.type === "pointerup") link(n.id, to.id);
    };
    target.addEventListener("pointermove", move as EventListener);
    target.addEventListener("pointerup", up as EventListener);
    target.addEventListener("pointercancel", up as EventListener);
  }
  function paletteDown(e: React.PointerEvent<HTMLButtonElement>, shape: Shape) {
    if (e.button !== 0) return;
    e.preventDefault();
    const button = e.currentTarget;
    button.setPointerCapture(e.pointerId);
    const sx = e.clientX,
      sy = e.clientY;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
      moved = true;
      setGhost({ shape, x: ev.clientX, y: ev.clientY });
    };
    const up = (ev: PointerEvent) => {
      button.removeEventListener("pointermove", move);
      button.removeEventListener("pointerup", up);
      button.removeEventListener("pointercancel", up);
      setGhost(null);
      if (ev.type !== "pointerup") return;
      if (!moved) return addNode(shape);
      const box = canvas.current?.getBoundingClientRect();
      if (
        box &&
        ev.clientX >= box.left &&
        ev.clientX <= box.right &&
        ev.clientY >= box.top &&
        ev.clientY <= box.bottom
      ) {
        const p = at(ev.clientX, ev.clientY);
        addNode(shape, p.x, p.y);
      }
    };
    button.addEventListener("pointermove", move);
    button.addEventListener("pointerup", up);
    button.addEventListener("pointercancel", up);
  }

  const ready =
    !!svg &&
    !error &&
    shown.current === code &&
    !busy &&
    graph.nodes.length > 0;
  async function insert() {
    if (!ready) return;
    setBusy(true);
    try {
      const { blob, width } = await diagramPicture(svg);
      await onPicture({
        picture: blob,
        width,
        source: code.slice(0, MERMAID_MAX),
      });
    } catch (e) {
      setError(t((e as Error).message));
      setBusy(false);
    }
  }

  const hint = linkFrom
    ? t("點另一個圖形來連線（Esc 取消）")
    : t(
        "拖曳左側圖形到畫布；拖曳圖形可移動；從圖形的 ● 拉到另一個圖形即可連線",
      );

  return createPortal(
    <div
      className="mmdBackdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="mmdDialog dgDialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("Mermaid 圖表")}
      >
        <div className="mmdHead">
          <strong>{editing ? t("編輯圖表") : t("Mermaid 圖表")}</strong>
          <span className="dgHeadTools">
            <button
              type="button"
              className="dgTool"
              disabled={!history.current.length}
              onClick={undo}
              aria-label={t("復原")}
              title={t("復原")}
            >
              ↶
            </button>
            <button
              type="button"
              className="dgTool dgPreviewToggle"
              aria-pressed={showPreview}
              onClick={() => setShowPreview(!showPreview)}
            >
              {t("預覽")}
            </button>
            <button
              type="button"
              className="mmdClose"
              aria-label={t("關閉")}
              disabled={busy}
              onClick={onClose}
            >
              ✕
            </button>
          </span>
        </div>
        <div className={"dgBody" + (showPreview ? " previewing" : "")}>
          <div className="dgPalette" role="group" aria-label={t("圖形")}>
            {SHAPES.map((s) => (
              <button
                key={s}
                type="button"
                className="dgShape"
                data-shape={s}
                title={t(SHAPE_LABELS[s])}
                onPointerDown={(e) => paletteDown(e, s)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    addNode(s);
                  }
                }}
              >
                <ShapeIcon shape={s} />
                <span>{t(SHAPE_LABELS[s])}</span>
              </button>
            ))}
          </div>
          <div className="dgStage" ref={stage}>
            <svg
              ref={canvas}
              className={"dgCanvas" + (linkFrom ? " linking" : "")}
              viewBox={`0 0 ${vw} ${vh}`}
              preserveAspectRatio="xMinYMin meet"
              role="img"
              aria-label={t("畫布")}
              onPointerDown={() => {
                setPick(null);
                setLinkFrom(null);
              }}
            >
              <defs>
                <marker
                  id="dgArrow"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="8"
                  markerHeight="8"
                  orient="auto-start-reverse"
                >
                  <path d="M0 0L10 5L0 10z" />
                </marker>
                <pattern
                  id="dgDots"
                  width="25"
                  height="25"
                  patternUnits="userSpaceOnUse"
                >
                  <circle cx="1" cy="1" r="1.2" />
                </pattern>
              </defs>
              <rect className="dgGrid" width={vw} height={vh} />
              {graph.edges.map((e) => {
                const a = graph.nodes.find((n) => n.id === e.from);
                const b = graph.nodes.find((n) => n.id === e.to);
                if (!a || !b) return null;
                const p = edgePoint(a, b.x, b.y);
                const q = edgePoint(b, a.x, a.y);
                const on = pick?.kind === "edge" && pick.id === e.id;
                return (
                  <g
                    key={e.id}
                    className={
                      "dgEdge" + (on ? " on" : "") + (e.dotted ? " dotted" : "")
                    }
                    data-edge={e.id}
                    onPointerDown={(ev) => {
                      ev.stopPropagation();
                      setLinkFrom(null);
                      setPick({ kind: "edge", id: e.id });
                    }}
                  >
                    <line
                      className="dgHit"
                      x1={p.x}
                      y1={p.y}
                      x2={q.x}
                      y2={q.y}
                    />
                    <line
                      x1={p.x}
                      y1={p.y}
                      x2={q.x}
                      y2={q.y}
                      markerEnd="url(#dgArrow)"
                    />
                    {e.text && (
                      <text
                        x={(p.x + q.x) / 2}
                        y={(p.y + q.y) / 2 - 6}
                        textAnchor="middle"
                      >
                        {e.text}
                      </text>
                    )}
                  </g>
                );
              })}
              {drag && node(drag.from) && (
                <line
                  className="dgDraft"
                  x1={node(drag.from)!.x}
                  y1={node(drag.from)!.y}
                  x2={drag.x}
                  y2={drag.y}
                  markerEnd="url(#dgArrow)"
                />
              )}
              {graph.nodes.map((n) => {
                const { w, h } = nodeSize(n);
                const on = pick?.kind === "node" && pick.id === n.id;
                return (
                  <g
                    key={n.id}
                    className={
                      "dgNode" +
                      (on ? " on" : "") +
                      (linkFrom === n.id ? " from" : "")
                    }
                    data-node={n.id}
                    transform={`translate(${n.x} ${n.y})`}
                    onPointerDown={(e) => nodeDown(e, n)}
                    onDoubleClick={() => {
                      setPick({ kind: "node", id: n.id });
                      setTimeout(() => textBox.current?.select(), 0);
                    }}
                  >
                    <ShapePath shape={n.shape} w={w} h={h} />
                    <text textAnchor="middle" dominantBaseline="central">
                      {n.text}
                    </text>
                    <circle
                      className="dgHandle"
                      cx={w / 2 + (n.shape === "io" ? -4 : 0)}
                      cy={0}
                      r={9}
                      onPointerDown={(e) => handleDown(e, n)}
                    >
                      <title>{t("拖曳到另一個圖形來連線")}</title>
                    </circle>
                  </g>
                );
              })}
            </svg>
            {!graph.nodes.length && (
              <p className="dgEmpty">{t("把左側的圖形拖到這裡開始畫")}</p>
            )}
          </div>
          <div className="dgSide">
            <div className="dgProps">
              {selectedNode ? (
                <>
                  <label className="dgField">
                    <span>{t("文字")}</span>
                    <input
                      key={selectedNode.id}
                      ref={textBox}
                      value={selectedNode.text}
                      maxLength={80}
                      onChange={(e) =>
                        patch({
                          ...g.current,
                          nodes: g.current.nodes.map((n) =>
                            n.id === selectedNode.id
                              ? { ...n, text: e.target.value }
                              : n,
                          ),
                        })
                      }
                      onFocus={() =>
                        (history.current = [
                          ...history.current.slice(-49),
                          g.current,
                        ])
                      }
                    />
                  </label>
                  <div className="dgShapes" role="group" aria-label={t("圖形")}>
                    {SHAPES.map((s) => (
                      <button
                        key={s}
                        type="button"
                        aria-pressed={selectedNode.shape === s}
                        title={t(SHAPE_LABELS[s])}
                        aria-label={t(SHAPE_LABELS[s])}
                        onClick={() =>
                          commit({
                            ...g.current,
                            nodes: g.current.nodes.map((n) =>
                              n.id === selectedNode.id ? { ...n, shape: s } : n,
                            ),
                          })
                        }
                      >
                        <ShapeIcon shape={s} />
                      </button>
                    ))}
                  </div>
                  <div className="dgRow">
                    <button
                      type="button"
                      onClick={() => setLinkFrom(selectedNode.id)}
                      aria-pressed={!!linkFrom}
                    >
                      {t("連到…")}
                    </button>
                    <button type="button" className="danger" onClick={remove}>
                      {t("刪除")}
                    </button>
                  </div>
                </>
              ) : selectedEdge ? (
                <>
                  <label className="dgField">
                    <span>{t("箭頭文字")}</span>
                    <input
                      key={selectedEdge.id}
                      value={selectedEdge.text}
                      maxLength={80}
                      placeholder={t("例如：是／否")}
                      onChange={(e) =>
                        patch({
                          ...g.current,
                          edges: g.current.edges.map((x) =>
                            x.id === selectedEdge.id
                              ? { ...x, text: e.target.value }
                              : x,
                          ),
                        })
                      }
                      onFocus={() =>
                        (history.current = [
                          ...history.current.slice(-49),
                          g.current,
                        ])
                      }
                    />
                  </label>
                  <div className="dgRow">
                    <button
                      type="button"
                      aria-pressed={!!selectedEdge.dotted}
                      onClick={() =>
                        commit({
                          ...g.current,
                          edges: g.current.edges.map((x) =>
                            x.id === selectedEdge.id
                              ? { ...x, dotted: !x.dotted || undefined }
                              : x,
                          ),
                        })
                      }
                    >
                      {t("虛線")}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        commit({
                          ...g.current,
                          edges: g.current.edges.map((x) =>
                            x.id === selectedEdge.id
                              ? { ...x, from: x.to, to: x.from }
                              : x,
                          ),
                        })
                      }
                    >
                      {t("反向")}
                    </button>
                    <button type="button" className="danger" onClick={remove}>
                      {t("刪除")}
                    </button>
                  </div>
                </>
              ) : (
                <p className="dgHint">{hint}</p>
              )}
              {(selectedNode || selectedEdge) && linkFrom && (
                <p className="dgHint">{hint}</p>
              )}
            </div>
            <div className="dgResult" aria-live="polite">
              <span className="dgResultTitle">{t("插入後的樣子")}</span>
              {svg ? (
                <div
                  className={"mmdSvg" + (error ? " stale" : "")}
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              ) : (
                <p className="mmdEmpty">{t("把左側的圖形拖到這裡開始畫")}</p>
              )}
            </div>
          </div>
        </div>
        <p className="mmdError" role="alert">
          {error && "Mermaid: " + error}
        </p>
        <div className="mmdFoot">
          <button
            type="button"
            className="dgLinkBtn"
            onClick={() =>
              onText(
                code
                  .split("\n")
                  .filter((l) => !l.startsWith("%% veil-graph:"))
                  .join("\n"),
              )
            }
            title={t("改用 Mermaid 語法編輯，可畫時序圖、甘特圖等其他圖表")}
          >
            {t("進階：用語法編輯")}
          </button>
          <span className="mmdSpacer" />
          <button
            type="button"
            className="mmdSecondary"
            disabled={busy}
            onClick={onClose}
          >
            {t("取消")}
          </button>
          <button
            type="button"
            className="mmdPrimary"
            disabled={!ready}
            onClick={() => void insert()}
          >
            {busy ? t("處理中…") : editing ? t("更新圖表") : t("插入圖表")}
          </button>
        </div>
      </div>
      {ghost && (
        <div className="dgGhost" style={{ left: ghost.x, top: ghost.y }}>
          <ShapeIcon shape={ghost.shape} />
        </div>
      )}
    </div>,
    document.body,
  );
}
