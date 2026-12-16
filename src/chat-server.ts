// Claude chat in your browser.  Run:  npm run chat   then open http://localhost:3000
import Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "./agent.js";
import { CHAT_EFFORT, MODEL } from "./config.js";
import { getConversation, searchHistory, type Source } from "./history.js";
import { Integrations } from "./integrations.js";

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "127.0.0.1"; // local only by default
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

const SYSTEM = `You are Claude, a helpful, friendly assistant. Answer clearly and concisely. Use Markdown for code and lists.
You can search the web, and you may have read-only access to the user's connected integrations (tools starting with mcp__, e.g. GitHub). Use them when they help answer the question.`;

// Integrations are connected once and shared. The chat page has no approval
// prompts, so it only gets integration tools marked read-only.
const integrations = await Integrations.load();
const newAgent = () => new Agent({ system: SYSTEM, effort: CHAT_EFFORT, fileTools: false, webTools: true, integrations, readOnlyIntegrations: true });

// Conversations live in memory on the server, so Claude's full replies
// (including thinking blocks and search results) are sent back unchanged on each turn.
const conversations = new Map<string, Agent>();

function send(res: http.ServerResponse, data: object) {
  if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000_000) throw new Error("Request too large");
  }
  return JSON.parse(body || "{}");
}

async function handleChat(req: http.IncomingMessage, res: http.ServerResponse) {
  const { conversationId, message } = await readJson(req);
  if (typeof message !== "string" || !message.trim()) {
    res.writeHead(400).end("message is required");
    return;
  }
  const id = typeof conversationId === "string" && conversations.has(conversationId) ? conversationId : randomUUID();
  const agent = conversations.get(id) ?? newAgent();
  conversations.set(id, agent);

  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  send(res, { type: "start", conversationId: id });

  const abort = new AbortController();
  res.on("close", () => abort.abort()); // stop generating if the tab closes

  try {
    const stop = await agent.send(
      message,
      {
        onThinking: () => send(res, { type: "thinking" }),
        onText: (text) => send(res, { type: "text", text }),
        onToolStart: (summary) => send(res, { type: "tool", summary }),
        onNotice: (m) => send(res, { type: "notice", message: m }),
        approve: async () => false, // write actions aren't offered in chat
      },
      abort.signal,
    );
    if (stop === "refusal") send(res, { type: "error", message: "Claude declined this request." });
    else send(res, { type: "done", truncated: stop === "max_tokens" });
  } catch (err) {
    let msg = (err as Error).message;
    if (err instanceof Anthropic.AuthenticationError) msg = "Not signed in. Run `ant auth login` or set ANTHROPIC_API_KEY in .env, then restart.";
    else if (err instanceof Anthropic.RateLimitError) msg = "Rate limited — wait a moment and try again.";
    else if (err instanceof Anthropic.APIError) msg = `API error ${err.status}: ${err.message}`;
    send(res, { type: "error", message: msg });
  }
  res.end();
}

const json = (res: http.ServerResponse, data: unknown) =>
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));

const MAX_CONTEXT_CHARS = 400_000; // keep "continue" requests a sensible size

/** Start a new live conversation that carries an old one as context. */
async function continueFromHistory(id: string, res: http.ServerResponse) {
  const old = await getConversation(id);
  if (!old) return res.writeHead(404).end("Not found");
  let msgs = old.messages;
  let size = 0;
  let from = msgs.length;
  while (from > 0 && size + msgs[from - 1].text.length < MAX_CONTEXT_CHARS) size += msgs[--from].text.length;
  msgs = msgs.slice(from);
  const agent = newAgent();
  const history = agent.messages;
  const intro = `(This continues an earlier ${old.source === "claude-code" ? "Claude Code session" : "conversation"}: "${old.title}"${from > 0 ? ", earlier messages omitted" : ""}.)`;
  if (msgs[0]?.role !== "user") history.push({ role: "user", content: intro });
  msgs.forEach((m, i) => history.push({ role: m.role, content: i === 0 && m.role === "user" ? `${intro}\n\n${m.text}` : m.text }));
  const newId = randomUUID();
  conversations.set(newId, agent);
  json(res, { conversationId: newId, title: old.title, messages: msgs });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/api/history") {
      const source = url.searchParams.get("source") as Source | null;
      return json(res, await searchHistory(url.searchParams.get("q") ?? "", source ?? undefined));
    }
    const m = url.pathname.match(/^\/api\/history\/([^/]+)(\/continue)?$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (req.method === "POST" && m[2]) return await continueFromHistory(id, res);
      const conv = await getConversation(id);
      return conv ? json(res, conv) : res.writeHead(404).end("Not found");
    }
    if (req.method === "POST" && req.url === "/api/chat") return await handleChat(req, res);
    if (req.method === "POST" && req.url === "/api/reset") {
      const { conversationId } = await readJson(req);
      conversations.delete(conversationId);
      return res.writeHead(204).end();
    }
    if (req.method === "GET" && url.pathname === "/api/integrations") return json(res, integrations.status);
    const im = url.pathname.match(/^\/api\/integrations\/([^/]+)\/(connect|signout)$/);
    if (req.method === "POST" && im) {
      const name = decodeURIComponent(im[1]);
      try {
        if (im[2] === "connect") await integrations.signIn(name); // opens the browser on this computer
        else await integrations.signOut(name);
      } catch (e) {
        return res.writeHead(400).end((e as Error).message);
      }
      return json(res, integrations.status);
    }
    if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
      const html = await fs.readFile(path.join(PUBLIC, "index.html"));
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    }
    res.writeHead(404).end("Not found");
  } catch (err) {
    if (!res.headersSent) res.writeHead(500);
    res.end(String((err as Error).message));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n✻ Claude chat running at http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}  (model: ${MODEL})`);
  const on = integrations.status.filter((s) => s.ok).map((s) => s.name);
  console.log(`  integrations: ${on.length ? on.join(", ") + " (read-only in chat)" : "none"} · web search: on\n`);
});
