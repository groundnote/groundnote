import type { EntityRef } from "../kinds.js";
import type { KnowledgePage, OpenItems, Timeline } from "../output.js";
import type { KnowledgeReadPort } from "../ports.js";

/** Pages and open items a test put in. */
export class FakeKnowledgeReadPort implements KnowledgeReadPort {
  private readonly pages = new Map<string, KnowledgePage>();

  constructor(
    private readonly items: OpenItems,
    private readonly history: Timeline,
  ) {}

  putPage(scope: string, page: KnowledgePage): void {
    this.pages.set(`${scope} ${page.entity}`, page);
  }

  page(scope: string, entity: EntityRef): Promise<KnowledgePage | null> {
    return Promise.resolve(this.pages.get(`${scope} ${entity}`) ?? null);
  }

  timeline(): Promise<Timeline> {
    return Promise.resolve(this.history);
  }

  open(): Promise<OpenItems> {
    return Promise.resolve(this.items);
  }
}
