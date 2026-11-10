import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { lineReader } from "../../src/ops/cli-stdin.js";

// The terminal reader of `sealed chain pin`: typed values often arrive pasted, several lines in one block.

describe("lineReader", () => {
  it("keeps every line of a block pasted at once, in order, and fails once the input ends", async () => {
    const input = new PassThrough();
    const lines = lineReader(input);
    const first = lines.next();
    input.write("SHA256:aaaaaaaaaaaaaaaa\n\nbbbbbbbbbbbbbbbbbbbb\n");
    expect(await first).toBe("SHA256:aaaaaaaaaaaaaaaa");
    expect(await lines.next()).toBe("");
    expect(await lines.next()).toBe("bbbbbbbbbbbbbbbbbbbb");
    const last = lines.next();
    input.end("ja\n");
    expect(await last).toBe("ja");
    await expect(lines.next()).rejects.toMatchObject({ code: "aborted" });
  });
});
