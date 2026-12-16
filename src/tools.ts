import Anthropic from "@anthropic-ai/sdk";
import { exec } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ROOT } from "./config.js";

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage"]);
const MAX_OUTPUT = 30_000; // characters returned to Claude per tool call

export class ToolError extends Error {}

// ---------- Tool schemas (validated with zod before anything runs) ----------

const schemas = {
  list_files: z.object({ path: z.string().optional() }),
  read_file: z.object({
    path: z.string(),
    start_line: z.number().int().positive().optional(),
    end_line: z.number().int().positive().optional(),
  }),
  search: z.object({ pattern: z.string(), path: z.string().optional() }),
  write_file: z.object({ path: z.string(), content: z.string() }),
  edit_file: z.object({ path: z.string(), old_text: z.string(), new_text: z.string() }),
  run_command: z.object({ command: z.string() }),
};

export type ToolName = keyof typeof schemas;

/** Tools that change files or run programs ask the user first. */
export const NEEDS_APPROVAL: ReadonlySet<ToolName> = new Set(["write_file", "edit_file", "run_command"]);

// eager_input_streaming lets large file contents stream as they are written.
export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "list_files",
    description:
      "List files in the project, recursively (skips node_modules, .git, build output). Call this first to get oriented in an unfamiliar codebase.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "Folder relative to the project root. Default: root." } },
    },
  },
  {
    name: "read_file",
    description: "Read a text file with line numbers. Call this before editing a file so you edit the current text.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the project root." },
        start_line: { type: "integer", description: "First line to read (1-based). Optional." },
        end_line: { type: "integer", description: "Last line to read (inclusive). Optional." },
      },
      required: ["path"],
    },
  },
  {
    name: "search",
    description:
      "Search file contents with a JavaScript regular expression. Returns matching lines as path:line: text. Use it to find where something is defined or used.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression, e.g. 'function\\s+handleBooking'." },
        path: { type: "string", description: "Folder or file to search in. Default: project root." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "write_file",
    description: "Create a new file or fully overwrite an existing one. For small changes to an existing file, prefer edit_file.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the project root." },
        content: { type: "string", description: "The complete file contents." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace one exact occurrence of old_text with new_text in a file. old_text must match exactly once, including whitespace; include surrounding lines to make it unique.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_text: { type: "string", description: "Exact text to replace (must occur exactly once)." },
        new_text: { type: "string", description: "Replacement text." },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "run_command",
    description:
      "Run a shell command in the project root (e.g. tests, builds, git status, npm install). The user approves each command. Times out after 2 minutes.",
    input_schema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

// ---------- Helpers ----------

/** Resolve a model-supplied path and refuse anything outside the project root. */
async function safePath(p: string | undefined): Promise<string> {
  const root = await fs.realpath(ROOT);
  const target = path.resolve(root, p ?? ".");
  // Canonicalize the deepest existing ancestor so a symlink can't point outside the root.
  let ancestor = target;
  let suffix = "";
  let real = target;
  while (true) {
    try {
      real = path.join(await fs.realpath(ancestor), suffix);
      break;
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      suffix = path.join(path.basename(ancestor), suffix);
      ancestor = parent;
    }
  }
  for (const candidate of [target, real]) {
    const rel = path.relative(root, candidate);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      throw new ToolError(`Path "${p}" is outside the project folder.`);
    }
  }
  return target;
}

function truncate(text: string): string {
  return text.length > MAX_OUTPUT ? text.slice(0, MAX_OUTPUT) + `\n… [truncated ${text.length - MAX_OUTPUT} chars]` : text;
}

const rel = (abs: string) => path.relative(ROOT, abs) || ".";

async function walk(dir: string, out: string[], limit = 2000): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= limit) return;
    if (e.isDirectory()) {
      if (IGNORED_DIRS.has(e.name)) continue;
      await walk(path.join(dir, e.name), out, limit);
    } else if (e.isFile()) {
      out.push(path.join(dir, e.name));
    }
  }
}

// ---------- Validation + human-readable summaries ----------

export function validate(name: string, input: unknown): { name: ToolName; input: any } {
  if (!(name in schemas)) throw new ToolError(`Unknown tool: ${name}`);
  const parsed = schemas[name as ToolName].safeParse(input);
  if (!parsed.success) {
    // Returned to Claude as an error so it can retry with valid input.
    throw new ToolError(JSON.stringify({ INVALID_JSON: JSON.stringify(input), issues: parsed.error.issues }));
  }
  return { name: name as ToolName, input: parsed.data };
}

/** One-line description shown to the user, e.g. in approval prompts. */
export function describe(name: ToolName, input: any): string {
  switch (name) {
    case "list_files":
      return `List files in ${input.path ?? "."}`;
    case "read_file":
      return `Read ${input.path}`;
    case "search":
      return `Search for /${input.pattern}/ in ${input.path ?? "."}`;
    case "write_file":
      return `Write ${input.path} (${input.content.split("\n").length} lines)`;
    case "edit_file":
      return `Edit ${input.path}`;
    case "run_command":
      return `Run: ${input.command}`;
  }
}

// ---------- Execution ----------

export async function runTool(name: ToolName, input: any): Promise<string> {
  switch (name) {
    case "list_files": {
      const dir = await safePath(input.path);
      const files: string[] = [];
      await walk(dir, files);
      return files.length ? truncate(files.map(rel).join("\n")) : "(no files)";
    }

    case "read_file": {
      const file = await safePath(input.path);
      const lines = (await fs.readFile(file, "utf8")).split("\n");
      const start = input.start_line ?? 1;
      const end = Math.min(input.end_line ?? lines.length, lines.length);
      const width = String(end).length;
      return truncate(
        lines
          .slice(start - 1, end)
          .map((l, i) => `${String(start + i).padStart(width)}  ${l}`)
          .join("\n"),
      );
    }

    case "search": {
      let re: RegExp;
      try {
        re = new RegExp(input.pattern);
      } catch (e) {
        throw new ToolError(`Invalid regex: ${(e as Error).message}`);
      }
      const base = await safePath(input.path);
      const stat = await fs.stat(base);
      const files: string[] = [];
      if (stat.isFile()) files.push(base);
      else await walk(base, files);
      const hits: string[] = [];
      for (const f of files) {
        let text: string;
        try {
          text = await fs.readFile(f, "utf8");
        } catch {
          continue;
        }
        if (text.includes("\u0000")) continue; // skip binary files
        text.split("\n").forEach((line, i) => {
          if (hits.length < 300 && re.test(line)) hits.push(`${rel(f)}:${i + 1}: ${line.slice(0, 300)}`);
        });
        if (hits.length >= 300) break;
      }
      return hits.length ? truncate(hits.join("\n")) : "No matches.";
    }

    case "write_file": {
      const file = await safePath(input.path);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, input.content, "utf8");
      return `Wrote ${rel(file)}.`;
    }

    case "edit_file": {
      const file = await safePath(input.path);
      const text = await fs.readFile(file, "utf8");
      const count = text.split(input.old_text).length - 1;
      if (count === 0) throw new ToolError("old_text not found. Read the file again and copy the text exactly.");
      if (count > 1) throw new ToolError(`old_text matches ${count} times. Include more surrounding lines.`);
      await fs.writeFile(file, text.replace(input.old_text, () => input.new_text), "utf8");
      return `Edited ${rel(file)}.`;
    }

    case "run_command": {
      return await new Promise((resolve) => {
        exec(input.command, { cwd: ROOT, timeout: 120_000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
          const code = err ? ((err as any).code ?? 1) : 0;
          const killed = err && (err as any).killed ? " (timed out)" : "";
          resolve(truncate(`exit code: ${code}${killed}\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`));
        });
      });
    }
  }
}
