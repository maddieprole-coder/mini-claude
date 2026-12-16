import Anthropic from "@anthropic-ai/sdk";

// Load .env if present (Node 21.7+). Missing file is fine.
try {
  process.loadEnvFile();
} catch {
  /* no .env file */
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export const MODEL = process.env.MINI_CLAUDE_MODEL ?? "claude-opus-5-5";

// Coding work benefits from more thinking; plain chat is snappier at lower effort.
export const AGENT_EFFORT = (process.env.MINI_CLAUDE_EFFORT ?? "high") as Effort;
export const CHAT_EFFORT = (process.env.MINI_CLAUDE_CHAT_EFFORT ?? "low") as Effort;

// If Claude declines a request on safety grounds, the API re-runs it on a
// fallback model chosen by the server (beta). Remove these two lines to opt out.
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
export const FALLBACKS = "default" as const;

// The project folder the agent may read and write. Defaults to where you run it.
export const ROOT = process.env.MINI_CLAUDE_ROOT ?? process.cwd();

// Credentials resolve automatically: ANTHROPIC_API_KEY, or an `ant auth login` profile.
export const client = new Anthropic();
