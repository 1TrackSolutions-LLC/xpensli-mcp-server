/**
 * Registers the xpensli tools on an MCP server. Result/error formatting and
 * image resolution are factored into exported helpers so they can be unit-tested
 * without spinning up the MCP transport.
 */
import { constants as fsConstants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { XpensliApiError, type CallResult, type XpensliClient } from "./client.js";

/** Render a successful call as text, appending the settlement tx when present. */
export function formatResult(result: CallResult): CallToolResult {
  const parts = [JSON.stringify(result.data, null, 2)];
  if (result.settlementTx) {
    parts.push(`\n[paid — settled on Base, tx ${result.settlementTx}]`);
  }
  return { content: [{ type: "text", text: parts.join("\n") }] };
}

/** Map any thrown error to a clear, agent-actionable tool error. */
export function formatError(err: unknown): CallToolResult {
  if (err instanceof XpensliApiError) {
    if (err.status === 403 && err.setupUrl) {
      return {
        content: [
          {
            type: "text",
            text:
              `The configured XPENSLI_ACCOUNT_ID needs setup before it can be used. Open this link, then retry:\n` +
              `${err.setupUrl}\n\n` +
              `(Unset XPENSLI_ACCOUNT_ID to use the paying wallet's own account, which needs no setup.)`,
          },
        ],
        isError: true,
      };
    }
    // The one response an agent reliably mishandles: the work SUCCEEDED, the
    // payment did not settle, so nothing was charged and no result came back.
    // Left to the generic branch an agent reads "402" and pays more, which is
    // exactly wrong — it needs a fresh authorization, not a bigger one.
    if (err.code === "settlement_failed") {
      return {
        content: [
          {
            type: "text",
            text:
              "The request was processed but payment settlement failed, so you were NOT charged " +
              "and no result was returned. Retry with a fresh payment authorization. Do not increase " +
              "the amount — the price is unchanged.",
          },
        ],
        isError: true,
      };
    }
    // Lead with the stable code — it is what an agent should branch on.
    const code = err.code ? `${err.code} ` : "";
    return {
      content: [
        {
          type: "text",
          text: `xpensli API error (${code}HTTP ${err.status}): ${JSON.stringify(err.body)}`,
        },
      ],
      isError: true,
    };
  }
  return {
    content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
    isError: true,
  };
}

/** Largest image the agent API accepts (decoded bytes). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * The image type from the file's first bytes, or null. The extension is never
 * trusted: an agent can be talked into passing any path, so only bytes that
 * really are an image are ever uploaded.
 */
export function sniffImageType(head: Uint8Array): "jpeg" | "png" | "webp" | "gif" | null {
  const at = (offset: number, bytes: number[]) =>
    head.length >= offset + bytes.length && bytes.every((b, i) => head[offset + i] === b);
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  if (at(0, [0xff, 0xd8, 0xff])) return "jpeg";
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (at(0, ascii("RIFF")) && at(8, ascii("WEBP"))) return "webp";
  if (at(0, ascii("GIF87a")) || at(0, ascii("GIF89a"))) return "gif";
  return null;
}

const MB = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;

/**
 * Read a local receipt image, refusing anything that is not a regular file of
 * at most MAX_IMAGE_BYTES whose bytes are JPEG, PNG, WebP or GIF. Nothing is
 * sent when it refuses.
 *
 * Symlinks are followed, but the target is held to the same rules. The checks
 * run on the opened descriptor (fstat), so the file cannot be swapped between
 * the check and the read. The pre-open stat keeps a FIFO or device from being
 * opened at all (opening a FIFO blocks).
 */
async function readImageFile(path: string): Promise<Buffer> {
  let pre;
  try {
    pre = await stat(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(`Cannot read image_path ${JSON.stringify(path)}: ${code ?? String(err)}. Nothing was sent.`);
  }
  if (!pre.isFile()) {
    throw new Error(`image_path ${JSON.stringify(path)} is not a regular file. Nothing was sent.`);
  }
  if (pre.size > MAX_IMAGE_BYTES) {
    throw new Error(
      `image_path is ${MB(pre.size)}; the limit is ${MB(MAX_IMAGE_BYTES)}. Nothing was sent. Resize or compress the image first.`,
    );
  }

  const fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`image_path ${JSON.stringify(path)} is not a regular file. Nothing was sent.`);
    }
    if (st.size > MAX_IMAGE_BYTES) {
      throw new Error(
        `image_path is ${MB(st.size)}; the limit is ${MB(MAX_IMAGE_BYTES)}. Nothing was sent. Resize or compress the image first.`,
      );
    }
    // Read at most one byte past the limit, in case the file grew after fstat.
    const buf = Buffer.alloc(Math.min(st.size, MAX_IMAGE_BYTES) + 1);
    let filled = 0;
    while (filled < buf.length) {
      const { bytesRead } = await fh.read(buf, filled, buf.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > MAX_IMAGE_BYTES) {
      throw new Error(`image_path is larger than ${MB(MAX_IMAGE_BYTES)}. Nothing was sent.`);
    }
    const data = buf.subarray(0, filled);
    if (!sniffImageType(data)) {
      throw new Error(
        `image_path ${JSON.stringify(path)} is not a JPEG, PNG, WebP or GIF image (checked by its contents, not its name). Nothing was sent.`,
      );
    }
    return data;
  } finally {
    await fh.close();
  }
}

/**
 * Resolve a receipt image argument into the payload the API expects.
 * Exactly one of image_path (read from local disk after the checks in
 * readImageFile, then base64-encoded) or image_url (a public URL the API
 * fetches) must be provided.
 */
export async function resolveImage(args: {
  image_path?: string;
  image_url?: string;
}): Promise<{ imageBase64?: string; imageUrl?: string }> {
  const hasPath = Boolean(args.image_path);
  const hasUrl = Boolean(args.image_url);
  if (hasPath === hasUrl) {
    throw new Error("Provide exactly one of image_path (local file) or image_url (public URL).");
  }
  if (hasPath) {
    const buf = await readImageFile(args.image_path as string);
    return { imageBase64: buf.toString("base64") };
  }
  return { imageUrl: args.image_url };
}

/** Wrap an async producer so any throw becomes a formatted tool error. */
async function guarded(produce: () => Promise<CallResult>): Promise<CallToolResult> {
  try {
    return formatResult(await produce());
  } catch (err) {
    return formatError(err);
  }
}

export function registerTools(server: McpServer, client: XpensliClient): void {
  // Registered first deliberately: it is the only tool that needs no account,
  // no setup and (within the daily free calls) no wallet, so it is the one an
  // agent can actually try on first contact.
  server.tool(
    "xpensli_categorize_receipt",
    "Extract and categorize one receipt WITHOUT filing it — returns vendor, amount, date, and Schedule C category. Nothing is stored. The first few calls per day are free and need no wallet; after that it costs ~$0.04 USDC, settled on Base, from the configured wallet. Needs no account and no setup, so this is the one to try first. Provide exactly one of image_path (a local file, read and uploaded for you) or image_url (a public URL).",
    {
      image_path: z.string().optional().describe("Absolute path to a local receipt image (JPEG/PNG/WebP/GIF, ≤10MB)."),
      image_url: z.string().url().optional().describe("Public URL of a receipt image."),
      context: z.string().optional().describe("Optional hint, e.g. 'Client lunch'."),
    },
    async (args) =>
      guarded(async () => {
        const image = await resolveImage(args);
        return client.categorize({ ...image, context: args.context });
      }),
  );

  server.tool(
    "xpensli_process_receipt",
    "Extract and FILE one receipt, keeping it on the books — returns vendor, amount, date, and Schedule C category. Costs ~$0.05 USDC, settled on Base. Files into the paying wallet's own xpensli account (created on first use). Provide exactly one of image_path (a local file, read and uploaded for you) or image_url (a public URL). A receipt that looks like a duplicate of one already on file is returned as NEEDS_REVIEW rather than auto-filed. Use xpensli_categorize_receipt instead if you only want the data and do not want it stored.",
    {
      image_path: z.string().optional().describe("Absolute path to a local receipt image (JPEG/PNG/WebP/GIF, ≤10MB)."),
      image_url: z.string().url().optional().describe("Public URL of a receipt image."),
      context: z.string().optional().describe("Optional note attached to the receipt, e.g. 'Client lunch'."),
    },
    async (args) =>
      guarded(async () => {
        const image = await resolveImage(args);
        return client.processReceipt({ ...image, context: args.context });
      }),
  );

  server.tool(
    "xpensli_query_expenses",
    "Answer a natural-language question about the user's tracked expenses (e.g. 'How much did I spend on meals this year?'). Costs ~$0.02 USDC, settled on Base.",
    {
      query: z.string().min(1).describe("The natural-language question about expenses."),
    },
    (args) => guarded(() => client.query({ query: args.query })),
  );

  server.tool(
    "xpensli_monthly_report",
    "Generate a monthly expense summary by category with deductible totals. Costs ~$0.10 USDC, settled on Base. 'month' is YYYY-MM; omit it to use the previous calendar month.",
    {
      month: z
        .string()
        .regex(/^\d{4}-\d{2}$/, "month must be YYYY-MM")
        .optional()
        .describe("Target month as YYYY-MM. Defaults to last month."),
    },
    (args) => guarded(() => client.monthlyReport({ month: args.month })),
  );

  server.tool(
    "xpensli_annual_report",
    "Generate a full-year Schedule C breakdown plus a downloadable CSV. Costs ~$0.25 USDC, settled on Base. 'year' is YYYY; omit it to use the current year.",
    {
      year: z
        .string()
        .regex(/^\d{4}$/, "year must be YYYY")
        .optional()
        .describe("Target year as YYYY. Defaults to the current year."),
    },
    (args) => guarded(() => client.annualReport({ year: args.year })),
  );

  server.tool(
    "xpensli_export_csv",
    "Export receipts in a date range as a signed-URL CSV (expires in 1 hour). Costs ~$0.05 USDC, settled on Base. 'start' and 'end' are YYYY-MM-DD.",
    {
      start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "start must be YYYY-MM-DD").describe("Range start (YYYY-MM-DD)."),
      end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "end must be YYYY-MM-DD").describe("Range end (YYYY-MM-DD)."),
    },
    (args) => guarded(() => client.exportCsv({ start: args.start, end: args.end })),
  );
}
