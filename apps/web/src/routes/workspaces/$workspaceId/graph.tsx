import { createFileRoute, Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { GraphClient } from "../../../components/graph/GraphClient";
import { GraphPageFrame } from "../../../components/graph/GraphPageFrame";
import { StatusBadge } from "../../../components/status-badge";
import {
  workspaceQueryOptions,
  workspaceGraphQueryOptions,
  workspaceGraphFocusQueryOptions,
} from "../../../lib/queries";
import type { WorkspaceGraphView } from "../../../lib/api";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from "@openez-graph/ui";
import { ChevronLeft, Loader2, X } from "lucide-react";

// Defaults (files view, depth 1) stay out of the URL.
interface GraphSearch {
  view?: "full";
  focus?: string;
  depth?: 2;
}

export const Route = createFileRoute("/workspaces/$workspaceId/graph")({
  validateSearch: (search: Record<string, unknown>): GraphSearch => ({
    view: search.view === "full" ? "full" : undefined,
    focus: typeof search.focus === "string" && search.focus.trim() ? search.focus : undefined,
    depth: search.depth === 2 || search.depth === "2" ? 2 : undefined,
  }),
  loaderDeps: ({ search }) => search,
  loader: async ({ context, params, deps }) => {
    await Promise.all([
      context.queryClient.ensureQueryData(workspaceQueryOptions(params.workspaceId)),
      context.queryClient.ensureQueryData(
        deps.focus
          ? workspaceGraphFocusQueryOptions(params.workspaceId, deps.focus, deps.depth ?? 1)
          : workspaceGraphQueryOptions(params.workspaceId, deps.view ?? "files"),
      ),
    ]);
  },
  component: WorkspaceGraphPage,
});

function WorkspaceGraphPage() {
  const { workspaceId } = useParams({ from: "/workspaces/$workspaceId/graph" });
  const search = useSearch({ from: "/workspaces/$workspaceId/graph" });
  const view: WorkspaceGraphView = search.view ?? "files";
  const focus = search.focus;
  const depth: 1 | 2 = search.depth ?? 1;
  const navigate = useNavigate({ from: "/workspaces/$workspaceId/graph" });
  const { data: workspaceResult } = useQuery(workspaceQueryOptions(workspaceId));
  const { data: graphData, isFetching } = useQuery(
    focus
      ? workspaceGraphFocusQueryOptions(workspaceId, focus, depth)
      : workspaceGraphQueryOptions(workspaceId, view),
  );

  const viewParam = view === "full" ? "full" : undefined;
  const setView = (next: WorkspaceGraphView) =>
    navigate({ search: { view: next === "full" ? "full" : undefined } });
  const focusOn = (node: string) =>
    navigate({ search: { view: viewParam, focus: node, depth: search.depth } });
  const setDepth = (next: 1 | 2) =>
    navigate({ search: { view: viewParam, focus, depth: next === 2 ? 2 : undefined } });
  const clearFocus = () => navigate({ search: { view: viewParam } });

  if (!workspaceResult?.ok) {
    return (
      <div className="page">
        <Card className="border-destructive">
          <CardContent className="flex flex-col items-center justify-center py-16">
            <h2 className="text-lg font-medium mb-2">Registry unavailable</h2>
          </CardContent>
        </Card>
      </div>
    );
  }

  const workspace = workspaceResult.data;
  if (!workspace) {
    return (
      <div className="page">
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-16">
            <h2 className="text-lg font-medium mb-2">Not Found</h2>
          </CardContent>
        </Card>
      </div>
    );
  }

  const hasGraphData = !!graphData && graphData.nodes.length > 0;
  const focusLabel =
    graphData?.nodes.find((n) => n.id === graphData.focus?.seedIds[0])?.label ?? focus;

  return (
    <GraphPageFrame>
      <div className="z-20 border-b border-white/10 bg-[#202020]/95 backdrop-blur-xl">
        <div className="flex items-center justify-between gap-4 px-3 py-2">
          <div className="flex min-w-0 items-center gap-4">
            <Link to="/workspaces/$workspaceId" params={{ workspaceId }}>
              <Button variant="ghost" size="icon">
                <ChevronLeft className="h-4 w-4" />
              </Button>
            </Link>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-semibold">Graph view</h1>
                <Badge variant="outline">{workspace.name}</Badge>
                {isFetching && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {graphData ? (
                  <>
                    {graphData.displayedNodes.toLocaleString()} nodes ·{" "}
                    {graphData.displayedEdges.toLocaleString()} edges
                    {graphData.view === "files" && <> · files and imports</>}
                  </>
                ) : (
                  <>No graph data</>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {focus ? (
              <>
                <div className="flex min-w-0 items-center gap-1 rounded-md border border-white/10 px-2 py-1 text-xs">
                  <span className="text-muted-foreground">Focus:</span>
                  <span className="max-w-[24rem] truncate font-mono" title={focusLabel}>
                    {focusLabel}
                  </span>
                  <button
                    type="button"
                    aria-label="Leave focus view"
                    onClick={clearFocus}
                    className="ml-1 text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <SegmentedControl
                  label="Neighbour depth"
                  value={String(depth)}
                  options={[
                    { value: "1", label: "1 hop" },
                    { value: "2", label: "2 hops" },
                  ]}
                  onChange={(value) => setDepth(value === "2" ? 2 : 1)}
                />
              </>
            ) : (
              <SegmentedControl
                label="Graph view"
                value={view}
                options={[
                  { value: "files", label: "Files" },
                  { value: "full", label: "Full graph" },
                ]}
                onChange={(value) => setView(value === "full" ? "full" : "files")}
              />
            )}
            <StatusBadge status={workspace.graphStatus} />
          </div>
        </div>
      </div>

      {!hasGraphData ? (
        <div className="flex-1 flex items-center justify-center">
          <Card className="max-w-md">
            <CardHeader>
              <CardTitle>{focus ? "No Matching Node" : "No Graph Data"}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {focus
                  ? `No file or symbol matches "${focus}".`
                  : "No graph data was found for this workspace."}
              </p>
              {focus ? (
                <Button variant="secondary" onClick={clearFocus}>
                  Back to graph
                </Button>
              ) : (
                <Link to="/workspaces/$workspaceId" params={{ workspaceId }}>
                  <Button variant="secondary">Go to Workspace</Button>
                </Link>
              )}
            </CardContent>
          </Card>
        </div>
      ) : graphData && graphData.nodes.length > 0 ? (
        <GraphClient
          key={focus ? `focus:${focus}:${depth}` : `view:${view}`}
          graphData={graphData}
          initialSelectedNodeId={graphData.focus?.seedIds[0] ?? null}
          onFocusNode={focusOn}
        />
      ) : null}
    </GraphPageFrame>
  );
}

function SegmentedControl({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex rounded-md border border-white/10 p-0.5">
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={`rounded px-2 py-0.5 text-xs transition-colors ${
            value === option.value
              ? "bg-primary text-primary-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
