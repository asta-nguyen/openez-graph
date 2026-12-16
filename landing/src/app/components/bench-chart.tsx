import type { ReactNode } from "react";
import { tools, type Tool } from "@/lib/benchmark-data";

// Server-rendered bar charts for the benchmark. Every bar has its value printed next to it, so
// the numbers stay readable without colour and for screen readers.

const seriesClass: Record<Tool, string> = {
  openez: "bench-bar--openez",
  codegraph: "bench-bar--codegraph",
  graphify: "bench-bar--graphify",
};

export function ToolLegend({ className = "" }: { className?: string }) {
  return (
    <ul
      className={`flex flex-wrap gap-x-5 gap-y-2 text-xs text-muted-foreground ${className}`}
      aria-label="Chart colours"
    >
      {tools.map((tool) => (
        <li key={tool.id} className="inline-flex items-center gap-2">
          <span className={`bench-swatch ${seriesClass[tool.id]}`} aria-hidden="true" />
          {tool.name}
        </li>
      ))}
    </ul>
  );
}

export type Bar = { label: string; series: Tool; value: number; display: string };

export function BarList({
  title,
  hint,
  bars,
  max,
}: {
  title: string;
  /** For example "higher is better". */
  hint?: string;
  bars: Bar[];
  /** Value of a full-width bar. Defaults to the largest value. */
  max?: number;
}) {
  const top = max ?? Math.max(...bars.map((bar) => bar.value));
  return (
    <figure className="min-w-0">
      <figcaption className="mb-2 flex items-baseline justify-between gap-3 text-xs">
        <span className="font-medium text-card-foreground">{title}</span>
        {hint ? <span className="shrink-0 text-muted-foreground">{hint}</span> : null}
      </figcaption>
      <ul className="space-y-1.5">
        {bars.map((bar) => {
          const width = top > 0 ? Math.max((bar.value / top) * 100, 1.5) : 0;
          return (
            <li
              key={bar.label}
              className="grid grid-cols-[6.5rem_1fr_3.75rem] items-center gap-2 text-xs sm:grid-cols-[8.5rem_1fr_4rem]"
            >
              <span className="truncate text-muted-foreground">{bar.label}</span>
              <span className="bench-track" aria-hidden="true">
                <span
                  className={`bench-bar ${seriesClass[bar.series]}`}
                  style={{ width: `${width}%` }}
                />
              </span>
              <span
                className={`text-right tabular-nums ${
                  bar.series === "openez"
                    ? "font-semibold text-foreground"
                    : "text-muted-foreground"
                }`}
              >
                {bar.display}
              </span>
            </li>
          );
        })}
      </ul>
    </figure>
  );
}

export function StatCard({
  value,
  label,
  detail,
  tone = "win",
}: {
  value: string;
  label: string;
  detail: ReactNode;
  /** "tradeoff" marks a number where OpenEZ does worse. */
  tone?: "win" | "tradeoff";
}) {
  return (
    <div
      className={`rounded-xl border bg-card p-5 ${tone === "tradeoff" ? "bench-card--tradeoff" : ""}`}
    >
      <p
        className={`font-display text-3xl font-black tracking-tight tabular-nums ${
          tone === "tradeoff" ? "text-amber-300" : "text-primary"
        }`}
      >
        {value}
      </p>
      <p className="mt-1 text-sm font-semibold">{label}</p>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{detail}</p>
    </div>
  );
}
