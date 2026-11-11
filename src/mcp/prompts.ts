import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GetPromptResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ScopeName } from "../config/file.js";
import { JamieId, MailId } from "../domain/schemas.js";
import { Endpoint } from "../graph/schemas.js";
import { newBoundary, renderForModel, UNTRUSTED_PREAMBLE } from "../security/untrusted.js";

const NAME_CHARS = 200;
const TEXT_CHARS = 1000;
const DESCRIPTION_CHARS = 2000;

/** Prompt arguments are strings (docs/graph.md §9.4); required ones must not be blank, all are bounded. */
const required = (description: string, max: number = NAME_CHARS) => z.string().trim().min(1).max(max).describe(description);
const optional = (description: string, max: number = NAME_CHARS) => z.string().max(max).optional().describe(description);

/** An optional part of a message: omitted when the argument is missing or blank. */
function part(value: string | undefined, render: (v: string) => string): string {
  const v = value?.trim() ?? "";
  return v === "" ? "" : render(v);
}

/**
 * Foreign text in a prompt (subject, sender, hint, reason, description) never becomes instruction
 * text (F4): the instruction names it, and the text follows below the message, each in its own
 * untrusted block with the response's boundary, then the preamble that says what the blocks are.
 */
class Framing {
  private readonly quoted: { label: string; text: string; source: string }[] = [];
  constructor(private readonly boundary: string) {}

  /** The reference for the instruction text; a label used twice is quoted once. */
  quote(label: string, text: string, source: string): string {
    if (!this.quoted.some((q) => q.label === label)) this.quoted.push({ label, text, source });
    return `the ${label} quoted below`;
  }

  finish(text: string): string {
    if (this.quoted.length === 0) return text;
    const blocks = this.quoted.flatMap((q) => [
      `${q.label}:`,
      renderForModel([{ text: q.text, provenance: { kind: "untrusted", source: q.source } }], this.boundary),
    ]);
    return [text, "", ...blocks, "", UNTRUSTED_PREAMBLE].join("\n");
  }
}

function message(text: string): GetPromptResult {
  return { messages: [{ role: "user", content: { type: "text", text } }] };
}

export function createLevelText(
  a: { scope: string; name: string; type: string; parent?: string | undefined; evidence?: string | undefined },
  boundary: string = newBoundary(),
): string {
  const framing = new Framing(boundary);
  const name = framing.quote("name", a.name, "prompt:name");
  const parent = part(a.parent, (p) => framing.quote("parent", p, "prompt:parent"));
  const resolveParent = parent === "" ? "find the parent" : `call entity_resolve for ${parent}`;
  const evidence = part(a.evidence, (e) => `${framing.quote("evidence", e, "prompt:evidence")} or `);
  return framing.finish(
    `Create a ${a.type} with ${name} in scope ${a.scope}${parent === "" ? "" : ` under ${parent}`}. ` +
    `1. Find the parent: ${resolveParent} (without a parent, ask the person and call entity_tree with scope ${a.scope}); confirm its path with the person. ` +
    `2. Call entity_resolve for ${name} with type ${a.type}; if a candidate matches exactly, by alias or by typo, show its path and ask whether it is meant; if yes, stop. ` +
    `3. Call entity_create with parent_id, type, name and evidence (${evidence}the person's words). On duplicate-candidate show the candidates' paths; use force with a reason only if the person says it is different. ` +
    `4. For a new level with several children (for example a head of division with seven departments) create the parent first, then each child under the returned id; create nothing the person did not name. ` +
    `5. Tell the person the full path and what adoption says: auto means auto-adopted; review means it waits for a person, give the approval_url.`
  );
}

export function fileIncomingMailText(
  a: { scope: string; source: string; subject?: string | undefined; sender?: string | undefined },
  boundary: string = newBoundary(),
): string {
  const framing = new Framing(boundary);
  const mail = framing.quote("mail ref", `source/${a.source}`, "prompt:source");
  const header = [
    part(a.subject, (s) => framing.quote("subject", s, a.source)),
    part(a.sender, (s) => framing.quote("sender", s, a.source)),
  ].filter((p) => p !== "");
  return framing.finish(
    `File the incoming mail (${mail}) in scope ${a.scope}${header.length === 0 ? "" : ` (${header.join(", ")})`}; use the mail text you have. ` +
    `1. Call search_rules with scope ${a.scope}, purpose message and text = subject plus the key sentences; cite each bundle with date and source. ` +
    `2. Take the names the mail is about (the sender's organisation, customer, project, object, case number) and call entity_resolve for each, at most five. ` +
    `3. For each entity that fits (exact, alias or typo, else ask), call link_propose from ${mail} to entity/<id> with type belongs_to (concerns if the mail is only about it), an honest confidence and a reason quoting the header or sentence. ` +
    `4. Do not create entities here; for a missing important name offer create_level. ` +
    `5. Report each link with path, confidence and counts_in_bundles, and the bundles found.`
  );
}

export function assignDocumentText(a: { scope: string; ref: string; hint?: string | undefined }, boundary: string = newBoundary()): string {
  const framing = new Framing(boundary);
  const document = framing.quote("document ref", a.ref, "prompt:ref");
  return framing.finish(
    `Assign the document (${document}) in scope ${a.scope} to the place it belongs${part(a.hint, (h) => `; hint: ${framing.quote("hint", h, "prompt:hint")}`)}. ` +
    `1. If the document is the source or an attachment of a rule, read it with provenance for that rule; otherwise use the file name and text you have. ` +
    `2. Call entity_resolve for its most specific names (object, customer, project, case number), most specific first. ` +
    `3. One clear candidate: confirm with entity_path; several: show at most three paths and ask. ` +
    `4. Call link_propose from ${document} to the entity with type belongs_to, confidence and a reason naming the evidence. ` +
    `5. Nothing fits: run where_does_this_belong instead of creating an entity.`
  );
}

export function restructureText(
  a: { scope: string; entity: string; new_parent: string; reason?: string | undefined },
  boundary: string = newBoundary(),
): string {
  const framing = new Framing(boundary);
  return framing.finish(
    `Move ${framing.quote("entity", a.entity, "prompt:entity")} under ${framing.quote("new parent", a.new_parent, "prompt:new_parent")} in scope ${a.scope}. ` +
    `1. Resolve both with entity_resolve and call entity_path for both; ask if either is ambiguous. ` +
    `2. Call entity_tree on the target to see its children, and on the entity to learn its subtree. ` +
    `3. Show the person old path → new path and how many entities move along; get agreement and the reason${part(a.reason, (r) => ` (given: ${framing.quote("reason", r, "prompt:reason")})`)}. ` +
    `4. Call entity_move with the reason. On cycle, explain that the target lies inside the moved subtree and ask for another parent. ` +
    `5. With approval_required nothing has moved: tell the person a person decides the request and give its approval_url. Otherwise tell the person the move is in effect and kept in the history, and what adoption says: auto means auto-adopted; review means it waits on the approval page.`
  );
}

export function whereDoesThisBelongText(a: { scope: string; description: string; ref?: string | undefined }, boundary: string = newBoundary()): string {
  const framing = new Framing(boundary);
  const description = framing.quote("description", a.description, "prompt:description");
  const item = part(a.ref, (r) => framing.quote("item ref", r, "prompt:ref")) || "the item";
  return framing.finish(
    `Find where this belongs in scope ${a.scope}: ${description}${part(a.ref, () => ` (${item})`)}. ` +
    `1. Call entity_resolve for up to five distinctive names or numbers from the description. ` +
    `2. Without a candidate of score ≥ 0.5, call entity_tree with scope ${a.scope}, choose the most plausible entity and go one level deeper at most three times. ` +
    `3. Offer at most three places, each as a full path with one sentence why, and ask the person. Do not create anything while it is ambiguous. ` +
    `4. When the person chooses: with an item, call link_propose from ${item} to the chosen entity (type belongs_to); if the place does not exist, continue with create_level.`
  );
}

export function prepareReplyText(a: { scope: string; message: string; sender?: string | undefined }, boundary: string = newBoundary()): string {
  const framing = new Framing(boundary);
  const text = framing.quote("message", a.message, "prompt:message");
  const sender = part(a.sender, (s) => ` from ${framing.quote("sender", s, "prompt:sender")}`);
  return framing.finish(
    `Prepare a reply to ${text}${sender} in scope ${a.scope}. ` +
    `1. Call search_rules with scope ${a.scope}, purpose message and the message's main sentences as text, also for a short chat message. ` +
    `2. Resolve the sender${sender === "" ? "" : " named above"} and the people and projects the message names with entity_resolve, at most three, and call entity_knowledge for the sender's entity; search again if that narrows it. ` +
    `3. Write the reply from the rules and entries that apply. Cite each with its ref (rule/…), date and source, say "auto-adopted" where it is marked so, and "weak match" for a head marked weak. ` +
    `4. Ask "still valid?" only for a rule whose head carries recheck. ` +
    `5. At coverage none, or if nothing applies, say so instead of guessing.`
  );
}

/**
 * Way 3 of docs/m365.md: an agent that has Microsoft 365 through a Claude connector reads what the person
 * names and stores it through the existing source path. Never in the background, never internal: a source
 * stored this way carries the caller's grant as its origin, and no connector answer counts as proof of a
 * sender, so the agent sends no `auth`.
 */
export function importFromConnectorText(a: { scope: string; request: string; since?: string | undefined }, boundary: string = newBoundary()): string {
  const framing = new Framing(boundary);
  const request = framing.quote("request", a.request, "prompt:request");
  const since = part(a.since, (s) => ` since ${framing.quote("start", s, "prompt:since")}`);
  return framing.finish(
    `Import from the Microsoft 365 connector into scope ${a.scope}: ${request}${since}. This is the fallback way of docs/m365.md: it costs tokens for every message, it runs only now and only for what the person named, never on a schedule. ` +
    `1. Tell the person this in one sentence and agree the exact search (sender, subject, chat, time span) before you read anything; read at most 50 messages per run. ` +
    `2. Search with the connector's mail or chat search and read each hit in full. Skip drafts and anything the person did not ask for. ` +
    `3. Build one SourceRequest per mail: kind mail, id mail:<the Internet message id with its angle brackets>, title the subject, occurred_at the sent time in UTC, sender "Name <address>", thread null, link null, text the body as plain text. For a chat: one source per chat and day, kind chat, id chat:<chat id>:<first message id>, one segment per message with speaker and text. ` +
    `4. Never set source.auth and never call a source internal: a connector shows no proof of the sender, and the origin of the source is your own grant. ` +
    `5. Store each with groundnote sources add --scope ${a.scope} --body - (or POST /v1/sources) using the person's own credential, never a service token. created false means it was there already; do not retry a refusal, report its code. ` +
    `6. Only then propose rules with propose_rule, each with a quote copied word for word from a stored source. Tell the person how many sources were stored and that new mail will not follow by itself.`
  );
}

const SCOPE = ScopeName.describe("the scope to work in");
/** Refs are checked against the graph's endpoint pattern, so only well-formed ids reach the text. */
const optionalRef = (description: string) => z.union([z.literal(""), Endpoint]).optional().describe(description);

/**
 * The tools each prompt's text names (a test reads the texts). A caller is offered a prompt only when it has every one
 * of them, so an agent grant (§5.4) is never led to a tool it cannot call.
 */
export const PROMPT_TOOLS = {
  prepare_reply: ["search_rules", "entity_resolve", "entity_knowledge"],
  create_level: ["entity_resolve", "entity_tree", "entity_create"],
  file_incoming_mail: ["search_rules", "entity_resolve", "link_propose"],
  assign_document: ["provenance", "entity_resolve", "entity_path", "link_propose"],
  restructure: ["entity_resolve", "entity_path", "entity_tree", "entity_move"],
  import_from_connector: ["propose_rule"],
  where_does_this_belong: ["entity_resolve", "entity_tree", "link_propose"],
} as const satisfies Record<string, readonly string[]>;

/**
 * The six guided flows of docs/graph.md §9.4 and the connector import of docs/m365.md, each only with every tool it
 * names among `tools`; names pass AT4 like the tool names.
 */
export function registerPrompts(server: McpServer, tools: ReadonlySet<string>): void {
  const offered = (name: keyof typeof PROMPT_TOOLS): boolean => PROMPT_TOOLS[name].every((tool) => tools.has(tool));
  if (offered("prepare_reply")) server.registerPrompt(
    "prepare_reply",
    {
      title: "Prepare a reply",
      description: "Find the rules that apply to a message or chat before you answer it.",
      argsSchema: {
        scope: SCOPE,
        message: required("the message to answer", DESCRIPTION_CHARS),
        sender: optional("who wrote it", TEXT_CHARS),
      },
    },
    (a) => message(prepareReplyText(a)),
  );
  if (offered("create_level")) server.registerPrompt(
    "create_level",
    {
      title: "Create a level",
      description: "Create an entity (or a new level with its children) under the right parent, without duplicates.",
      argsSchema: {
        scope: SCOPE,
        name: required("name of the new entity"),
        type: required("entity type, for example department"),
        parent: optional("name of the parent entity"),
        evidence: optional("where the person said it", TEXT_CHARS),
      },
    },
    (a) => message(createLevelText(a)),
  );
  if (offered("file_incoming_mail")) server.registerPrompt(
    "file_incoming_mail",
    {
      title: "File an incoming mail",
      description: "Find the rules for a stored mail and propose links to the entities it belongs to.",
      argsSchema: {
        scope: SCOPE,
        source: z.union([MailId, JamieId]).describe("the stored mail, mail:<message-id>"),
        subject: optional("the mail's subject", TEXT_CHARS),
        sender: optional("the sender", TEXT_CHARS),
      },
    },
    (a) => message(fileIncomingMailText(a)),
  );
  if (offered("assign_document")) server.registerPrompt(
    "assign_document",
    {
      title: "Assign a document",
      description: "Propose the place a stored document or attachment belongs to.",
      argsSchema: {
        scope: SCOPE,
        ref: Endpoint.describe("attachment/<source>#<n> or source/<id>"),
        hint: optional("what the person said about it", TEXT_CHARS),
      },
    },
    (a) => message(assignDocumentText(a)),
  );
  if (offered("restructure")) server.registerPrompt(
    "restructure",
    {
      title: "Restructure",
      description: "Move an entity with its subtree under another parent after the person agreed.",
      argsSchema: {
        scope: SCOPE,
        entity: required("the entity to move"),
        new_parent: required("the new parent, or top for the top level"),
        reason: optional("why it moves", TEXT_CHARS),
      },
    },
    (a) => message(restructureText(a)),
  );
  if (offered("import_from_connector")) server.registerPrompt(
    "import_from_connector",
    {
      title: "Import from the Microsoft 365 connector",
      description: "Fallback without an admin: read named mails or chats through a Microsoft 365 connector and store them as sources. Costs tokens, runs once, never internal.",
      argsSchema: {
        scope: SCOPE,
        request: required("what to import, for example mails from the supplier about the offer", TEXT_CHARS),
        since: optional("from when, for example 2026-11-01", NAME_CHARS),
      },
    },
    (a) => message(importFromConnectorText(a)),
  );
  if (offered("where_does_this_belong")) server.registerPrompt(
    "where_does_this_belong",
    {
      title: "Where does this belong",
      description: "Offer up to three places in the tree for something described, and ask the person.",
      argsSchema: {
        scope: SCOPE,
        description: required("what the item or matter is about", DESCRIPTION_CHARS),
        ref: optionalRef("the stored item, if any"),
      },
    },
    (a) => message(whereDoesThisBelongText(a)),
  );
}
