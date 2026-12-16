// Imported Claude history: parsers for claude.ai exports and Claude Code logs,
// plus a small on-disk store with search. Data lives in data/history.json (git-ignored).
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Source = "claude.ai" | "claude-code";

export interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
  at?: string;
}

export interface Conversation {
  id: string; // e.g. "chat:<uuid>" or "code:<sessionId>"
  source: Source;
  title: string;
  project?: string; // claude.ai project name, or Claude Code folder
  createdAt: string;
  updatedAt: string;
  messages: HistoryMessage[];
}

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
const STORE = path.join(DATA_DIR, "history.json");

// ---------------- Store ----------------

let cache: Conversation[] | null = null;

export async function loadHistory(): Promise<Conversation[]> {
  if (cache) return cache;
  try {
    cache = JSON.parse(await fs.readFile(STORE, "utf8")) as Conversation[];
  } catch {
    cache = [];
  }
  return cache;
}

/** Add or replace conversations (matched by id), so re-importing is safe. */
export async function saveConversations(incoming: Conversation[]): Promise<{ added: number; updated: number; total: number }> {
  const all = await loadHistory();
  const byId = new Map(all.map((c) => [c.id, c]));
  let added = 0,
    updated = 0;
  for (const c of incoming) {
    if (byId.has(c.id)) updated++;
    else added++;
    byId.set(c.id, c);
  }
  cache = [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(STORE, JSON.stringify(cache));
  return { added, updated, total: cache.length };
}

export interface SearchHit {
  id: string;
  source: Source;
  title: string;
  project?: string;
  updatedAt: string;
  messageCount: number;
  snippet: string;
  matches: number;
}

function snippetAround(text: string, idx: number, len: number): string {
  const start = Math.max(0, idx - 60);
  const s = text.slice(start, idx + len + 100).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + s + "…";
}

export async function searchHistory(query: string, source?: Source, limit = 200): Promise<SearchHit[]> {
  const all = await loadHistory();
  const q = query.trim().toLowerCase();
  const hits: SearchHit[] = [];
  for (const c of all) {
    if (source && c.source !== source) continue;
    let matches = 0;
    let snippet = "";
    if (q) {
      const t = c.title.toLowerCase().indexOf(q);
      if (t >= 0) matches += 5; // title matches rank higher
      for (const m of c.messages) {
        const lower = m.text.toLowerCase();
        let i = lower.indexOf(q);
        if (i >= 0 && !snippet) snippet = snippetAround(m.text, i, q.length);
        while (i >= 0 && matches < 1000) {
          matches++;
          i = lower.indexOf(q, i + q.length);
        }
      }
      if (!matches) continue;
    }
    if (!snippet) snippet = (c.messages.find((m) => m.role === "user")?.text ?? "").replace(/\s+/g, " ").slice(0, 140);
    hits.push({
      id: c.id,
      source: c.source,
      title: c.title,
      project: c.project,
      updatedAt: c.updatedAt,
      messageCount: c.messages.length,
      snippet,
      matches,
    });
  }
  if (q) hits.sort((a, b) => b.matches - a.matches || b.updatedAt.localeCompare(a.updatedAt));
  return hits.slice(0, limit);
}

export async function getConversation(id: string): Promise<Conversation | undefined> {
  return (await loadHistory()).find((c) => c.id === id);
}

// ---------------- Helpers ----------------

const firstLine = (s: string, n = 80) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > n ? line.slice(0, n - 1) + "…" : line || "Untitled";
};

/** Join consecutive messages from the same speaker into one. */
function mergeRuns(messages: HistoryMessage[]): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (const m of messages) {
    if (!m.text.trim()) continue;
    const last = out.at(-1);
    if (last && last.role === m.role) last.text += "\n\n" + m.text;
    else out.push({ ...m });
  }
  return out;
}

// ---------------- claude.ai export (conversations.json) ----------------
// Settings → Privacy → Export data emails you a .zip containing conversations.json.

export function parseClaudeAiExport(json: unknown, projectNames = new Map<string, string>()): Conversation[] {
  if (!Array.isArray(json)) throw new Error("conversations.json should contain a list of conversations");
  const out: Conversation[] = [];
  for (const conv of json as any[]) {
    if (!conv || !Array.isArray(conv.chat_messages)) continue;
    const messages: HistoryMessage[] = conv.chat_messages.map((m: any) => {
      let text = "";
      if (Array.isArray(m.content) && m.content.length) {
        text = m.content
          .map((b: any) => {
            if (b?.type === "text") return b.text ?? "";
            if (b?.type === "tool_use") return `🔧 ${b.name ?? "tool"}`;
            return "";
          })
          .filter(Boolean)
          .join("\n\n");
      }
      if (!text) text = m.text ?? "";
      for (const a of m.attachments ?? []) {
        if (a?.extracted_content) text += `\n\n📎 ${a.file_name ?? "attachment"}:\n${a.extracted_content}`;
        else if (a?.file_name) text += `\n\n📎 ${a.file_name}`;
      }
      for (const f of m.files ?? []) if (f?.file_name) text += `\n\n📎 ${f.file_name}`;
      return { role: m.sender === "human" ? "user" : "assistant", text, at: m.created_at };
    });
    const merged = mergeRuns(messages);
    if (!merged.length) continue;
    const projectId = conv.project_uuid ?? conv.project?.uuid;
    out.push({
      id: `chat:${conv.uuid}`,
      source: "claude.ai",
      title: conv.name?.trim() || firstLine(merged.find((m) => m.role === "user")?.text.split("\n\n📎")[0] ?? ""),
      project: conv.project?.name ?? (projectId ? projectNames.get(projectId) : undefined),
      createdAt: conv.created_at ?? merged[0].at ?? "",
      updatedAt: conv.updated_at ?? merged.at(-1)?.at ?? conv.created_at ?? "",
      messages: merged,
    });
  }
  return out;
}

export function projectNamesFrom(json: unknown): Map<string, string> {
  const names = new Map<string, string>();
  if (Array.isArray(json)) for (const p of json as any[]) if (p?.uuid && p?.name) names.set(p.uuid, p.name);
  return names;
}

// ---------------- Claude Code session logs (~/.claude/projects/*/*.jsonl) ----------------

function toolSummary(b: any): string {
  const input = b.input ?? {};
  const detail = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? "";
  return `🔧 ${b.name}${detail ? `: ${String(detail).split("\n")[0].slice(0, 200)}` : ""}`;
}

/** Hidden prompts Claude Code adds (skills, reminders, slash-command plumbing). */
const isPlumbing = (t: string) => /^\s*<(system-reminder|command-|local-command|bash-|task-notification)/.test(t);

/** Parse one or more .jsonl files belonging to Claude Code sessions. */
export function parseClaudeCodeLines(lines: string[], into = new Map<string, Conversation>()): Map<string, Conversation> {
  for (const line of lines) {
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const sid: string | undefined = d.sessionId;
    if (!sid) continue;
    let conv = into.get(sid);
    if (!conv) {
      conv = { id: `code:${sid}`, source: "claude-code", title: "", createdAt: "", updatedAt: "", messages: [] };
      into.set(sid, conv);
    }
    if (d.type === "ai-title" && d.aiTitle) conv.title = d.aiTitle;
    if (d.type === "summary" && d.summary && !conv.title) conv.title = d.summary;
    if (d.type === "custom-title" && d.customTitle) conv.title = d.customTitle;
    if ((d.type !== "user" && d.type !== "assistant") || d.isSidechain || d.isMeta || !d.message) continue;

    if (d.cwd && !conv.project) conv.project = path.basename(d.cwd);
    if (d.timestamp) {
      if (!conv.createdAt || d.timestamp < conv.createdAt) conv.createdAt = d.timestamp;
      if (d.timestamp > conv.updatedAt) conv.updatedAt = d.timestamp;
    }

    const content = d.message.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content
        .map((b: any) => (b?.type === "text" ? b.text : b?.type === "tool_use" ? toolSummary(b) : ""))
        .filter(Boolean)
        .join("\n\n");
    }
    if (!text.trim() || isPlumbing(text)) continue;
    conv.messages.push({ role: d.type, text, at: d.timestamp });
  }
  return into;
}

export function finishClaudeCode(map: Map<string, Conversation>): Conversation[] {
  const out: Conversation[] = [];
  for (const c of map.values()) {
    c.messages.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
    c.messages = mergeRuns(c.messages);
    if (!c.messages.length) continue;
    if (!c.title) c.title = firstLine(c.messages.find((m) => m.role === "user")?.text ?? "Claude Code session");
    out.push(c);
  }
  return out;
}
