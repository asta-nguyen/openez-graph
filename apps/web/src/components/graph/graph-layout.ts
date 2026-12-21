import {
  forceSimulation,
  forceManyBody,
  forceLink,
  forceCenter,
  forceCollide,
  forceX,
  forceY,
  type SimulationNodeDatum,
} from "d3-force";

/** Above this many nodes the layout drops the O(n log n) forces to stay responsive. */
export const LARGE_GRAPH_NODES = 5000;

export interface LayoutNodeInput {
  degree: number;
  r: number;
}

export interface LayoutLinkInput {
  /** Index into the node list. */
  source: number;
  /** Index into the node list. */
  target: number;
}

export interface LayoutController {
  /** x, y pairs in node order, updated by `step`. */
  readonly positions: Float32Array;
  readonly alpha: number;
  /** True once the layout has settled and no node is being dragged. */
  readonly done: boolean;
  /** Runs layout ticks for up to `budgetMs` (at least one tick unless done). */
  step(budgetMs: number): void;
  dragStart(index: number, x: number, y: number): void;
  drag(index: number, x: number, y: number): void;
  dragEnd(index: number): void;
}

interface LayoutNode extends SimulationNodeDatum {
  degree: number;
  r: number;
}

interface LayoutLink {
  source: LayoutNode;
  target: LayoutNode;
}

/**
 * The force layout used by the graph page, independent of where it runs: the page drives it
 * from a Web Worker (graph-layout.worker.ts) and falls back to the main thread when workers
 * are unavailable.
 */
export function createLayout(
  inputNodes: LayoutNodeInput[],
  inputLinks: LayoutLinkInput[],
  width: number,
  height: number,
): LayoutController {
  const nodes: LayoutNode[] = inputNodes.map((n) => ({ degree: n.degree, r: n.r }));
  const links: LayoutLink[] = [];
  for (const link of inputLinks) {
    const source = nodes[link.source];
    const target = nodes[link.target];
    if (source && target) links.push({ source, target });
  }

  const large = nodes.length > LARGE_GRAPH_NODES;
  const sim = forceSimulation<LayoutNode>(nodes)
    .force(
      "link",
      forceLink<LayoutNode, LayoutLink>(links)
        .distance((d) => 30 + 60 / Math.max(1, d.source.degree + d.target.degree))
        .strength(large ? 0.08 : 0.3),
    )
    .force("charge", large ? null : forceManyBody<LayoutNode>().strength((d) => -30 - d.degree * 2))
    .force("center", forceCenter(width / 2, height / 2))
    .force("x", large ? null : forceX(width / 2).strength(0.04))
    .force("y", large ? null : forceY(height / 2).strength(0.04))
    .force("collide", large ? null : forceCollide<LayoutNode>().radius((d) => d.r + 4))
    .alphaDecay(large ? 0.08 : 0.02)
    .stop();

  const positions = new Float32Array(nodes.length * 2);
  const write = () => {
    for (let i = 0; i < nodes.length; i++) {
      positions[i * 2] = nodes[i]!.x ?? 0;
      positions[i * 2 + 1] = nodes[i]!.y ?? 0;
    }
  };
  write();

  let dragging = 0;
  const isDone = () => dragging === 0 && sim.alpha() < sim.alphaMin();

  return {
    positions,
    get alpha() {
      return sim.alpha();
    },
    get done() {
      return isDone();
    },
    step(budgetMs) {
      if (isDone()) return;
      const start = performance.now();
      do {
        sim.tick();
      } while (!isDone() && performance.now() - start < budgetMs);
      write();
    },
    dragStart(index, x, y) {
      const node = nodes[index];
      if (!node) return;
      dragging++;
      node.fx = x;
      node.fy = y;
      sim.alphaTarget(0.3);
    },
    drag(index, x, y) {
      const node = nodes[index];
      if (!node) return;
      node.fx = x;
      node.fy = y;
    },
    dragEnd(index) {
      const node = nodes[index];
      if (!node) return;
      dragging = Math.max(0, dragging - 1);
      node.fx = null;
      node.fy = null;
      if (dragging === 0) sim.alphaTarget(0);
    },
  };
}
