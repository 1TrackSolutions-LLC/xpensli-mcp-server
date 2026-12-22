# @xpensli/mcp-server

MCP server for [xpensli](https://xpensli.app) — pay-per-call expense tools for AI agents, settled with [x402](https://www.x402.org) USDC micropayments on Base.

It exposes the xpensli agent API as MCP tools: categorize and file receipts, query expenses, and generate Schedule C reports. The server runs **locally** and holds your paying wallet: when a call has to be paid, it signs a USDC micropayment and it settles on-chain. No API keys, no sign-up, no subscription.

> Your wallet private key never leaves your machine. It is used only to sign x402 payment authorizations for the agent API calls you make.

## Tools

| Tool | Cost (USDC) | What it does |
|------|-------------|--------------|
| `xpensli_categorize_receipt` | first few calls a day free, then $0.04 | Extract & categorize a receipt (vendor, amount, date, Schedule C category) **without storing it**. The free calls need no wallet — start here. |
| `xpensli_process_receipt` | $0.05 | Extract & **file** a receipt, keeping it on the books in your wallet's xpensli account. |
| `xpensli_query_expenses` | $0.02 | Answer a natural-language question about your filed expenses. |
| `xpensli_monthly_report` | $0.10 | Monthly summary by category with deductible totals. |
| `xpensli_annual_report` | $0.25 | Full-year Schedule C breakdown + downloadable CSV. |
| `xpensli_export_csv` | $0.05 | Export receipts in a date range as a signed-URL CSV (link expires in 1 hour). |

The receipt tools take exactly one of `image_path` (a local file) or `image_url` (a public URL). A local file must be a JPEG, PNG, WebP or GIF of at most 10 MB; the server checks the file's actual contents (not its name) and refuses anything else, including directories and other non-regular files, without sending it.

Prices are the API's defaults and are advertised live in each x402 `402` challenge; `XPENSLI_MAX_USDC_PER_CALL` is a hard ceiling on any single payment.

## Free calls

`xpensli_categorize_receipt` has a small free allowance: a few calls per IP address per day, drawn from a shared daily pool. With no wallet configured, the server sends categorize requests unpaid; when the free calls are used up, the tool says so and tells you how to add a wallet. With a wallet configured, the free calls are still used first — a payment is signed only when the API asks for one.

Every other tool is paid and needs a wallet.

## Wallet

To use the paid tools, give the server the private key of a wallet holding USDC on Base mainnet (`base`). For testing, use `base-sepolia` with testnet USDC from [faucet.circle.com](https://faucet.circle.com).

**Use a dedicated wallet that holds only a small balance** — enough for the calls you expect to make, nothing more. The key sits in your MCP client's config file in plain text, so do not use a wallet that holds anything else.

There is no xpensli account to create. Your wallet **is** your account: the first receipt you file creates its xpensli account automatically, and everything you file belongs to that wallet. `xpensli_categorize_receipt` stores nothing and creates nothing.

## Configuration

All configuration is via environment variables:

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `XPENSLI_WALLET_PRIVATE_KEY` | for paid tools | — | Private key of the paying wallet (held locally; `0x` prefix optional). Unset = free categorize calls only. |
| `XPENSLI_NETWORK` | no | `base` | `base` (mainnet) or `base-sepolia` (testnet). |
| `XPENSLI_MAX_USDC_PER_CALL` | no | `1` | Hard per-call spend ceiling in USDC. |
| `XPENSLI_BASE_URL` | no | `https://xpensli.app` | Agent API origin (override for testing). |

### Claude Desktop

Edit `claude_desktop_config.json`:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "xpensli": {
      "command": "npx",
      "args": ["-y", "@xpensli/mcp-server"],
      "env": {
        "XPENSLI_WALLET_PRIVATE_KEY": "0x_private_key_of_a_dedicated_small_balance_wallet",
        "XPENSLI_NETWORK": "base",
        "XPENSLI_MAX_USDC_PER_CALL": "1",
        "XPENSLI_BASE_URL": "https://xpensli.app"
      }
    }
  }
}
```

Restart Claude Desktop. The six `xpensli_*` tools appear in the tools menu.

To try the free categorize calls first, leave out `XPENSLI_WALLET_PRIVATE_KEY` (or the whole `env` block).

### Cursor

Edit `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (per-project):

```json
{
  "mcpServers": {
    "xpensli": {
      "command": "npx",
      "args": ["-y", "@xpensli/mcp-server"],
      "env": {
        "XPENSLI_WALLET_PRIVATE_KEY": "0x_private_key_of_a_dedicated_small_balance_wallet",
        "XPENSLI_NETWORK": "base",
        "XPENSLI_MAX_USDC_PER_CALL": "1",
        "XPENSLI_BASE_URL": "https://xpensli.app"
      }
    }
  }
}
```

Then enable the **xpensli** server in Cursor → Settings → MCP.

## How payment works

Each call:

1. Goes to the xpensli agent API without payment. A free categorize call is answered right away.
2. Otherwise the API replies `402 Payment Required` with an x402 challenge (network, USDC asset, amount). The server signs a USDC authorization (≤ `XPENSLI_MAX_USDC_PER_CALL`) with your wallet and retries.
3. xpensli verifies, runs the work, settles on Base, and returns the result. The settlement transaction hash is included in the tool output.

Payment settles only on success: an error costs nothing. If a settlement fails after the work succeeded, you are **not** charged and no result is returned — retry with a fresh authorization, and do not raise the amount. The price is unchanged.

## Development

```bash
npm install
npm run build      # tsc → dist/
npm test           # unit tests (mocked payments)
npm run smoke      # live testnet round-trip (reads XPENSLI_* from env; see scripts/smoke.ts)
npm run smoke -- categorize /path/to/receipt.jpg   # free categorize calls, then a paid one
```

## License

MIT © 1Track Solutions LLC
