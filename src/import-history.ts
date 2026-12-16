// Import your Claude history so you can search it in the chat page.
//
//   npm run import                      Claude Code sessions on this computer (~/.claude/projects)
//   npm run import -- ~/Downloads/data-2026-12-16.zip    claude.ai export (.zip or conversations.json)
//   npm run import -- <file-or-folder> ...              several at once
import { unzipSync, strFromU8 } from "fflate";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  finishClaudeCode,
  parseClaudeAiExport,
  parseClaudeCodeLines,
  projectNamesFrom,
  saveConversations,
  type Conversation,
} from "./history.js";

const claudeDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
const expand = (p: string) => (p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : path.resolve(p));

async function exists(p: string) {
  return fs.stat(p).then(() => true, () => false);
}

/** Claude Code keeps one .jsonl per session inside a folder per project. */
async function importClaudeCodeDir(dir: string): Promise<Conversation[]> {
  const sessions = new Map();
  let files = 0;
  const visit = async (d: string, depth: number) => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < 1) await visit(p, depth + 1); // project folders only, not subagent logs
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        parseClaudeCodeLines((await fs.readFile(p, "utf8")).split("\n"), sessions);
        files++;
      }
    }
  };
  await visit(dir, 0);
  const convs = finishClaudeCode(sessions);
  console.log(`  Claude Code: ${convs.length} sessions from ${files} log files`);
  return convs;
}

function importClaudeAi(conversationsJson: string, projectsJson?: string): Conversation[] {
  const names = projectsJson ? projectNamesFrom(JSON.parse(projectsJson)) : undefined;
  const convs = parseClaudeAiExport(JSON.parse(conversationsJson), names);
  console.log(`  claude.ai: ${convs.length} conversations`);
  return convs;
}

async function importPath(input: string): Promise<Conversation[]> {
  const p = expand(input);
  const stat = await fs.stat(p).catch(() => null);
  if (!stat) throw new Error(`Not found: ${p}`);
  console.log(`Reading ${p}`);

  if (stat.isFile() && p.endsWith(".zip")) {
    const files = unzipSync(new Uint8Array(await fs.readFile(p)));
    const find = (name: string) => Object.keys(files).find((k) => path.basename(k) === name);
    const conv = find("conversations.json");
    if (!conv) throw new Error("This .zip has no conversations.json — is it the claude.ai data export?");
    const proj = find("projects.json");
    return importClaudeAi(strFromU8(files[conv]), proj ? strFromU8(files[proj]) : undefined);
  }
  if (stat.isFile() && p.endsWith(".jsonl")) {
    return finishClaudeCode(parseClaudeCodeLines((await fs.readFile(p, "utf8")).split("\n")));
  }
  if (stat.isFile() && p.endsWith(".json")) {
    const projects = path.join(path.dirname(p), "projects.json");
    return importClaudeAi(await fs.readFile(p, "utf8"), (await exists(projects)) ? await fs.readFile(projects, "utf8") : undefined);
  }
  if (stat.isDirectory()) {
    // An unzipped claude.ai export, a ~/.claude folder, or its projects/ folder.
    if (await exists(path.join(p, "conversations.json"))) return importPath(path.join(p, "conversations.json"));
    if (await exists(path.join(p, "projects")) && path.basename(p) === ".claude") return importClaudeCodeDir(path.join(p, "projects"));
    return importClaudeCodeDir(p);
  }
  throw new Error(`Don't know how to import ${p}. Use the claude.ai export .zip, conversations.json, or a Claude Code folder.`);
}

async function main() {
  const args = process.argv.slice(2);
  const all: Conversation[] = [];

  if (args.length === 0) {
    const projects = path.join(claudeDir, "projects");
    if (await exists(projects)) {
      console.log(`Reading Claude Code history in ${projects}`);
      all.push(...(await importClaudeCodeDir(projects)));
    } else {
      console.log(`No Claude Code history found at ${projects}.`);
    }
    console.log(`\nTip: to import your claude.ai chats too, export them (claude.ai → Settings → Privacy → Export data),\nthen run:  npm run import -- path/to/the-export.zip\n`);
  }

  for (const a of args) {
    try {
      all.push(...(await importPath(a)));
    } catch (e) {
      console.error(`  ✗ ${(e as Error).message}`);
      process.exitCode = 1;
    }
  }

  if (all.length) {
    const r = await saveConversations(all);
    console.log(`\n✓ Imported: ${r.added} new, ${r.updated} updated. ${r.total} conversations in your history.`);
    console.log(`  Open it with:  npm run chat   → click "History"`);
  }
}

main();
