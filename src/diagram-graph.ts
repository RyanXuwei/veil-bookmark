// The drag-and-drop diagram: boxes and arrows the user places by hand,
// turned into a Mermaid flowchart (which draws the finished diagram). The
// boxes and their positions are kept as a comment line inside the Mermaid
// text, so the diagram opens again exactly as it was arranged.

export type Shape =
  "box" | "round" | "diamond" | "circle" | "db" | "io" | "hex";
export type GraphNode = {
  id: string;
  shape: Shape;
  text: string;
  x: number; // centre, in canvas units
  y: number;
};
export type GraphEdge = {
  id: string;
  from: string;
  to: string;
  text: string;
  dotted?: boolean;
};
export type Graph = { nodes: GraphNode[]; edges: GraphEdge[] };

export const SHAPES: Shape[] = [
  "round",
  "box",
  "diamond",
  "circle",
  "io",
  "db",
  "hex",
];
export const SHAPE_LABELS: Record<Shape, string> = {
  round: "開始／結束",
  box: "步驟",
  diamond: "判斷",
  circle: "圓形",
  io: "輸入／輸出",
  db: "資料庫",
  hex: "準備",
};

/** Largest canvas, in canvas units (1 unit = 1 CSS px at full size). */
export const CANVAS_W = 4000;
export const CANVAS_H = 4000;
export const MAX_NODES = 80;
const TEXT_MAX = 80;
const MARK = "%% veil-graph:";

/** Rough width of a label (CJK characters are about twice as wide). */
export function textWidth(s: string) {
  let w = 0;
  for (const ch of s) w += /[\u2e80-\uffff]/.test(ch) ? 15 : 8;
  return w;
}
/** Size of a node on the canvas. */
export function nodeSize(n: Pick<GraphNode, "shape" | "text">) {
  const t = Math.max(textWidth(n.text || " "), 24);
  if (n.shape === "diamond") return { w: Math.max(110, t + 60), h: 80 };
  if (n.shape === "circle") {
    const d = Math.max(70, t + 24);
    return { w: d, h: d };
  }
  return { w: Math.max(96, t + 36), h: 46 };
}

/** Text that is safe inside a quoted Mermaid label. */
function label(s: string) {
  return (
    s
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, TEXT_MAX)
      .replace(/#/g, "#35;")
      .replace(/"/g, "#quot;")
      .replace(/</g, "#lt;")
      .replace(/>/g, "#gt;") || " "
  );
}

const OPEN: Record<Shape, [string, string]> = {
  box: ["[", "]"],
  round: ["([", "])"],
  diamond: ["{", "}"],
  circle: ["((", "))"],
  db: ["[(", ")]"],
  io: ["[/", "/]"],
  hex: ["{{", "}}"],
};

/** Mermaid flowchart for the graph (direction from how it is arranged),
 *  followed by the graph itself as a comment. */
export function toMermaid(g: Graph) {
  const nodes = g.nodes.slice(0, MAX_NODES);
  const ids = new Map(nodes.map((n, i) => [n.id, `n${i + 1}`]));
  let dir = "TD";
  if (nodes.length > 1) {
    const xs = nodes.map((n) => n.x);
    const ys = nodes.map((n) => n.y);
    const wide = Math.max(...xs) - Math.min(...xs);
    const tall = Math.max(...ys) - Math.min(...ys);
    if (wide > tall * 1.3) dir = "LR";
  }
  // Mermaid keeps the order nodes are declared in, so declare them in
  // reading order of the arrangement.
  const order = [...nodes].sort((a, b) =>
    dir === "LR" ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x,
  );
  const lines = [`flowchart ${dir}`];
  for (const n of order) {
    const [o, c] = OPEN[n.shape] || OPEN.box;
    lines.push(`  ${ids.get(n.id)}${o}"${label(n.text)}"${c}`);
  }
  for (const e of g.edges) {
    const a = ids.get(e.from);
    const b = ids.get(e.to);
    if (!a || !b) continue;
    const arrow = e.dotted ? "-.->" : "-->";
    const text = e.text.trim() ? `|"${label(e.text)}"|` : "";
    lines.push(`  ${a} ${arrow}${text} ${b}`);
  }
  return lines.join("\n") + "\n" + MARK + JSON.stringify(cleanGraph(g));
}

const num = (v: unknown, max: number) =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.max(0, Math.min(max, Math.round(v)))
    : 0;
const str = (v: unknown, max: number) =>
  typeof v === "string" ? v.slice(0, max) : "";
const idOk = (v: unknown) => typeof v === "string" && /^[\w-]{1,40}$/.test(v);

/** Valid nodes and arrows only. */
export function cleanGraph(value: unknown): Graph {
  const g = (value || {}) as Partial<Graph>;
  const nodes: GraphNode[] = [];
  const seen = new Set<string>();
  for (const n of Array.isArray(g.nodes) ? g.nodes : []) {
    if (!n || !idOk(n.id) || seen.has(n.id) || nodes.length >= MAX_NODES)
      continue;
    seen.add(n.id);
    nodes.push({
      id: n.id,
      shape: SHAPES.includes(n.shape) ? n.shape : "box",
      text: str(n.text, TEXT_MAX),
      x: num(n.x, CANVAS_W),
      y: num(n.y, CANVAS_H),
    });
  }
  const edges: GraphEdge[] = [];
  for (const e of Array.isArray(g.edges) ? g.edges : []) {
    if (
      !e ||
      !idOk(e.id) ||
      !seen.has(e.from) ||
      !seen.has(e.to) ||
      e.from === e.to ||
      edges.length >= MAX_NODES * 3
    )
      continue;
    edges.push({
      id: e.id,
      from: e.from,
      to: e.to,
      text: str(e.text, TEXT_MAX),
      ...(e.dotted ? { dotted: true } : {}),
    });
  }
  return { nodes, edges };
}

/** The graph kept in a diagram's Mermaid text, or null if it was typed. */
export function graphOf(source: string): Graph | null {
  const line = source.split("\n").find((l) => l.startsWith(MARK));
  if (!line) return null;
  try {
    return cleanGraph(JSON.parse(line.slice(MARK.length)));
  } catch {
    return null;
  }
}

let counter = 0;
export const newId = (p: string) =>
  `${p}${Date.now().toString(36)}${(counter++).toString(36)}`;

/** What a new diagram starts with: start → step → end. */
export function starterGraph(zh: boolean): Graph {
  const a = newId("n"),
    b = newId("n"),
    c = newId("n");
  return {
    nodes: [
      { id: a, shape: "round", text: zh ? "開始" : "Start", x: 260, y: 70 },
      { id: b, shape: "box", text: zh ? "步驟" : "Step", x: 260, y: 190 },
      { id: c, shape: "round", text: zh ? "結束" : "End", x: 260, y: 310 },
    ],
    edges: [
      { id: newId("e"), from: a, to: b, text: "" },
      { id: newId("e"), from: b, to: c, text: "" },
    ],
  };
}

/** Where a line from a node's centre towards (tx, ty) leaves the node. */
export function edgePoint(n: GraphNode, tx: number, ty: number) {
  const { w, h } = nodeSize(n);
  const dx = tx - n.x;
  const dy = ty - n.y;
  if (!dx && !dy) return { x: n.x, y: n.y };
  if (n.shape === "circle") {
    const r = w / 2;
    const d = Math.hypot(dx, dy);
    return { x: n.x + (dx / d) * r, y: n.y + (dy / d) * r };
  }
  if (n.shape === "diamond") {
    const t = 1 / (Math.abs(dx) / (w / 2) + Math.abs(dy) / (h / 2));
    return { x: n.x + dx * t, y: n.y + dy * t };
  }
  const t = Math.min(
    dx ? w / 2 / Math.abs(dx) : Infinity,
    dy ? h / 2 / Math.abs(dy) : Infinity,
  );
  return { x: n.x + dx * t, y: n.y + dy * t };
}
