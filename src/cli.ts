#!/usr/bin/env node
// Mini Claude Code: a coding agent in your terminal.  Run:  npm run code
import Anthropic from "@anthropic-ai/sdk";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { Agent } from "./agent.js";
import { MODEL, ROOT } from "./config.js";
import { CONFIG_PATH, Integrations } from "./integrations.js";

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  orange: (s: string) => `\x1b[38;5;209m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
};

const rl = readline.createInterface({ input: stdin, output: stdout });
let agent: Agent;
let integrations: Integrations;
const alwaysAllow = new Set<string>(); // tools approved with "a" for this session
const autoApprove = process.argv.includes("--yes");

function preview(tool: string, input: any): string {
  const clip = (s: string, n = 12) => {
    const lines = s.split("\n");
    return lines.slice(0, n).join("\n") + (lines.length > n ? `\n… (${lines.length - n} more lines)` : "");
  };
  if (tool === "edit_file") {
    return (
      c.red(clip(input.old_text).replace(/^/gm, "- ")) + "\n" + c.green(clip(input.new_text).replace(/^/gm, "+ "))
    );
  }
  if (tool === "write_file") return c.green(clip(input.content).replace(/^/gm, "+ "));
  if (tool.startsWith("mcp__")) return c.dim(clip(JSON.stringify(input, null, 2), 20));
  return "";
}

async function approve(tool: string, input: any, summary: string): Promise<boolean> {
  if (autoApprove || alwaysAllow.has(tool)) {
    console.log(c.dim(`  ✓ auto-approved: ${summary}`));
    return true;
  }
  console.log(`\n${c.yellow("●")} ${c.bold(summary)}`);
  const p = preview(tool, input);
  if (p) console.log(p);
  while (true) {
    const ans = (await rl.question(c.yellow(`  Allow? [y]es / [n]o / [a]lways for ${tool}: `))).trim().toLowerCase();
    if (ans === "y" || ans === "yes" || ans === "") return true;
    if (ans === "n" || ans === "no") return false;
    if (ans === "a" || ans === "always") {
      alwaysAllow.add(tool);
      return true;
    }
  }
}

function banner() {
  console.log(c.orange(c.bold("\n✻ Mini Claude Code")));
  console.log(c.dim(`  model: ${MODEL}   project: ${ROOT}`));
  showIntegrations();
  console.log(c.dim("  /help for commands, Ctrl+C to quit\n"));
}

function showIntegrations() {
  const parts = integrations.status.map((s) =>
    s.ok
      ? c.green(`${s.name} ✓`) + c.dim(` (${s.tools} tools)`)
      : s.needsSignIn
        ? c.yellow(`${s.name}: sign in with /connect ${s.name}`)
        : c.dim(`${s.name} ✗ ${s.message ?? ""}`),
  );
  console.log(c.dim("  integrations: ") + (parts.length ? parts.join(c.dim(", ")) : c.dim(`none (add them in ${CONFIG_PATH})`)));
  console.log(c.dim("  web search: on"));
}

const HELP = `Commands:
  /clear          start a new conversation
  /integrations   show connected integrations
  /connect NAME   sign in to an integration in your browser (e.g. /connect gmail)
  /signout NAME   forget the saved login for an integration
  /exit           quit
Anything else is sent to Claude. Start with --yes to skip approval prompts (careful!).`;

async function main() {
  process.stdout.write(c.dim("Connecting integrations…\r"));
  integrations = await Integrations.load();
  agent = new Agent({ integrations });
  banner();
  while (true) {
    let input: string;
    try {
      input = (await rl.question(c.orange("> "))).trim();
    } catch {
      break; // Ctrl+D / closed input
    }
    if (!input) continue;
    if (input === "/exit" || input === "/quit") break;
    if (input === "/integrations") {
      showIntegrations();
      continue;
    }
    const m = input.match(/^\/(connect|signout)\s+(\S+)$/);
    if (m) {
      try {
        if (m[1] === "signout") {
          await integrations.signOut(m[2]);
          console.log(c.dim(`Signed out of ${m[2]}.`));
        } else {
          console.log(c.dim(`Opening your browser to sign in to ${m[2]}… (waiting up to 5 minutes)`));
          const st = await integrations.signIn(m[2]);
          console.log(st.ok ? c.green(`✓ ${m[2]} connected (${st.tools} tools)`) : c.red(`✗ ${m[2]}: ${st.message}`));
        }
      } catch (e) {
        console.log(c.red((e as Error).message));
      }
      continue;
    }
    if (input === "/help") {
      console.log(HELP);
      continue;
    }
    if (input === "/clear") {
      agent.reset();
      alwaysAllow.clear();
      console.log(c.dim("Conversation cleared."));
      continue;
    }

    let atLineStart = true;
    try {
      await agent.send(input, {
        onThinking: () => process.stdout.write(c.dim("  ✻ thinking…\n")),
        onText: (d) => {
          process.stdout.write(d);
          atLineStart = d.endsWith("\n");
        },
        onToolStart: (s) => {
          if (!atLineStart) process.stdout.write("\n");
          atLineStart = true;
          console.log(c.dim(`  ⏺ ${s}`));
        },
        onToolEnd: (_s, out, isError) => {
          if (isError) console.log(c.red(`    ⎿ ${out.split("\n")[0].slice(0, 200)}`));
          else console.log(c.dim(`    ⎿ ${out.split("\n").length} lines of output`));
        },
        onNotice: (m) => console.log(c.yellow(`\n  ${m}`)),
        approve,
      });
      process.stdout.write("\n\n");
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) {
        console.log(c.red("\nNot signed in. Run `ant auth login`, or put ANTHROPIC_API_KEY in a .env file."));
      } else if (err instanceof Anthropic.RateLimitError) {
        console.log(c.red("\nRate limited — wait a moment and try again."));
      } else if (err instanceof Anthropic.APIError) {
        console.log(c.red(`\nAPI error ${err.status}: ${err.message}`));
      } else {
        console.log(c.red(`\nError: ${(err as Error).message}`));
      }
    }
  }
  rl.close();
  await integrations.close();
  process.exit(0);
}

main();
