import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { callGraph, type GraphCall } from "../../graph/access.js";
import { scopeOfEntityId } from "../../graph/ids.js";
import type { ToolContext } from "../context.js";
import { runTool } from "../result.js";

/** A graph tool call over MCP: scope check, graph function, log row; the answer framed (F4). */
export function runGraphTool<T extends object>(ctx: ToolContext, tool: string, call: GraphCall<T>): CallToolResult {
  // Graph results are interfaces; the entries form the plain record `toolResult` frames.
  return runTool(ctx.log, tool, () => Object.fromEntries(Object.entries(callGraph(ctx.caller, "mcp", ctx, call))), "graph");
}

/** The configured entity types as an enum, so the input schema lists the allowed values (§8). */
export function entityTypeEnum(ctx: ToolContext): z.ZodEnum<Record<string, string>> {
  const [first, ...rest] = ctx.config.graph.entity_types;
  if (first === undefined) throw new Error("graph.entity_types is empty");
  return z.enum([first, ...rest]);
}

/** The scope of an entity id that passed the schema. */
export function scopeOfId(id: string): string {
  const scope = scopeOfEntityId(id);
  if (scope === null) throw new Error("entity id without scope passed validation");
  return scope;
}
