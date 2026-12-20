import type { LayoutLinkInput, LayoutNodeInput } from "./graph-layout";

/** Messages the graph page sends to the layout worker. `generation` ties each message to the
 *  graph it was sent for, so messages about a replaced graph are ignored. */
export type LayoutRequest =
  | {
      type: "init";
      generation: number;
      nodes: LayoutNodeInput[];
      links: LayoutLinkInput[];
      width: number;
      height: number;
    }
  | { type: "dragstart"; generation: number; index: number; x: number; y: number }
  | { type: "drag"; generation: number; index: number; x: number; y: number }
  | { type: "dragend"; generation: number; index: number }
  | { type: "stop" };

/** Positions in node order as x, y pairs, posted after each batch of ticks. */
export type LayoutResponse = {
  type: "tick";
  generation: number;
  positions: Float32Array;
  alpha: number;
  done: boolean;
};
