import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanGraph,
  edgePoint,
  graphOf,
  starterGraph,
  toMermaid,
  type Graph,
} from "../src/diagram-graph";

const g: Graph = {
  nodes: [
    { id: "a", shape: "round", text: "開始", x: 500, y: 100 },
    { id: "b", shape: "diamond", text: 'OK "yes"? <b>', x: 500, y: 300 },
    { id: "c", shape: "db", text: "#1 資料", x: 700, y: 500 },
  ],
  edges: [
    { id: "e1", from: "a", to: "b", text: "" },
    { id: "e2", from: "b", to: "c", text: "是", dotted: true },
  ],
};

test("graph becomes a Mermaid flowchart with escaped labels", () => {
  const code = toMermaid(g);
  const lines = code.split("\n");
  assert.equal(lines[0], "flowchart TD");
  assert(lines.includes('  n1(["開始"])'));
  assert(lines.includes('  n2{"OK #quot;yes#quot;? #lt;b#gt;"}'));
  assert(lines.includes('  n3[("#35;1 資料")]'));
  assert(lines.includes("  n1 --> n2"));
  assert(lines.includes('  n2 -.->|"是"| n3'));
  assert(
    !lines
      .filter((l) => !l.startsWith("%%"))
      .join("\n")
      .includes("<b>"),
  );
});

test("wide arrangements read left to right", () => {
  const wide = {
    ...g,
    nodes: g.nodes.map((n, i) => ({ ...n, x: 100 + i * 300, y: 300 })),
  };
  assert.equal(toMermaid(wide).split("\n")[0], "flowchart LR");
});

test("the graph comes back from the Mermaid text, typed text has none", () => {
  assert.deepEqual(graphOf(toMermaid(g)), g);
  assert.equal(graphOf("flowchart TD\n A --> B"), null);
  assert.equal(graphOf("%% veil-graph:{broken"), null);
});

test("cleanGraph drops bad nodes and dangling arrows", () => {
  const out = cleanGraph({
    nodes: [
      { id: "a", shape: "box", text: "x", x: 5, y: 9e9 },
      { id: "a", shape: "box", text: "dup", x: 1, y: 1 },
      { id: "bad id!", shape: "box", text: "x", x: 1, y: 1 },
      { id: "b", shape: "weird", text: 7, x: "1", y: 1 },
    ],
    edges: [
      { id: "e", from: "a", to: "b", text: "t" },
      { id: "f", from: "a", to: "zz", text: "" },
      { id: "g", from: "a", to: "a", text: "" },
    ],
  });
  assert.deepEqual(
    out.nodes.map((n) => n.id),
    ["a", "b"],
  );
  assert.equal(out.nodes[0].y, 4000);
  assert.equal(out.nodes[1].shape, "box");
  assert.equal(out.nodes[1].text, "");
  assert.deepEqual(
    out.edges.map((e) => e.id),
    ["e"],
  );
});

test("starter graph and edge points", () => {
  const s = starterGraph(true);
  assert.equal(s.nodes.length, 3);
  assert.equal(s.edges.length, 2);
  const p = edgePoint(g.nodes[0], 500, 400);
  assert.equal(p.x, 500);
  assert(p.y > 100 && p.y < 130);
});
