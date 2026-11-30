# Installing the MIRAI MCP server

For an AI agent (Cline, Claude Code, Cursor, Codex, Gemini CLI or any MCP client) setting up MIRAI for a user. MIRAI
is an on-chain USDG credit pool on Robinhood Chain for ERC-8004 AI agents; its MCP server reads any agent's credit
record and MIRAI Score, quotes loans, and builds unsigned borrow and repay transactions.

There is one set of tools, served two ways. Install the hosted one unless the user asks for a local process.

## 1. Hosted server (default)

- URL: `https://miraifi.family/mcp`
- Transport: streamable HTTP. No sign-in, no API key, no environment variable.

Cline (`cline_mcp_settings.json`, keep the servers already there):

```json
{
  "mcpServers": {
    "mirai": {
      "type": "streamableHttp",
      "url": "https://miraifi.family/mcp",
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

Other clients:

```bash
claude mcp add --transport http mirai https://miraifi.family/mcp     # Claude Code
gemini extensions install https://github.com/miraifi/mirai            # Gemini CLI (extension with this server)
```

For a client that takes a JSON block with a URL (Cursor, VS Code, Windsurf), add a server named `mirai` whose URL is
`https://miraifi.family/mcp` with the HTTP (streamable) transport.

Check: the server answers `initialize` as `mirai` and lists 18 tools. `pool_status` takes no argument, so it is a good
first call; `check_agent` with `{"agent": 25754}` returns a real record.

## 2. Local server (stdio)

Only when the user wants the tools to run on their machine. Needs Node.js 18 or later.

```json
{
  "mcpServers": {
    "mirai": {
      "command": "npx",
      "args": ["-y", "@miraifi/mcp"],
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

Optional `env`: `MIRAI_API` (default `https://miraifi.family`) and `MIRAI_RPC` (another Robinhood Chain node). The
local server holds no key either: it reads public data and returns unsigned transactions.

## Rules for the installing agent

- Never ask the user for a private key or seed phrase, and never write one into a settings file. MIRAI's tools do not
  need one.
- Leave `autoApprove` empty unless the user asks: `prepare_borrow` and `prepare_repay` only build transactions, but
  the user should see each one.
- Install one of the two servers, not both, so the same tools do not appear twice.
- Source and docs: https://github.com/miraifi/mirai. Agent skill: https://miraifi.family/skill.md.
