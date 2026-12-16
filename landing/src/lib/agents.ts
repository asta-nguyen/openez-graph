// One entry per `openez setup <id>` subcommand in apps/cli/src/cli.ts; keep both in sync.
export const setupAgents = [
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude Code" },
  { id: "opencode", label: "OpenCode" },
  { id: "devin", label: "Devin" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "copilot", label: "Copilot CLI" },
  { id: "antigravity", label: "Antigravity" },
  { id: "cursor", label: "Grok Build" },
  { id: "kiro", label: "Kiro" },
] as const;
