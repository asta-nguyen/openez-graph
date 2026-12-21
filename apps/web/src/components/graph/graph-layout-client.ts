import { createLayout, type LayoutLinkInput, type LayoutNodeInput } from "./graph-layout";
import type { LayoutRequest, LayoutResponse } from "./graph-layout-protocol";

export interface LayoutTick {
  /** x, y pairs in node order. */
  positions: Float32Array;
  alpha: number;
  done: boolean;
}

export interface LayoutHandle {
  dragStart(index: number, x: number, y: number): void;
  drag(index: number, x: number, y: number): void;
  dragEnd(index: number): void;
  dispose(): void;
}

let nextGeneration = 1;

/**
 * Starts the force layout for one graph and reports positions through `onTick`. It runs in a
 * Web Worker so the page stays responsive; where a worker cannot be started it runs on the
 * main thread in frame-sized steps instead.
 */
export function startLayout(
  nodes: LayoutNodeInput[],
  links: LayoutLinkInput[],
  width: number,
  height: number,
  onTick: (tick: LayoutTick) => void,
): LayoutHandle {
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL("./graph-layout.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    worker = null;
  }
  return worker
    ? startWorkerLayout(worker, nodes, links, width, height, onTick)
    : startMainThreadLayout(nodes, links, width, height, onTick);
}

function startWorkerLayout(
  worker: Worker,
  nodes: LayoutNodeInput[],
  links: LayoutLinkInput[],
  width: number,
  height: number,
  onTick: (tick: LayoutTick) => void,
): LayoutHandle {
  const generation = nextGeneration++;
  let disposed = false;
  let fallback: LayoutHandle | null = null;
  const send = (message: LayoutRequest) => {
    if (!disposed && !fallback) worker.postMessage(message);
  };

  worker.onmessage = (event: MessageEvent<LayoutResponse>) => {
    const message = event.data;
    if (disposed || message.generation !== generation) return;
    onTick({ positions: message.positions, alpha: message.alpha, done: message.done });
  };
  // A worker script that fails to load (e.g. blocked by the browser) reports here.
  worker.onerror = (event) => {
    event.preventDefault();
    if (disposed || fallback) return;
    console.warn("Graph layout worker failed; laying out on the main thread.", event.message);
    worker.terminate();
    fallback = startMainThreadLayout(nodes, links, width, height, onTick);
  };

  send({ type: "init", generation, nodes, links, width, height });

  return {
    dragStart: (index, x, y) =>
      fallback
        ? fallback.dragStart(index, x, y)
        : send({ type: "dragstart", generation, index, x, y }),
    drag: (index, x, y) =>
      fallback ? fallback.drag(index, x, y) : send({ type: "drag", generation, index, x, y }),
    dragEnd: (index) =>
      fallback ? fallback.dragEnd(index) : send({ type: "dragend", generation, index }),
    dispose: () => {
      if (disposed) return;
      fallback?.dispose();
      disposed = true;
      worker.terminate();
    },
  };
}

function startMainThreadLayout(
  nodes: LayoutNodeInput[],
  links: LayoutLinkInput[],
  width: number,
  height: number,
  onTick: (tick: LayoutTick) => void,
): LayoutHandle {
  const layout = createLayout(nodes, links, width, height);
  let frame = 0;
  let disposed = false;

  const run = () => {
    frame = 0;
    if (disposed) return;
    layout.step(8);
    onTick({ positions: layout.positions, alpha: layout.alpha, done: layout.done });
    if (!layout.done) frame = requestAnimationFrame(run);
  };
  const ensureRunning = () => {
    if (!frame && !disposed) frame = requestAnimationFrame(run);
  };
  ensureRunning();

  return {
    dragStart: (index, x, y) => {
      layout.dragStart(index, x, y);
      ensureRunning();
    },
    drag: (index, x, y) => layout.drag(index, x, y),
    dragEnd: (index) => layout.dragEnd(index),
    dispose: () => {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
    },
  };
}
