import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFile, rm, mkdtemp, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";
import { createClient, type FetchLike } from "./client.js";
import { MAX_IMAGE_BYTES } from "./tools.js";
import { VERSION } from "./version.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);

/** A connected MCP client over a no-wallet server whose fetches are recorded stubs. */
async function connect(plainResponse: () => Response = () => new Response(JSON.stringify({ vendor: "Cafe" }))) {
  const calls: string[] = [];
  const record =
    (kind: string, respond: () => Response): FetchLike =>
    async (url) => {
      calls.push(`${kind} ${url}`);
      return respond();
    };
  const client = createClient({
    baseUrl: "https://api.invalid",
    accountId: null,
    plainFetch: record("plain", plainResponse),
    payFetch: async () => {
      calls.push("pay");
      throw new Error("XPENSLI_WALLET_PRIVATE_KEY is not set");
    },
    hasWallet: false,
  });
  const server = createServer(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return { mcp, calls, close: () => mcp.close() };
}

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]).text;

test("the reported server version is package.json's version", async () => {
  assert.equal(VERSION, pkg.version);
  const { mcp, close } = await connect();
  try {
    assert.deepEqual(mcp.getServerVersion(), { name: "xpensli", version: pkg.version });
  } finally {
    await close();
  }
});

test("tools/list: six tools, no xpensli_provision_account, no account-linking text", async () => {
  const { mcp, close } = await connect();
  try {
    const { tools } = await mcp.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "xpensli_annual_report",
      "xpensli_categorize_receipt",
      "xpensli_export_csv",
      "xpensli_monthly_report",
      "xpensli_process_receipt",
      "xpensli_query_expenses",
    ]);
    const all = JSON.stringify(tools);
    assert.doesNotMatch(all, /provision|linked|account_id|Gmail/i);
  } finally {
    await close();
  }
});

test("no wallet: categorize returns the free result", async () => {
  const { mcp, calls, close } = await connect();
  try {
    const r = await mcp.callTool({ name: "xpensli_categorize_receipt", arguments: { image_url: "https://x.invalid/r.png" } });
    assert.notEqual(r.isError, true);
    assert.match(text(r), /"vendor": "Cafe"/);
    assert.deepEqual(calls, ["plain https://api.invalid/api/agent/v1/categorize"]);
  } finally {
    await close();
  }
});

test("no wallet: a 402 on categorize says the free calls are used up and how to add a wallet", async () => {
  const { mcp, close } = await connect(() => new Response(JSON.stringify({ x402Version: 1, accepts: [] }), { status: 402 }));
  try {
    const r = await mcp.callTool({ name: "xpensli_categorize_receipt", arguments: { image_url: "https://x.invalid/r.png" } });
    assert.equal(r.isError, true);
    assert.match(text(r), /free .*calls are used up/i);
    assert.match(text(r), /XPENSLI_WALLET_PRIVATE_KEY/);
  } finally {
    await close();
  }
});

test("no wallet: paid tools keep their clear missing-wallet error", async () => {
  const { mcp, close } = await connect();
  try {
    const r = await mcp.callTool({ name: "xpensli_query_expenses", arguments: { query: "meals?" } });
    assert.equal(r.isError, true);
    assert.match(text(r), /XPENSLI_WALLET_PRIVATE_KEY is not set/);
  } finally {
    await close();
  }
});

test("a non-image or oversized image_path is refused and nothing is sent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "xpensli-mcp-test-"));
  const { mcp, calls, close } = await connect();
  try {
    const notImage = join(dir, "notes.jpg");
    await writeFile(notImage, "not an image");
    const big = join(dir, "big.png");
    await writeFile(big, PNG);
    await truncate(big, MAX_IMAGE_BYTES + 1);

    for (const tool of ["xpensli_categorize_receipt", "xpensli_process_receipt"]) {
      const r1 = await mcp.callTool({ name: tool, arguments: { image_path: notImage } });
      assert.equal(r1.isError, true);
      assert.match(text(r1), /not a JPEG, PNG, WebP or GIF/);
      const r2 = await mcp.callTool({ name: tool, arguments: { image_path: big } });
      assert.equal(r2.isError, true);
      assert.match(text(r2), /limit is 10\.0 MB/);
    }
    assert.deepEqual(calls, [], "no request may be made for a refused file");
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});
