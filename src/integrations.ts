// Integrations (GitHub, Notion, browsers, …) via MCP — the Model Context Protocol.
// Servers are listed in mcp.json, in the same format Claude Code uses for .mcp.json.
import Anthropic from "@anthropic-ai/sdk";
import { mcpTool, type MCPCallToolResultLike } from "@anthropic-ai/sdk/helpers/beta/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { SavedLoginProvider, startCallbackServer, type OAuthConfig } from "./oauth.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ServerConfig {
  type?: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Browser sign-in. `true` for services that register the app automatically. */
  oauth?: boolean | OAuthConfig;
  disabled?: boolean;
  description?: string;
}

interface Entry {
  server: string;
  originalName: string;
  readOnly: boolean;
  definition: Anthropic.Beta.BetaTool;
  run: (input: Record<string, unknown>) => Promise<{ content: Anthropic.Beta.BetaToolResultBlockParam["content"]; isError: boolean }>;
}

export interface ServerStatus {
  name: string;
  ok: boolean;
  tools: number;
  message?: string;
  /** True when the service needs a browser sign-in. */
  needsSignIn?: boolean;
  /** True when a saved browser login is used. */
  signedIn?: boolean;
  description?: string;
}

const REPO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_PATH = process.env.MINI_CLAUDE_MCP_CONFIG ?? path.join(REPO_DIR, "mcp.json");

class MissingVar extends Error {}

/** Replace ${VAR} / ${VAR:-default} with values from the environment (.env included). */
function expand(value: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_, name: string, fallback?: string) => {
    const v = process.env[name] ?? fallback;
    if (v === undefined || v === "") throw new MissingVar(name);
    return v;
  });
}
const expandAll = (o?: Record<string, string>) =>
  o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, expand(v)])) : undefined;

/** API tool names must match ^[a-zA-Z0-9_-]{1,64}$ */
const toolName = (server: string, tool: string) =>
  `mcp__${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

/** HTTP servers use browser sign-in when configured, or when no token header is set. */
function oauthConfig(cfg: ServerConfig): OAuthConfig | undefined {
  if (!cfg.url || cfg.oauth === false) return undefined;
  if (cfg.oauth === undefined && Object.keys(cfg.headers ?? {}).some((h) => h.toLowerCase() === "authorization")) return undefined;
  const o: OAuthConfig = typeof cfg.oauth === "object" ? cfg.oauth : {};
  return {
    clientId: o.clientId ? expand(o.clientId) : undefined,
    clientSecret: o.clientSecret ? expand(o.clientSecret) : undefined,
    scopes: o.scopes,
    authParams: o.authParams,
  };
}

export class Integrations {
  private entries = new Map<string, Entry>();
  private clients = new Map<string, Client>();
  private configs: Record<string, ServerConfig> = {};
  status: ServerStatus[] = [];

  /** Connect to every server in mcp.json. Servers that fail are reported, not fatal. */
  static async load(configPath = CONFIG_PATH): Promise<Integrations> {
    const self = new Integrations();
    let config: { mcpServers?: Record<string, ServerConfig> };
    try {
      config = JSON.parse(await fs.readFile(configPath, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        self.status.push({ name: path.basename(configPath), ok: false, tools: 0, message: `Couldn't read: ${(e as Error).message}` });
      }
      return self;
    }
    self.configs = Object.fromEntries(Object.entries(config.mcpServers ?? {}).filter(([, s]) => !s.disabled));
    await Promise.all(Object.entries(self.configs).map(([name, s]) => self.connect(name, s, false)));
    return self;
  }

  /** Names of configured services that use browser sign-in. */
  signInServers(): string[] {
    return Object.entries(this.configs)
      .filter(([, c]) => {
        try {
          return !!oauthConfig(c);
        } catch {
          return true; // e.g. client ID not set yet; connect() will say so
        }
      })
      .map(([n]) => n);
  }

  /** Open the browser to sign in to one service, then connect it. */
  async signIn(name: string): Promise<ServerStatus> {
    const cfg = this.configs[name];
    if (!cfg) throw new Error(`No integration called "${name}" (is it switched on in mcp.json?)`);
    await this.disconnect(name);
    await this.connect(name, cfg, true);
    return this.status.find((s) => s.name === name)!;
  }

  /** Forget the saved login for a service and disconnect it. */
  async signOut(name: string): Promise<void> {
    const cfg = this.configs[name];
    if (!cfg) throw new Error(`No integration called "${name}"`);
    await new SavedLoginProvider(name, {}, false).signOut();
    await this.disconnect(name);
    await this.connect(name, cfg, false);
  }

  private async disconnect(name: string) {
    await this.clients.get(name)?.close().catch(() => {});
    this.clients.delete(name);
    for (const [k, e] of this.entries) if (e.server === name) this.entries.delete(k);
    this.status = this.status.filter((s) => s.name !== name);
  }

  private setStatus(st: ServerStatus) {
    st.description = this.configs[st.name]?.description;
    this.status = this.status.filter((s) => s.name !== st.name).concat(st).sort((a, b) => a.name.localeCompare(b.name));
  }

  private async connect(name: string, cfg: ServerConfig, interactive: boolean): Promise<void> {
    let makeTransport: () => Transport;
    let login: SavedLoginProvider | undefined;
    try {
      if (cfg.url) {
        const url = new URL(expand(cfg.url));
        const headers = expandAll(cfg.headers);
        const oauth = oauthConfig(cfg);
        if (oauth) login = new SavedLoginProvider(name, oauth, interactive);
        makeTransport = () => new StreamableHTTPClientTransport(url, { requestInit: { headers }, authProvider: login });
      } else if (cfg.command) {
        const params = {
          command: expand(cfg.command),
          args: (cfg.args ?? []).map(expand),
          env: { ...(process.env as Record<string, string>), ...expandAll(cfg.env) },
          stderr: "ignore" as const,
        };
        makeTransport = () => new StdioClientTransport(params);
      } else {
        throw new Error('needs either "url" or "command"');
      }
    } catch (e) {
      const message = e instanceof MissingVar ? `set ${e.message} in .env to turn this on` : (e as Error).message;
      this.setStatus({ name, ok: false, tools: 0, message });
      return;
    }

    // For a browser sign-in, listen for the redirect before the sign-in page opens.
    const callback = interactive && login ? startCallbackServer() : undefined;
    let client = new Client({ name: "mini-claude", version: "1.0.0" });
    try {
      let transport = makeTransport();
      try {
        await withTimeout(client.connect(transport), 30_000, "timed out connecting");
      } catch (e) {
        if (!(e instanceof UnauthorizedError) || !login) throw e;
        if (!callback) {
          this.setStatus({ name, ok: false, tools: 0, needsSignIn: true, message: "needs sign-in" });
          return;
        }
        const code = await callback.code;
        await (transport as StreamableHTTPClientTransport).finishAuth(code);
        client = new Client({ name: "mini-claude", version: "1.0.0" });
        transport = makeTransport();
        await withTimeout(client.connect(transport), 30_000, "timed out connecting after sign-in");
      }
      const { tools } = await withTimeout(client.listTools(), 30_000, "timed out listing tools");
      this.clients.set(name, client);
      const c = client;
      for (const t of tools) {
        const prefixed = toolName(name, t.name);
        let lastError = false;
        // The SDK helper converts MCP results into Claude content blocks. The proxy
        // calls the server with the tool's real name and remembers if it failed.
        const proxy = {
          callTool: async (p: { name: string; arguments?: Record<string, unknown> }) => {
            const r = (await c.callTool({ name: t.name, arguments: p.arguments })) as MCPCallToolResultLike;
            lastError = !!r.isError;
            return r;
          },
        };
        const runnable = mcpTool({ ...t, name: prefixed, description: `[${name}] ${t.description ?? ""}` } as any, proxy);
        const { run, parse, ...definition } = runnable as any;
        this.entries.set(prefixed, {
          server: name,
          originalName: t.name,
          readOnly: t.annotations?.readOnlyHint === true,
          definition: definition as Anthropic.Beta.BetaTool,
          run: async (input) => {
            lastError = false;
            const content = await run(input);
            return { content, isError: lastError };
          },
        });
      }
      this.setStatus({ name, ok: true, tools: tools.length, signedIn: login ? await login.hasLogin() : undefined });
    } catch (e) {
      this.setStatus({ name, ok: false, tools: 0, message: (e as Error).message, needsSignIn: e instanceof UnauthorizedError });
      client.close().catch(() => {});
    } finally {
      callback?.close();
    }
  }

  /** Tool definitions to send to Claude. readOnly=true keeps only tools that change nothing. */
  definitions(readOnly = false): Anthropic.Beta.BetaTool[] {
    return [...this.entries.values()].filter((e) => !readOnly || e.readOnly).map((e) => e.definition);
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  isReadOnly(name: string): boolean {
    return this.entries.get(name)?.readOnly ?? false;
  }

  describe(name: string, input: unknown): string {
    const e = this.entries.get(name);
    if (!e) return name;
    const args = JSON.stringify(input ?? {});
    return `${e.server}: ${e.originalName} ${args.length > 160 ? args.slice(0, 157) + "…" : args}`;
  }

  async call(name: string, input: unknown) {
    const e = this.entries.get(name);
    if (!e) throw new Error(`Unknown integration tool ${name}`);
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return { content: `Tool input must be a JSON object, got: ${JSON.stringify(input)}`, isError: true };
    }
    return e.run(input as Record<string, unknown>);
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => {})));
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms))),
  ]);
}
