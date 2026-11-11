import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { liftIdleTimeout } from "../../src/http/idle-timeout.js";

/** D430: the two routes that work long before their first byte lift the idle timeout and arm it again. */
describe("liftIdleTimeout", () => {
  it("lifts the socket's timeout and arms it again with the value it had", () => {
    const socket = new Socket();
    socket.setTimeout(1_234);

    const arm = liftIdleTimeout({ outgoing: { socket } });

    expect(socket.timeout).toBe(0);
    arm();
    expect(socket.timeout).toBe(1_234);
    socket.destroy();
  });

  it("leaves a destroyed socket alone", () => {
    const socket = new Socket();
    socket.setTimeout(1_234);
    const arm = liftIdleTimeout({ outgoing: { socket } });
    socket.destroy();

    arm();

    expect(socket.timeout).toBe(0);
  });

  it("does nothing without a socket, as through app.request", () => {
    expect(() => {
      liftIdleTimeout(undefined)();
      liftIdleTimeout({})();
    }).not.toThrow();
  });
});
