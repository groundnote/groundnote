export function validConfig(): Record<string, unknown> {
  return {
    instance: "example",
    zone: "Europe/Berlin",
    public_url: "https://groundnote.example.org",
    scopes: [
      { name: "acme", providers_allowed: ["local"] },
      { name: "beta", providers_allowed: [] },
    ],
    access: {
      team_domain: "https://example.cloudflareaccess.com",
      aud_mcp: "aud-mcp",
      aud_approval: "aud-approval",
      aud_api: "aud-api",
    },
    search: { semantic: { enabled: false }, reranker: { enabled: false } },
    backup: {
      kind: "litestream",
      target: "s3://bucket/groundnote",
      prefix: "example",
      deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30,
    },
    at_rest: { kind: "volume" },
  };
}
