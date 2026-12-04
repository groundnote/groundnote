import { ClaimResponse, ResultResponse, type ClaimedJob, type ExtractionError, type ResultWindow, type Usage } from "../contracts/extraction.js";
import { serviceHeaders, type ServiceCredential } from "./runner-credential.js";
import type { JobSource } from "./runner.js";
import type { DeliverAnswer } from "./service.js";

/** The job source of an external runner: the two routes of docs/memory.md §2 with a grant holding `extract`. */

const ERRORS: readonly ExtractionError[] = ["job-not-found", "lease-expired", "lease-mismatch", "windows-incomplete"];

export class HttpJobSource implements JobSource {
  constructor(
    private readonly base: string,
    private readonly credential: ServiceCredential,
    private readonly fetchFn: typeof fetch,
  ) {}

  private async post(path: string, body: unknown): Promise<{ status: number; json: unknown }> {
    const res = await this.fetchFn(new URL(path, this.base), {
      method: "POST",
      headers: serviceHeaders(this.credential),
      // A redirect would carry the token to another host.
      redirect: "error",
      body: JSON.stringify(body),
    });
    const json: unknown = await res.json().catch(() => null);
    return { status: res.status, json };
  }

  async claim(request: { runner: string; scopes: string[]; limit: number }): Promise<ClaimedJob[]> {
    const { status, json } = await this.post("/v1/extraction/jobs/claim", request);
    if (status !== 200) throw new Error(`claim answered ${String(status)}`);
    return ClaimResponse.parse(json).jobs;
  }

  async deliver(job: string, request: { lease: string; windows: ResultWindow[]; usage: Usage }): Promise<DeliverAnswer> {
    const { status, json } = await this.post(`/v1/extraction/jobs/${encodeURIComponent(job)}/result`, request);
    if (status === 200) return { ok: true, response: ResultResponse.parse(json) };
    const code = (json as { error?: unknown } | null)?.error;
    const error = ERRORS.find((e) => e === code);
    if (error === undefined) throw new Error(`result answered ${String(status)}`);
    return { ok: false, error };
  }
}
