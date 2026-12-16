import Anthropic from "@anthropic-ai/sdk";
import { AGENT_EFFORT, client, FALLBACK_BETA, FALLBACKS, MODEL, ROOT, type Effort } from "./config.js";
import type { Integrations } from "./integrations.js";
import { describe, NEEDS_APPROVAL, runTool, ToolError, TOOLS, validate } from "./tools.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

/** Callbacks the terminal UI (or the chat page) plugs into the agent loop. */
export interface AgentEvents {
  onText(delta: string): void;
  onThinking?(): void;
  onToolStart?(summary: string): void;
  onToolEnd?(summary: string, output: string, isError: boolean): void;
  /** Return true to allow an action that changes something (file edit, command, integration write). */
  approve(tool: string, input: any, summary: string): Promise<boolean>;
  onNotice?(message: string): void;
}

export interface AgentOptions {
  system?: string;
  effort?: Effort;
  /** File and shell tools for working on the project (the coding agent). */
  fileTools?: boolean;
  /** Claude's built-in web search and web fetch (run by Anthropic, no setup). */
  webTools?: boolean;
  /** MCP integrations from mcp.json (GitHub, …). */
  integrations?: Integrations;
  /** Only offer integration tools marked read-only (used by the chat page, which has no approval prompts). */
  readOnlyIntegrations?: boolean;
}

export const CODE_SYSTEM_PROMPT = `You are Mini Claude, a coding assistant working inside the user's project at ${ROOT}.

You can explore the codebase, read and edit files, run shell commands, search the web, and use any connected integrations (tool names starting with mcp__, e.g. GitHub).
- Look before you change: list or search files and read the relevant code first.
- Make focused changes that match the existing code style. Prefer edit_file for small changes.
- After changing code, run the project's tests or type-checker when one exists, and fix what you broke.
- File edits, commands and integration actions that change something need the user's approval. If the user declines, ask what they want instead.
- Keep replies short. When you finish, say what you changed and anything the user should check.`;

const WEB_TOOLS: Anthropic.Beta.BetaToolUnion[] = [
  { type: "web_search_20260318", name: "web_search" },
  { type: "web_fetch_20260318", name: "web_fetch" },
];

const MAX_STEPS = 50; // model calls per user message, as a runaway guard

export class Agent {
  readonly messages: MessageParam[] = [];
  private containerId: string | undefined; // server-side container used by web-result filtering
  private opts: Required<Omit<AgentOptions, "integrations">> & { integrations?: Integrations };

  constructor(opts: AgentOptions = {}) {
    this.opts = {
      system: opts.system ?? CODE_SYSTEM_PROMPT,
      effort: opts.effort ?? AGENT_EFFORT,
      fileTools: opts.fileTools ?? true,
      webTools: opts.webTools ?? true,
      integrations: opts.integrations,
      readOnlyIntegrations: opts.readOnlyIntegrations ?? false,
    };
  }

  reset(): void {
    this.messages.length = 0;
    this.containerId = undefined;
  }

  private tools(): Anthropic.Beta.BetaToolUnion[] {
    return [
      ...(this.opts.fileTools ? TOOLS : []),
      ...(this.opts.integrations?.definitions(this.opts.readOnlyIntegrations) ?? []),
      ...(this.opts.webTools ? WEB_TOOLS : []),
    ];
  }

  /**
   * Send one user message and keep calling tools until Claude is done.
   * Returns the final stop reason ("end_turn", "max_tokens", "refusal", …).
   */
  async send(userText: string, ev: AgentEvents, signal?: AbortSignal): Promise<string | null> {
    const start = this.messages.length;
    this.messages.push({ role: "user", content: userText });
    try {
      return await this.loop(ev, start, signal);
    } catch (err) {
      this.messages.length = start; // roll back this turn so history stays valid
      throw err;
    }
  }

  private async loop(ev: AgentEvents, start: number, signal?: AbortSignal): Promise<string | null> {
    let streamRetries = 0;
    const tools = this.tools();

    for (let step = 0; step < MAX_STEPS; step++) {
      const stream = client.beta.messages.stream({
        model: MODEL,
        max_tokens: 64000,
        betas: [FALLBACK_BETA],
        fallbacks: FALLBACKS,
        system: this.opts.system,
        ...(tools.length ? { tools } : {}),
        ...(this.containerId ? { container: this.containerId } : {}),
        messages: this.messages,
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: this.opts.effort },
        cache_control: { type: "ephemeral" }, // caches the growing conversation between steps
      }, { signal });

      let thinkingShown = false;
      stream.on("streamEvent", (event) => {
        if (event.type === "content_block_start" && event.content_block.type === "thinking" && !thinkingShown) {
          thinkingShown = true;
          ev.onThinking?.();
        }
      });
      stream.on("text", (delta) => ev.onText(delta));
      // Web search/fetch run on Anthropic's side; show them as they happen.
      stream.on("contentBlock", (block) => {
        if (block.type !== "server_tool_use") return;
        const input = (block.input ?? {}) as { query?: string; url?: string };
        if (block.name === "web_search") ev.onToolStart?.(`Web search: ${input.query ?? ""}`);
        else if (block.name === "web_fetch") ev.onToolStart?.(`Fetch: ${input.url ?? ""}`);
      });

      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await stream.finalMessage();
        streamRetries = 0;
      } catch (err) {
        // API errors (auth, rate limit, ...) go to the caller. A dropped connection
        // or unparseable streamed tool input is retried a couple of times.
        if (signal?.aborted || err instanceof Anthropic.APIError || streamRetries++ >= 2) throw err;
        ev.onNotice?.("Connection hiccup — retrying this step…");
        continue;
      }
      if (message.container?.id) this.containerId = message.container.id;

      if (message.stop_reason === "refusal") {
        ev.onNotice?.("Claude declined this request.");
        this.messages.length = start; // drop this turn so the chat can continue
        return "refusal";
      }

      // Keep the full content (thinking, tool_use, web results) in history.
      this.messages.push({ role: "assistant", content: message.content });

      // Server-side tools (web search) hit their per-turn limit: re-send to let them resume.
      if (message.stop_reason === "pause_turn") continue;

      const toolUses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (toolUses.length === 0) return message.stop_reason; // Claude has answered

      if (message.stop_reason === "max_tokens") {
        // A tool call cut off mid-input may look valid; don't run it.
        this.messages.push({
          role: "user",
          content: toolUses.map((t) => ({
            type: "tool_result" as const,
            tool_use_id: t.id,
            is_error: true,
            content: "Output limit reached before this tool call finished. Try again with a smaller change.",
          })),
        });
        continue;
      }

      const results: ToolResult[] = [];
      for (const call of toolUses) {
        results.push(await this.runOne(call, ev));
      }
      // All results go back together in one user message.
      this.messages.push({ role: "user", content: results });
    }

    ev.onNotice?.(`Stopped after ${MAX_STEPS} steps. Send another message to continue.`);
    return null;
  }

  private async runOne(call: Anthropic.Beta.BetaToolUseBlock, ev: AgentEvents): Promise<ToolResult> {
    const fail = (content: string): ToolResult => ({ type: "tool_result", tool_use_id: call.id, is_error: true, content });
    const integrations = this.opts.integrations;

    // Integration (MCP) tools
    if (integrations?.has(call.name)) {
      const summary = integrations.describe(call.name, call.input);
      const readOnly = integrations.isReadOnly(call.name);
      if (!readOnly && (this.opts.readOnlyIntegrations || !(await ev.approve(call.name, call.input, summary)))) {
        ev.onToolEnd?.(summary, "declined", true);
        return fail("The user declined this action.");
      }
      ev.onToolStart?.(summary);
      try {
        const { content, isError } = await integrations.call(call.name, call.input);
        const text = typeof content === "string" ? content : (content ?? []).map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n");
        ev.onToolEnd?.(summary, text, isError);
        return { type: "tool_result", tool_use_id: call.id, content, ...(isError ? { is_error: true } : {}) };
      } catch (e) {
        const msg = `Integration error: ${(e as Error).message}`;
        ev.onToolEnd?.(summary, msg, true);
        return fail(msg);
      }
    }

    // Built-in file and shell tools
    if (!this.opts.fileTools) return fail(`Unknown tool: ${call.name}`);
    let name, input: any;
    try {
      ({ name, input } = validate(call.name, call.input));
    } catch (e) {
      return fail((e as Error).message);
    }

    const summary = describe(name, input);
    if (NEEDS_APPROVAL.has(name) && !(await ev.approve(name, input, summary))) {
      ev.onToolEnd?.(summary, "declined", true);
      return fail("The user declined this action.");
    }

    ev.onToolStart?.(summary);
    try {
      const output = await runTool(name, input);
      ev.onToolEnd?.(summary, output, false);
      return { type: "tool_result", tool_use_id: call.id, content: output };
    } catch (e) {
      const msg = e instanceof ToolError ? e.message : `Error: ${(e as Error).message}`;
      ev.onToolEnd?.(summary, msg, true);
      return fail(msg);
    }
  }
}
