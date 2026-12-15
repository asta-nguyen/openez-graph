// Summarizes run-agents.sh output: per setup, how many answers name every
// expected file or function, and the median tokens, turns, cost and time.
//   bun benchmarks/agent/score-agents.ts <resultsDir>
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2] ?? "benchmarks/agent/results";
const questions: Array<{ id: string; mustMention: string[] }> = JSON.parse(
  fs.readFileSync(path.join(import.meta.dir, "questions.json"), "utf8"),
);
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : 0;
};

const rows: Record<
  string,
  {
    correct: number;
    total: number;
    tokens: number[];
    turns: number[];
    cost: number[];
    seconds: number[];
  }
> = {};
const failures: string[] = [];
for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".json"))) {
  const [id, setup] = file.split(".");
  const question = questions.find((entry) => entry.id === id);
  if (!question || !setup) continue;
  let result: any;
  try {
    result = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  } catch {
    failures.push(file);
    continue;
  }
  const answer = String(result.result ?? "");
  const usage = result.usage ?? {};
  const row = (rows[setup] ??= {
    correct: 0,
    total: 0,
    tokens: [],
    turns: [],
    cost: [],
    seconds: [],
  });
  row.total++;
  if (question.mustMention.every((needle) => answer.includes(needle))) row.correct++;
  else
    failures.push(
      `${file}: missing ${question.mustMention.filter((n) => !answer.includes(n)).join(", ")}`,
    );
  row.tokens.push(
    (usage.input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.output_tokens ?? 0),
  );
  row.turns.push(result.num_turns ?? 0);
  row.cost.push(result.total_cost_usd ?? 0);
  row.seconds.push((result.duration_ms ?? 0) / 1000);
}

console.log(
  "| Setup | Correct | Median tokens | Median turns | Median cost (USD) | Median seconds |",
);
console.log("| --- | --- | --- | --- | --- | --- |");
for (const [setup, row] of Object.entries(rows)) {
  console.log(
    `| ${setup} | ${row.correct}/${row.total} | ${median(row.tokens)} | ${median(row.turns)} | ${median(row.cost).toFixed(3)} | ${median(row.seconds).toFixed(1)} |`,
  );
}
if (failures.length) console.log(`\nNot fully correct or unreadable:\n- ${failures.join("\n- ")}`);
