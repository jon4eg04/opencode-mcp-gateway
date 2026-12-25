import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { fetchWithTimeout } from "../../src/server/fetch.js";

describe("stage 1 bounded backend requests", () => {
  it("aborts a backend request after the configured timeout", async () => {
    const server = createServer(() => {
      // intentionally never respond
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await expect(
        fetchWithTimeout(`http://127.0.0.1:${port}/api/info`, {}, 100)
      ).rejects.toThrow(/timed out|timeout|abort/i);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
