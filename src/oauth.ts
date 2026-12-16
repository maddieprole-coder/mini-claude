// Browser sign-in (OAuth) for integrations such as Gmail, Google Drive, Linear, Notion.
// Logins are saved in data/oauth/<server>.json on this computer only (data/ is git-ignored).
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { exec } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface OAuthConfig {
  /** Your own OAuth app's client ID. Leave out for services that register the app automatically. */
  clientId?: string;
  clientSecret?: string;
  /** Permissions to ask for. Leave out to use what the service asks for. */
  scopes?: string[];
  /** Extra query parameters for the sign-in page, e.g. Google's access_type=offline. */
  authParams?: Record<string, string>;
}

const OAUTH_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "oauth");
export const CALLBACK_PORT = Number(process.env.MINI_CLAUDE_OAUTH_PORT ?? 8976);
export const REDIRECT_URL = `http://127.0.0.1:${CALLBACK_PORT}/callback`;

interface Saved {
  tokens?: OAuthTokens;
  client?: OAuthClientInformationMixed;
  codeVerifier?: string;
  discovery?: unknown;
}

export class SavedLoginProvider implements OAuthClientProvider {
  /** Set when the service needs the user to sign in in a browser. */
  pendingAuthUrl: URL | undefined;
  private file: string;
  private data: Saved = {};
  private loaded = false;

  constructor(
    private server: string,
    private cfg: OAuthConfig,
    private interactive: boolean,
  ) {
    this.file = path.join(OAUTH_DIR, `${server.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
  }

  private async load(): Promise<Saved> {
    if (!this.loaded) {
      try {
        this.data = JSON.parse(await fs.readFile(this.file, "utf8"));
      } catch {
        this.data = {};
      }
      this.loaded = true;
    }
    return this.data;
  }

  private async save(patch: Partial<Saved>): Promise<void> {
    await this.load();
    Object.assign(this.data, patch);
    await fs.mkdir(OAUTH_DIR, { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
  }

  async hasLogin(): Promise<boolean> {
    return !!(await this.load()).tokens;
  }

  get redirectUrl() {
    return REDIRECT_URL;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Mini Claude",
      redirect_uris: [REDIRECT_URL],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: this.cfg.clientSecret ? "client_secret_post" : "none",
      ...(this.cfg.scopes?.length ? { scope: this.cfg.scopes.join(" ") } : {}),
    };
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    if (this.cfg.clientId) {
      return {
        client_id: this.cfg.clientId,
        ...(this.cfg.clientSecret ? { client_secret: this.cfg.clientSecret } : {}),
        token_endpoint_auth_method: this.cfg.clientSecret ? "client_secret_post" : "none",
      } as OAuthClientInformationMixed;
    }
    return (await this.load()).client;
  }

  async saveClientInformation(client: OAuthClientInformationMixed) {
    await this.save({ client });
  }

  async tokens() {
    return (await this.load()).tokens;
  }

  async saveTokens(tokens: OAuthTokens) {
    const old = (await this.load()).tokens;
    // Some services (Google) send a refresh token only the first time; keep it.
    await this.save({ tokens: { ...tokens, refresh_token: tokens.refresh_token ?? old?.refresh_token } });
  }

  async redirectToAuthorization(url: URL) {
    if (this.cfg.scopes?.length) url.searchParams.set("scope", this.cfg.scopes.join(" "));
    for (const [k, v] of Object.entries(this.cfg.authParams ?? {})) url.searchParams.set(k, v);
    this.pendingAuthUrl = url;
    if (this.interactive) {
      console.log(`\nSign in to ${this.server} in your browser. If it doesn't open, visit:\n${url}\n`);
      openBrowser(url.toString());
    }
  }

  async saveCodeVerifier(codeVerifier: string) {
    await this.save({ codeVerifier });
  }

  async codeVerifier() {
    const v = (await this.load()).codeVerifier;
    if (!v) throw new Error("No sign-in in progress");
    return v;
  }

  async saveDiscoveryState(state: any) {
    await this.save({ discovery: state });
  }

  async discoveryState() {
    return (await this.load()).discovery as any;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    await this.load();
    if (scope === "all") this.data = {};
    if (scope === "client") delete this.data.client;
    if (scope === "tokens") delete this.data.tokens;
    if (scope === "verifier") delete this.data.codeVerifier;
    if (scope === "discovery") delete this.data.discovery;
    await this.save({});
  }

  /** Forget this login. */
  async signOut() {
    await fs.rm(this.file, { force: true });
    this.data = {};
  }
}

export function openBrowser(url: string) {
  const cmd =
    process.platform === "darwin" ? `open "${url}"` : process.platform === "win32" ? `start "" "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {}); // if it fails, the URL is printed for the user anyway
}

/**
 * Listen on http://127.0.0.1:<port>/callback for the browser to come back with ?code=…
 * Start it before opening the sign-in page so a fast redirect isn't missed.
 */
export function startCallbackServer(timeoutMs = 5 * 60_000): { code: Promise<string>; close(): void } {
  let server: http.Server;
  let timer: NodeJS.Timeout;
  const close = () => {
    clearTimeout(timer);
    server?.close();
  };
  const code = new Promise<string>((resolve, reject) => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", REDIRECT_URL);
      if (url.pathname !== "/callback") return res.writeHead(404).end();
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
        `<body style="font-family:system-ui;padding:40px"><h2>${code ? "✓ Signed in" : "Sign-in failed"}</h2>` +
          `<p>${code ? "You can close this tab and go back to Mini Claude." : String(error ?? "No code returned").replace(/[<>&]/g, "")}</p></body>`,
      );
      close();
      if (code) resolve(code);
      else reject(new Error(`Sign-in failed: ${error ?? "no code returned"}`));
    });
    timer = setTimeout(() => {
      close();
      reject(new Error("Timed out waiting for sign-in (5 minutes)"));
    }, timeoutMs);
    server.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`Couldn't listen on port ${CALLBACK_PORT} for the sign-in: ${e.message}`));
    });
    server.listen(CALLBACK_PORT, "127.0.0.1");
  });
  code.catch(() => {}); // handled by whoever awaits it
  return { code, close };
}
