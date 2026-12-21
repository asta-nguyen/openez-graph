import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate, useSearch } from "@tanstack/react-router";
import { DatabaseZap, Files, Gauge, TrendingDown } from "lucide-react";
import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Label,
  Select,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@openez-graph/ui";

import { metricsQueryOptions, workspacesQueryOptions } from "../lib/queries";
import type { QueryMetrics } from "../lib/api";

export const Route = createFileRoute("/benchmark")({
  component: BenchmarkPage,
  validateSearch: (search: Record<string, unknown>): { workspaceId?: string } => ({
    workspaceId:
      typeof search.workspaceId === "string" && search.workspaceId ? search.workspaceId : undefined,
  }),
});

// Dated snapshot from BENCHMARK.md: Recall@5 / MRR, no embeddings, Graphify 0.9.103 --code-only.
const COMPARISON = [
  { corpus: "Rust + TS desktop app", suite: "Concept", openez: ".40 / .37", graphify: ".53 / .27" },
  { corpus: "", suite: "Identifiers", openez: "1.00 / 1.00", graphify: "1.00 / 1.00" },
  { corpus: "", suite: "Relations", openez: "1.00 / .94", graphify: ".50 / .16" },
  { corpus: "", suite: "Documentation", openez: ".86 / .78", graphify: "N/A" },
  {
    corpus: "Python FastAPI service",
    suite: "Concept",
    openez: ".91 / .71",
    graphify: ".45 / .31",
  },
  { corpus: "", suite: "Identifiers", openez: "1.00 / 1.00", graphify: ".80 / .80" },
  { corpus: "", suite: "Relations", openez: ".75 / .75", graphify: ".50 / .28" },
  { corpus: "", suite: "Documentation", openez: ".50 / .50", graphify: "N/A" },
  { corpus: "TS Next.js frontend", suite: "Concept", openez: ".89 / .69", graphify: ".78 / .37" },
  { corpus: "", suite: "Identifiers", openez: "1.00 / 1.00", graphify: ".89 / .89" },
  { corpus: "", suite: "Relations", openez: ".75 / .75", graphify: ".75 / .25" },
  { corpus: "", suite: "Documentation", openez: ".80 / .80", graphify: "N/A" },
];

function BenchmarkPage() {
  const { workspaceId } = useSearch({ from: "/benchmark" });
  const navigate = useNavigate({ from: "/benchmark" });
  const { data: metrics, isLoading, error } = useQuery(metricsQueryOptions(workspaceId));
  const { data: workspaces } = useQuery(workspacesQueryOptions);
  const workspaceList = workspaces?.ok ? workspaces.data : [];
  const selectedId = workspaceId ?? metrics?.workspaceId ?? "";

  // Which workspace the numbers belong to, and a way to switch: the server otherwise picks the
  // first registered workspace without saying so.
  const workspacePicker =
    workspaceList.length > 0 ? (
      <div className="flex items-center gap-2">
        <Label htmlFor="benchmark-workspace" className="text-sm text-muted-foreground">
          Workspace
        </Label>
        <Select
          id="benchmark-workspace"
          value={selectedId}
          onChange={(e) => navigate({ search: { workspaceId: e.target.value || undefined } })}
          className="w-auto min-w-48"
        >
          {!workspaceList.some((ws) => ws.id === selectedId) && (
            <option value="">Select a workspace</option>
          )}
          {workspaceList.map((ws) => (
            <option key={ws.id} value={ws.id}>
              {ws.name}
            </option>
          ))}
        </Select>
      </div>
    ) : null;

  if (isLoading)
    return (
      <div className="page">
        <p className="muted">Loading measured retrieval data...</p>
      </div>
    );
  if (error || !metrics)
    return (
      <div className="page space-y-4">
        {workspacePicker}
        <Card className="border-destructive">
          <CardHeader>
            <CardTitle>Query metrics unavailable</CardTitle>
            <CardDescription>
              {error?.message ?? "No metrics were returned."} The numbers are not shown, because
              zeros here would read as no queries or no savings.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );

  const cards = [
    {
      label: "Code queries",
      value: metrics.totalQueries.toLocaleString(),
      detail: "Recorded code_query calls",
      icon: Gauge,
    },
    {
      label: "Response tokens",
      value: metrics.totalTokensReturned.toLocaleString(),
      detail: "Serialized responses",
      icon: DatabaseZap,
    },
    {
      label: "Context avoided",
      value: metrics.totalTokensSaved.toLocaleString(),
      detail: "Evidence-based estimate",
      icon: TrendingDown,
    },
    {
      label: "Candidate files",
      value: metrics.totalFilesScanned.toLocaleString(),
      detail: "Ranked retrieval candidates",
      icon: Files,
    },
  ];

  return (
    <div className="page mx-auto w-full max-w-6xl">
      <header className="border-b pb-5">
        <Badge variant="secondary" className="mb-3">
          Live workspace telemetry
        </Badge>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1>Agent retrieval evidence</h1>
            <p className="muted mt-1">
              Measured MCP payload size and the indexed full-file context it replaces
              {metrics.workspaceName ? (
                <>
                  , for <strong className="text-foreground">{metrics.workspaceName}</strong>
                </>
              ) : null}
              .
            </p>
          </div>
          {workspacePicker}
        </div>
      </header>

      <section className="grid grid-cols-1 gap-0 overflow-hidden rounded-lg border sm:grid-cols-2 xl:grid-cols-4">
        {cards.map(({ label, value, detail, icon: Icon }, index) => (
          <div
            key={label}
            className={`min-w-0 p-5 ${index > 0 ? "border-t sm:border-l sm:border-t-0" : ""}`}
          >
            <div className="mb-4 flex items-center justify-between gap-3 text-sm text-muted-foreground">
              <span>{label}</span>
              <Icon className="h-4 w-4 text-foreground" />
            </div>
            <div className="text-2xl font-semibold tabular-nums">{value}</div>
            <div className="mt-1 text-xs text-muted-foreground">{detail}</div>
          </div>
        ))}
      </section>

      <div className="grid cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Measurement method</CardTitle>
            <CardDescription>{metrics.metricMethod}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p>
              <strong>Response tokens</strong> are counted from the complete serialized MCP
              response.
            </p>
            <p>
              <strong>Context avoided</strong> equals the tokens of the selected files, each read
              whole from disk, minus response tokens, floored at zero. Files that cannot be read
              count as zero, and a response truncated to fit its token budget records zero.
            </p>
            <p>
              <strong>Candidate files</strong> means ranked retrieval candidates; it is not a claim
              about SQLite files physically scanned.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>What this does not prove</CardTitle>
            <CardDescription>
              Token efficiency and retrieval correctness are separate checks.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm text-muted-foreground">
            <p>These numbers do not claim that an agent completed a task correctly.</p>
            <p>
              Recall and MRR must come from a dated, reproducible retrieval run; they are no longer
              hard-coded into this dashboard.
            </p>
            <p>
              Agent task completion should be compared separately against the same tasks using
              direct file reads.
            </p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>OpenEZ and Graphify</CardTitle>
          <CardDescription>
            Recall@5 / MRR, measured 2026-11-06 without embeddings. Graphify 0.9.103 ran with
            --code-only, so it made no LLM calls and indexed no documentation.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Corpus</TableHead>
                <TableHead>Questions</TableHead>
                <TableHead className="text-right">OpenEZ</TableHead>
                <TableHead className="text-right">Graphify</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {COMPARISON.map((row, index) => (
                <TableRow key={index}>
                  <TableCell className="font-medium">{row.corpus}</TableCell>
                  <TableCell>{row.suite}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.openez}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.graphify}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>
              The Python and Next.js numbers are optimistic: OpenEZ&apos;s ranking was improved
              using those questions. The desktop app&apos;s concept questions were written first and
              never tuned against, so they are the fairest row.
            </p>
            <p>
              Suites hold 4 to 15 questions, so small differences are noise. Warm query latency is
              comparable. These numbers are a snapshot and do not come from this workspace.
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Recent code queries</CardTitle>
          <CardDescription>
            Latest evidence recorded for {metrics.workspaceName ?? "this workspace"}.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {metrics.recentQueries.length === 0 ? (
            <p className="muted">No MCP query metrics recorded yet.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Query</TableHead>
                  <TableHead>Results</TableHead>
                  <TableHead>Response tokens</TableHead>
                  <TableHead>Context avoided</TableHead>
                  <TableHead>Candidates</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {metrics.recentQueries.map((query: QueryMetrics["recentQueries"][number]) => (
                  <TableRow key={query.id}>
                    <TableCell className="max-w-[320px] truncate font-medium">
                      {query.query}
                    </TableCell>
                    <TableCell>{query.resultCount}</TableCell>
                    <TableCell>{query.tokensReturned.toLocaleString()}</TableCell>
                    <TableCell>{query.tokensSaved.toLocaleString()}</TableCell>
                    <TableCell>{query.filesScanned}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
