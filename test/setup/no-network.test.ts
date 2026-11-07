import { describe, expect, it } from "vitest";
import { takeBlocked } from "./no-network.js";

describe("test network guard", () => {
  it("rejects fetch to a non-loopback host and records it", async () => {
    await expect(fetch("https://huggingface.co/x")).rejects.toThrow(/network access in tests/);
    expect(takeBlocked()).toEqual(["huggingface.co"]);
  });

  it("lets loopback through", async () => {
    await expect(fetch("http://127.0.0.1:1/")).rejects.not.toThrow(/network access in tests/);
    expect(takeBlocked()).toEqual([]);
  });
});
