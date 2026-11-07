/** Scripted stand-in for the ClickUp API v2: one list, tasks with custom fields, every call recorded. */
export const TOKEN = "pk_clickup-token-never-in-a-log";

export interface FakeTask {
  id: string;
  name: string;
  list: string;
  status: string;
  due_date: string | null;
  fields: Record<string, string>;
  assignees: number[];
}

export class FakeClickup {
  readonly calls: { method: string; url: string; auth: string | null; body: unknown }[] = [];
  readonly tasks: FakeTask[] = [];
  list = { id: "901", name: "Tasks", space: { id: "77" } };
  private losing = false;

  loseNextAnswer(): void {
    this.losing = true;
  }

  readonly fetch = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    this.calls.push({ method, url: url.href, auth: new Headers(init?.headers).get("authorization"), body });
    const json = (value: unknown, status = 200): Promise<Response> => Promise.resolve(new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } }));
    const path = url.pathname.replace("/api/v2", "");
    if (method === "GET" && path === `/list/${this.list.id}`) return json(this.list);
    if (method === "GET" && path === `/list/${this.list.id}/task`) {
      const filter = JSON.parse(url.searchParams.get("custom_fields") ?? "[]") as { field_id: string; operator: string; value: string }[];
      return json({ tasks: this.tasks.filter((t) => t.list === this.list.id && filter.every((f) => f.operator === "=" && t.fields[f.field_id] === f.value)).map((t) => ({ id: t.id, custom_fields: Object.entries(t.fields).map(([id, value]) => ({ id, value })) })) });
    }
    if (method === "POST" && path === `/list/${this.list.id}/task`) {
      const b = body as { name: string; due_date?: number; assignees?: number[]; custom_fields: { id: string; value: string }[] };
      const task: FakeTask = { id: `86c${String(this.tasks.length + 1).padStart(5, "0")}`, name: b.name, list: this.list.id, status: "to do", due_date: b.due_date === undefined ? null : String(b.due_date), fields: Object.fromEntries(b.custom_fields.map((f) => [f.id, f.value])), assignees: b.assignees ?? [] };
      this.tasks.push(task);
      if (this.losing) {
        this.losing = false;
        return Promise.reject(new TypeError("fetch failed"));
      }
      return json({ id: task.id });
    }
    const task = /^\/task\/(.+)$/.exec(path);
    if (method === "GET" && task !== null) {
      const found = this.tasks.find((t) => t.id === task[1]);
      return found === undefined ? json({ err: "not found" }, 404) : json({ id: found.id, status: { status: found.status }, due_date: found.due_date, list: { id: found.list } });
    }
    return json({ err: "unexpected" }, 400);
  };
}
