/**
 * Builds the MCP server: name, version (from package.json) and tools. Kept apart
 * from `index.ts` so tests can connect a client over an in-memory transport.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { XpensliClient } from "./client.js";
import { registerTools } from "./tools.js";
import { VERSION } from "./version.js";

export function createServer(client: XpensliClient): McpServer {
  const server = new McpServer({ name: "xpensli", version: VERSION });
  registerTools(server, client);
  return server;
}
