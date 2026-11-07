import { z } from "zod";
import type { HandoffConnectorConfig } from "../../config/memory/index.js";
import type { ConnectorRuntime, HandoffConnector, HandoffItem } from "../../contracts/connector.js";
import { dayBoundsInZone } from "../../domain/time.js";
import { clickupCall, ClickupError } from "./api.js";

const ListAnswer = z.object({ id: z.string(), name: z.string(), space: z.object({ id: z.string() }) });
const TasksAnswer = z.object({
  tasks: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/), custom_fields: z.array(z.object({ id: z.string(), value: z.unknown().optional() })).default([]) })),
});
const TaskAnswer = z.object({ id: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/) });

/** A task's due date: the last second of the named calendar day in the instance's zone, without a time of day. */
function dueMs(due: string, zone: string): number {
  return dayBoundsInZone(due, zone).end.getTime() - 1000;
}

/**
 * Handoff to one ClickUp list (docs/memory.md §7, decision 1 of 2026-11-06). The token sees the whole
 * workspace, so every write first checks that the list still has the configured name and space: a
 * reused or moved list id stops the write. It only creates; it never changes or closes a task.
 */
export function clickupHandoff(config: HandoffConnectorConfig, runtime: ConnectorRuntime, zone: string): HandoffConnector {
  const list = encodeURIComponent(config.list);

  async function checkListLock(): Promise<void> {
    const answer = ListAnswer.safeParse(await clickupCall(runtime, "GET", `/list/${list}`));
    if (!answer.success) throw new ClickupError("invalid");
    if (answer.data.id !== config.list || answer.data.name !== config.list_name || answer.data.space.id !== config.space) throw new ClickupError("list-lock");
  }

  return {
    kind: "handoff",
    async findByKey(key) {
      const filter = JSON.stringify([{ field_id: config.key_field, operator: "=", value: key }]);
      const query = new URLSearchParams({ custom_fields: filter, include_closed: "true", subtasks: "true" });
      const answer = TasksAnswer.safeParse(await clickupCall(runtime, "GET", `/list/${list}/task?${query.toString()}`));
      if (!answer.success) throw new ClickupError("invalid");
      // the filter is ClickUp's; only a task whose key field holds exactly this key is ours
      return answer.data.tasks.find((task) => task.custom_fields.some((field) => field.id === config.key_field && field.value === key))?.id ?? null;
    },
    async create(item: HandoffItem, key: string) {
      await checkListLock();
      const assignee = config.assignees[item.debtor.entity];
      const fields = [
        { id: config.key_field, value: key },
        ...(config.fields.debtor === undefined ? [] : [{ id: config.fields.debtor, value: item.debtor.name }]),
        ...(config.fields.ref === undefined ? [] : [{ id: config.fields.ref, value: item.ref }]),
      ];
      const body = {
        name: item.statement,
        ...(item.due === null ? {} : { due_date: dueMs(item.due, zone), due_date_time: false }),
        ...(assignee === undefined || !/^\d{1,20}$/.test(assignee) ? {} : { assignees: [Number(assignee)] }),
        custom_fields: fields,
      };
      const answer = TaskAnswer.safeParse(await clickupCall(runtime, "POST", `/list/${list}/task`, body));
      if (!answer.success) throw new ClickupError("invalid");
      return answer.data.id;
    },
  };
}

const TaskState = z.object({
  id: z.string(),
  status: z.object({ status: z.string().min(1).max(100) }),
  due_date: z.string().regex(/^\d{1,15}$/).nullable(),
  list: z.object({ id: z.string() }),
});

/** The current status and due day of a handed-off task, read fresh; null when it left the list. */
export async function clickupTaskState(config: HandoffConnectorConfig, runtime: ConnectorRuntime, ref: string): Promise<{ status: string; due: string | null } | null> {
  const answer = TaskState.safeParse(await clickupCall(runtime, "GET", `/task/${encodeURIComponent(ref)}`));
  if (!answer.success) throw new ClickupError("invalid");
  if (answer.data.list.id !== config.list) return null;
  const due = answer.data.due_date === null ? null : new Date(Number(answer.data.due_date)).toISOString().slice(0, 10);
  return { status: answer.data.status.status.toLowerCase(), due };
}
