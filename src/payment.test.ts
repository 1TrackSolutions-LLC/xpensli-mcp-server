import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { buildPayFetch, unconfiguredPayFetch } from "./payment.js";
import type { XpensliConfig } from "./config.js";

/**
 * A throwaway key generated in memory for this test run only. It holds nothing,
 * is never printed, and is never written anywhere. Signing is local; the stub
 * fetch below stands in for the API, and global fetch is made to throw so no
 * request can leave the process.
 */
function throwawayConfig(): XpensliConfig {
  return {
    baseUrl: "https://api.invalid",
    accountId: null,
    network: "base-sepolia",
    privateKey: `0x${randomBytes(32).toString("hex")}`,
    maxUsdcPerCall: 1,
  };
}

function header(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers as HeadersInit | undefined).get(name);
}

const realFetch = globalThis.fetch;
function blockNetwork(): void {
  globalThis.fetch = (async () => {
    throw new Error("network access is not allowed in tests");
  }) as typeof fetch;
}
function restoreNetwork(): void {
  globalThis.fetch = realFetch;
}

test("with a wallet, the first request carries no X-PAYMENT — a free result is returned unpaid", async () => {
  blockNetwork();
  try {
    const calls: (RequestInit | undefined)[] = [];
    const base = (async (_input: string, init?: RequestInit) => {
      calls.push(init);
      return new Response(JSON.stringify({ vendor: "Cafe" }), { status: 200 });
    }) as unknown as typeof fetch;
    const payFetch = await buildPayFetch(throwawayConfig(), base);
    const res = await payFetch("https://api.invalid/api/agent/v1/categorize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1, "a free answer needs no retry");
    assert.equal(header(calls[0], "x-payment"), null, "the first request must not be paid");
  } finally {
    restoreNetwork();
  }
});

test("with a wallet, a payment is signed only after a 402, on the retry", async () => {
  blockNetwork();
  try {
    const calls: (RequestInit | undefined)[] = [];
    const challenge = {
      x402Version: 1,
      error: "X-PAYMENT header is required",
      accepts: [
        {
          scheme: "exact",
          network: "base-sepolia",
          maxAmountRequired: "40000",
          resource: "https://api.invalid/api/agent/v1/categorize",
          description: "categorize",
          mimeType: "application/json",
          payTo: "0x000000000000000000000000000000000000dEaD",
          maxTimeoutSeconds: 60,
          asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          extra: { name: "USDC", version: "2" },
        },
      ],
    };
    const base = (async (_input: string, init?: RequestInit) => {
      calls.push(init);
      return calls.length === 1
        ? new Response(JSON.stringify(challenge), { status: 402 })
        : new Response(JSON.stringify({ vendor: "Cafe" }), { status: 200 });
    }) as unknown as typeof fetch;
    const payFetch = await buildPayFetch(throwawayConfig(), base);
    const res = await payFetch("https://api.invalid/api/agent/v1/categorize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(header(calls[0], "x-payment"), null, "first request unpaid");
    assert.ok(header(calls[1], "x-payment"), "the retry after the 402 carries the payment");
  } finally {
    restoreNetwork();
  }
});

test("without a wallet, the payer refuses before sending anything", async () => {
  await assert.rejects(() => unconfiguredPayFetch()("https://api.invalid/x"), /XPENSLI_WALLET_PRIVATE_KEY is not set/);
});
