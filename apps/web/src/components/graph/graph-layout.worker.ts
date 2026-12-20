/// Runs the graph page's force layout off the main thread, so a large graph doesn't freeze
/// the page while it settles. Protocol: see LayoutRequest / LayoutResponse.
import { createLayout, type LayoutController } from "./graph-layout";
import type { LayoutRequest, LayoutResponse } from "./graph-layout-protocol";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<LayoutRequest>) => void) | null;
  postMessage(message: LayoutResponse, transfer: Transferable[]): void;
};

/** Time spent ticking before positions are posted back, about one frame. */
const STEP_BUDGET_MS = 12;

let layout: LayoutController | null = null;
let generation = 0;
let running = false;

function post(): void {
  if (!layout) return;
  const positions = layout.positions.slice();
  scope.postMessage(
    { type: "tick", generation, positions, alpha: layout.alpha, done: layout.done },
    [positions.buffer],
  );
}

function loop(): void {
  if (!layout) {
    running = false;
    return;
  }
  layout.step(STEP_BUDGET_MS);
  post();
  if (layout.done) {
    running = false;
    return;
  }
  setTimeout(loop, 0);
}

function ensureRunning(): void {
  if (running) return;
  running = true;
  setTimeout(loop, 0);
}

scope.onmessage = (event) => {
  const message = event.data;
  switch (message.type) {
    case "init":
      generation = message.generation;
      layout = createLayout(message.nodes, message.links, message.width, message.height);
      ensureRunning();
      break;
    case "dragstart":
      if (message.generation !== generation) return;
      layout?.dragStart(message.index, message.x, message.y);
      ensureRunning();
      break;
    case "drag":
      if (message.generation !== generation) return;
      layout?.drag(message.index, message.x, message.y);
      break;
    case "dragend":
      if (message.generation !== generation) return;
      layout?.dragEnd(message.index);
      break;
    case "stop":
      layout = null;
      break;
  }
};
