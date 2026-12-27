# Sagasu MCP server

MCP server for [Sagasu](https://sagasu.ai/?utm_source=github&utm_medium=readme&utm_campaign=sagasu_mcp&utm_content=top_link). Ask your own questions about what a website visitor will do next, in English, Japanese or Chinese, and get a probability for each one while the visit is still in progress.

[![mokenlogic/sagasu-mcp MCP server](https://glama.ai/mcp/servers/mokenlogic/sagasu-mcp/badges/score.svg)](https://glama.ai/mcp/servers/mokenlogic/sagasu-mcp)

- npm: [`@mokenlogic/sagasu-mcp`](https://www.npmjs.com/package/@mokenlogic/sagasu-mcp)
- Transport: stdio
- Needs: Node 18+, a Sagasu API key

## Install

Get a free key at [console.sagasu.ai](https://console.sagasu.ai/?utm_source=github&utm_medium=readme&utm_campaign=sagasu_mcp&utm_content=console_link) (15M input tokens per workspace per UTC calendar month; see [pricing](https://sagasu.ai/docs/pricing.md)), then add the server to your client.

**Claude Code**

```bash
claude mcp add sagasu --env SAGASU_API_KEY=sg_live_your_key_here -- npx -y @mokenlogic/sagasu-mcp
```

**Claude Desktop, Cursor, Codex and other clients** (JSON config)

```json
{
  "mcpServers": {
    "sagasu": {
      "command": "npx",
      "args": ["-y", "@mokenlogic/sagasu-mcp"],
      "env": { "SAGASU_API_KEY": "sg_live_your_key_here" }
    }
  }
}
```

## Tools

| Tool | What it does |
| --- | --- |
| `sagasu_health_check` | Checks that the API is up. Works without a key |
| `sagasu_predict_intent` | Sends 1–16 questions about a visit and returns a probability per question, whether events can verify it, and token usage |
| `sagasu_compile_question` | Shows how Sagasu reads a question and whether recorded events can verify it |
| `sagasu_get_report` | Fetches measured accuracy for a connected site: per-question ROC AUC and calibration |
| `sagasu_get_utm_cohorts` | Fetches predicted and actual behavior grouped by UTM tag |
| `sagasu_generate_probe` | Generates the browser probe snippet and a server proxy for `shopify`, `nextjs` or `html` |

## Things to try

- "Check whether 'Will this visitor open the pricing page?' can be verified from events."
- "Generate the Sagasu probe and proxy for my Next.js site example.com."
- "Show the UTM cohorts for example.com over the last 24 hours."

## Data and privacy

The server sends what you pass to the tools to `https://api.sagasu.ai` and nothing else. Do not pass names, emails, phone numbers, IP addresses or order details; requests with leftover personal data are rejected. See the [privacy policy](https://sagasu.ai/privacy).

## Reading the results

- A probability is an estimate. Check `verifiable_against_events`; when it is `false` the question cannot be checked against recorded events.
- When `bot_filtered` is `true` the request is not billed and should not trigger any action.
- Accuracy depends on the site, the question and traffic volume.

## Develop

```bash
npm install
npm run build
npm test
```

Working site examples are in [mokenlogic/sagasu-starters](https://github.com/mokenlogic/sagasu-starters).

## License

MIT for this package. Use of the hosted Sagasu API is subject to the [Sagasu Terms of Service](https://sagasu.ai/terms).
