import path from "node:path";

import { describe, expect, it } from "bun:test";

import { createLayout, LARGE_GRAPH_NODES } from "../apps/web/src/components/graph/graph-layout";
import type {
  LayoutRequest,
  LayoutResponse,
} from "../apps/web/src/components/graph/graph-layout-protocol";

// A star of `n` leaves around node 0, plus a chain through the leaves.
function graph(n: number) {
  const nodes = Array.from({ length: n + 1 }, (_, i) => ({ degree: i === 0 ? n : 3, r: 5 }));
  const links = [];
  for (let i = 1; i <= n; i++) links.push({ source: 0, target: i });
  for (let i = 1; i < n; i++) links.push({ source: i, target: i + 1 });
  return { nodes, links };
}

function allFinite(positions: Float32Array): boolean {
  return positions.every((value) => Number.isFinite(value));
}

describe("graph layout", () => {
  it("settles with finite positions spread around the centre", () => {
    const { nodes, links } = graph(40);
    const layout = createLayout(nodes, links, 800, 600);
    let guard = 0;
    while (!layout.done && guard++ < 1000) layout.step(50);

    expect(layout.done).toBe(true);
    expect(allFinite(layout.positions)).toBe(true);
    const xs = Array.from(layout.positions.filter((_, i) => i % 2 === 0));
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(50);
  });

  it("holds a dragged node where it is put and settles again after release", () => {
    const { nodes, links } = graph(10);
    const layout = createLayout(nodes, links, 800, 600);
    while (!layout.done) layout.step(50);

    layout.dragStart(3, 10, 20);
    layout.drag(3, 700, 500);
    for (let i = 0; i < 20; i++) layout.step(5);
    expect(layout.done).toBe(false);
    expect(layout.positions[6]).toBeCloseTo(700);
    expect(layout.positions[7]).toBeCloseTo(500);

    layout.dragEnd(3);
    let guard = 0;
    while (!layout.done && guard++ < 1000) layout.step(50);
    expect(layout.done).toBe(true);
  });

  it("uses the cheap force set above the large-graph threshold", () => {
    const { nodes, links } = graph(LARGE_GRAPH_NODES + 10);
    const layout = createLayout(nodes, links, 800, 600);
    let ticks = 0;
    while (!layout.done) {
      layout.step(0);
      ticks++;
    }
    // alphaDecay 0.08 settles in about 83 ticks; the small-graph decay takes about 342.
    expect(ticks).toBeLessThan(120);
    expect(allFinite(layout.positions)).toBe(true);
  });
});

describe("graph layout worker", () => {
  it("streams positions for the current graph until it settles", async () => {
    const worker = new Worker(
      path.join(import.meta.dir, "../apps/web/src/components/graph/graph-layout.worker.ts"),
    );
    const { nodes, links } = graph(30);
    const ticks: LayoutResponse[] = [];
    const settled = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("layout did not settle")), 20_000);
      worker.onmessage = (event: MessageEvent<LayoutResponse>) => {
        ticks.push(event.data);
        if (event.data.done && event.data.generation === 2) {
          clearTimeout(timer);
          resolve();
        }
      };
    });
    // A message for an older graph must be ignored once a newer one is sent.
    const send = (message: LayoutRequest) => worker.postMessage(message);
    send({ type: "init", generation: 1, nodes, links, width: 800, height: 600 });
    send({ type: "init", generation: 2, nodes, links, width: 800, height: 600 });
    send({ type: "dragstart", generation: 1, index: 0, x: 0, y: 0 });

    await settled;
    worker.terminate();

    const last = ticks.at(-1)!;
    expect(last.generation).toBe(2);
    expect(last.positions).toHaveLength(nodes.length * 2);
    expect(allFinite(last.positions)).toBe(true);
    expect(ticks.length).toBeGreaterThan(1);
  });
});
