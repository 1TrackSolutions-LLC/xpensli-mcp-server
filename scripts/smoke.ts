/**
 * Live smoke test — exercises the real x402 payment path against a deployed
 * xpensli. Intended for base-sepolia (testnet USDC) so it costs nothing real.
 *
 * Run (testnet, against the develop preview):
 *   XPENSLI_BASE_URL=https://xpensli-git-develop-eforks-projects.vercel.app \
 *   XPENSLI_NETWORK=base-sepolia \
 *   XPENSLI_WALLET_PRIVATE_KEY=0x… \
 *   VERCEL_BYPASS_SECRET=…            # only needed for protected preview deploys
 *   npm run smoke
 *
 * Categorize mode (free calls, then a paid one):
 *   npm run smoke -- categorize /absolute/path/to/receipt.jpg
 * calls categorize until one settles a payment (at most SMOKE_MAX_CALLS, default
 * 7), printing for each call whether it was free or paid. With no wallet set it
 * stops at the first 402 and prints the "free calls used up" message.
 *
 * This is a dev utility, not shipped in the published package.
 */
import { loadConfig } from "../src/config.js";
import { buildPayFetch, unconfiguredPayFetch } from "../src/payment.js";
import { createClient, type FetchLike } from "../src/client.js";
import { resolveImage } from "../src/tools.js";

const BYPASS = process.env.VERCEL_BYPASS_SECRET;

/** Wrap a fetch to append the Vercel deployment-protection bypass (preview only). */
function withBypass(base: typeof fetch): typeof fetch {
  if (!BYPASS) return base;
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    url.searchParams.set("x-vercel-protection-bypass", BYPASS);
    url.searchParams.set("x-vercel-set-bypass-cookie", "true");
    return base(url.toString(), {
      ...init,
      headers: { ...(init?.headers ?? {}), "x-vercel-protection-bypass": BYPASS },
    });
  }) as typeof fetch;
}

async function main(): Promise<void> {
  const config = loadConfig();
  console.error("[smoke] config:", {
    baseUrl: config.baseUrl,
    network: config.network,
    account: config.accountId ?? "unset",
    wallet: config.privateKey ? "set" : "MISSING",
    maxUsdcPerCall: config.maxUsdcPerCall,
    bypass: BYPASS ? "on" : "off",
  });

  const baseFetch = withBypass(fetch);
  const payFetch = config.privateKey ? await buildPayFetch(config, baseFetch) : unconfiguredPayFetch();
  const client = createClient({
    baseUrl: config.baseUrl,
    accountId: config.accountId,
    plainFetch: ((input, init) => baseFetch(input as string, init)) as FetchLike,
    payFetch,
    hasWallet: Boolean(config.privateKey),
  });

  const [mode, imagePath] = process.argv.slice(2);
  if (mode === "categorize") {
    if (!imagePath) throw new Error("usage: npm run smoke -- categorize /absolute/path/to/receipt.jpg");
    const image = await resolveImage({ image_path: imagePath });
    const max = Number(process.env.SMOKE_MAX_CALLS ?? "7");
    for (let i = 1; i <= max; i++) {
      console.error(`\n[smoke] categorize call ${i}…`);
      const r = await client.categorize(image);
      console.error(`[smoke] ${r.settlementTx ? `PAID, settlementTx ${r.settlementTx}` : "free (no settlement)"}`);
      console.log(JSON.stringify(r.data, null, 2));
      if (r.settlementTx) {
        console.error("\n[smoke] ✓ free call(s) then a paid call succeeded.");
        return;
      }
    }
    console.error(`\n[smoke] ${max} calls, none paid — raise SMOKE_MAX_CALLS to reach a paid call.`);
    return;
  }

  console.error("\n[smoke] calling xpensli_query_expenses (paid)…");
  const r = await client.query({ query: "How much did I spend on meals this year?" });
  console.error(`[smoke] settlementTx: ${r.settlementTx ?? "(none)"}`);
  console.error("[smoke] response:");
  console.log(JSON.stringify(r.data, null, 2));
  console.error("\n[smoke] ✓ paid round-trip succeeded.");
}

main().catch((err) => {
  console.error("[smoke] ✗ failed:", err);
  process.exit(1);
});
