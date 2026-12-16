# Mini Claude

Your own small Claude Code and Claude chat, living in this repo.

| What | Command | What it does |
|---|---|---|
| **Mini Claude Code** | `npm run code` | A coding agent in your terminal. It can look through your project, read and edit files, and run commands. It asks you first before it changes a file or runs a command. |
| **Mini Claude Chat** | `npm run chat` | A chat page in your browser at http://localhost:3000, like claude.ai. It can search the web and look things up in your integrations. |

Both use **Claude Opus 5.5** through the Claude API.

## Setup (one time)

You need [Node.js 22+](https://nodejs.org).

```bash
npm install
```

Then sign in to the Claude API (this uses a Claude Console account at platform.claude.com, which is separate from a claude.ai subscription and is billed per use):

```bash
ant auth login        # recommended: browser sign-in, no key to copy
```

**Or** use an API key: copy `.env.example` to `.env` and paste your key after `ANTHROPIC_API_KEY=`. `.env` is git-ignored, so your key won't be committed.

## Using Mini Claude Code

Run it from the folder you want it to work on:

```bash
npm run code
```

```
✻ Mini Claude Code
> add a dark mode toggle to the booking page

  ⏺ List files in .
  ⏺ Read src/booking.html
● Edit src/booking.html
- <body>
+ <body class="theme-light">
  Allow? [y]es / [n]o / [a]lways for edit_file:
```

- `y`: allow this once · `n`: say no (Claude will ask what you want instead) · `a`: always allow this kind of action for this session
- `/clear` starts over · `/exit` quits
- `npm run code -- --yes` skips all approval prompts. Use it with care.

To work on a different folder, set `MINI_CLAUDE_ROOT=/path/to/project`.

**What it can do:** `list_files`, `read_file`, `search` (regex over file contents), `write_file`, `edit_file`, `run_command`.
It can't read or write files outside the project folder. `run_command` runs real shell commands on your machine, so read each one before you approve it.

## Using Mini Claude Chat

```bash
npm run chat
```

Open http://localhost:3000. The server only listens on your own computer by default. Conversations are kept in memory until you restart the server or click **New chat**.

## Integrations (GitHub and more)

Mini Claude connects to other services through **MCP** (Model Context Protocol), the same system Claude Code uses. The servers are listed in [`mcp.json`](mcp.json), which uses the same format as Claude Code's `.mcp.json`.

**Web search and web page reading** are always on. They need no setup.

**GitHub** is set up already. To turn it on:
1. Create a token at https://github.com/settings/personal-access-tokens. Give it access to the repos you want and the permissions you want Claude to have, e.g. Contents, Issues and Pull requests.
2. Add it to `.env`: `GITHUB_TOKEN=github_pat_...`
3. Restart. You'll see `integrations: github ✓` when Mini Claude Code starts.

Then you can ask things like *"what open issues do I have on the booking portal?"* or *"open a PR with this fix"*.

**More integrations** are already in `mcp.json`, switched off. To use one, delete its `"disabled": true` line:

| Name | What it does | How you connect |
|---|---|---|
| `gmail` | Search, read and draft emails | Browser sign-in (one-time Google setup below) |
| `drive` | Search and read Google Drive files | Browser sign-in (one-time Google setup below) |
| `linear` | Linear issues and projects | Browser sign-in |
| `notion` | Search and edit Notion pages | Browser sign-in |
| `sentry` | Sentry errors and issues | Browser sign-in |
| `browser` | Opens and clicks through web pages in a real browser | nothing |
| `docs` | Up-to-date docs for code libraries | nothing |
| `stripe` | Customers, invoices, payment links | `STRIPE_SECRET_KEY` in `.env` (use a test or restricted key) |
| `supabase` | Database tables and SQL (read-only by default) | `SUPABASE_ACCESS_TOKEN` in `.env` |

### Signing in with your browser

For services marked "Browser sign-in", sign in once with **any** of these:
- `npm run connect` signs in to everything that needs it. Your browser opens; approve access, then come back.
- In Mini Claude Code, type `/connect gmail` (or `/signout gmail`).
- On the chat page, open **Integrations** and click **Sign in**.

Your login is saved in `data/oauth/` on your computer (git-ignored, never committed). It renews itself, so you normally sign in only once. `npm run connect -- --signout gmail` forgets it.

### Gmail and Google Drive (one-time setup)

Google doesn't let apps register themselves, so you need your own free "sign-in app" in Google Cloud. It takes about 5 minutes:

1. Go to https://console.cloud.google.com and create a project (any name).
2. In **APIs & Services → Library**, search for and enable the Gmail and Google Drive MCP APIs. Enable the regular Gmail API and Google Drive API too.
3. In **APIs & Services → OAuth consent screen**, choose **External**, fill in the app name and your email, and add **your own Gmail address as a test user**.
4. In **APIs & Services → Credentials**, click **Create credentials → OAuth client ID**, and choose **Desktop app**.
5. Copy the client ID and secret into `.env`:
   ```
   GOOGLE_CLIENT_ID=1234-abc.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=GOCSPX-...
   ```
6. In `mcp.json`, remove `"disabled": true` from `gmail` and/or `drive`, then run `npm run connect`.

Google shows a "Google hasn't verified this app" warning. That's expected for your own private app: click **Continue**.

If something doesn't match these steps, Google's own guides are the reference: [Gmail MCP server](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server) · [Drive MCP server](https://developers.google.com/workspace/drive/api/guides/configure-mcp-server). If Google asks for specific permissions, add them to the server's `"oauth"` block in `mcp.json` as `"scopes": ["https://www.googleapis.com/auth/gmail.readonly"]`.

**Adding any other service:** most services publish an MCP server. Add it to `mcp.json` in one of these forms:

```json
"name": { "url": "https://example.com/mcp", "oauth": true }
"name": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${MY_TOKEN}" } }
"name": { "command": "npx", "args": ["-y", "some-mcp-server"], "env": { "API_KEY": "${MY_TOKEN}" } }
```

The first form is for services with browser sign-in. If the service needs its own app registration (like Google), use `"oauth": { "clientId": "${MY_CLIENT_ID}", "clientSecret": "${MY_CLIENT_SECRET}" }`. `${MY_TOKEN}` is read from `.env`, so tokens never go in `mcp.json`. A server whose token isn't set is skipped and the app tells you which variable to set.

**Safety:**
- In **Mini Claude Code**, any integration action that changes something (creating an issue, merging a PR, sending a message) asks you first, the same as file edits. Lookups that the service marks as read-only run without asking.
- The **chat page** has no approval prompts, so it only gets the read-only lookups. Use Mini Claude Code for actions.
- Type `/integrations` in Mini Claude Code to see what's connected.

Note: integrations you connect here are separate from the connectors in your claude.ai account. You sign in to each one again here.

## Your old Claude history

You can import your past Claude chats and Claude Code sessions, then search and reopen them from the **History** button on the chat page.

**Claude Code sessions** (the ones saved on this computer):

```bash
npm run import
```

**claude.ai chats**: go to claude.ai → Settings → Privacy → **Export data**. You get an email with a `.zip` file. Download it, then run:

```bash
npm run import -- ~/Downloads/your-export.zip
```

Then run `npm run chat` and click **History**:
- Search finds words in titles and in every message. Matches are highlighted.
- The **All / Chats / Code** tabs filter by where the conversation came from.
- Click a conversation to read it. Type a reply (or click **Continue this chat**) and Claude picks it up with the old conversation as context.

You can run the import again at any time. It updates conversations you already imported and doesn't add duplicates.

Your history is saved in `data/history.json` on your computer only. `data/` is git-ignored, so it's never committed or pushed.

## Settings

Put these in `.env` (all optional):

| Variable | Default | Meaning |
|---|---|---|
| `MINI_CLAUDE_MODEL` | `claude-opus-5-5` | Which Claude model to use |
| `MINI_CLAUDE_EFFORT` | `high` | How hard the coding agent thinks: `low` `medium` `high` `xhigh` `max` |
| `MINI_CLAUDE_CHAT_EFFORT` | `low` | Same, for chat (lower = faster replies) |
| `MINI_CLAUDE_ROOT` | current folder | Project folder the agent may touch |
| `PORT` | `3000` | Chat page port |

## How it works

```
src/
  config.ts       model, effort, API client
  tools.ts        the agent's tools + safety checks (stays inside the project folder)
  agent.ts        the agent loop: ask Claude → run the tools it asks for → send results back → repeat
  integrations.ts connects to the MCP servers in mcp.json (GitHub, …)
  oauth.ts        browser sign-in for integrations; saves logins in data/oauth/
  connect.ts      the `npm run connect` command
  cli.ts          terminal UI for the agent, with approval prompts
  chat-server.ts  small web server for the chat page (streams replies, serves history)
  history.ts      reads claude.ai exports and Claude Code logs; searches imported history
  import-history.ts  the `npm run import` command
public/
  index.html      the chat page
```

Some details:
- Replies stream in as Claude writes them.
- Prompt caching is on, so repeated context in long sessions costs less.
- If Claude declines a request on safety grounds, the API automatically retries it on a fallback model (`fallbacks: "default"`, a beta feature). To turn this off, remove `betas` and `fallbacks` from the requests in `agent.ts` and `chat-server.ts`.

To add a new tool, add a schema, a definition and a `case` to `src/tools.ts`. If the tool changes anything, add it to `NEEDS_APPROVAL`.

`npm run typecheck` checks the code for type errors.
