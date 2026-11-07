import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Caller } from "../../src/auth/scope-check.js";
import type { ToolContext } from "../../src/mcp/context.js";
import { createMcpServer } from "../../src/mcp/server.js";

/** A package's tools stay out of `src/mcp/server.ts` until the integration (docs/memory.md §12). */
export type ToolRegistrar = (server: McpServer, ctx: ToolContext) => void;

export interface McpHarness {
  client: Client;
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

/** The real server with every registered tool plus `registrars`, behind an in-memory client. */
export async function mcpWith(ctx: ToolContext, registrars: readonly ToolRegistrar[] = []): Promise<McpHarness> {
  const server = createMcpServer(ctx);
  for (const register of registrars) register(server, ctx);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "groundnote-test", version: "0.0.0" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    call: async (name, args = {}) => CallToolResultSchema.parse(await client.callTool({ name, arguments: args })),
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** A person caller of `grant` on the MCP channel. */
export function mcpCaller(grant: Caller["grant"]): Caller {
  return { channel: "mcp", grant, credential: { auth: "email", identity: grant.identity } };
}
