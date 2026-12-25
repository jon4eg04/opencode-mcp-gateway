import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { fetchWithTimeout } from "../../src/server/fetch.js";

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{
  server: Server;
  url: string;
  close: () => Promise<void>;
}> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    url: `http://127.0.0.1:${port}/api/info`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

describe("stage 1 bounded backend requests", () => {
  it("aborts a backend request when response headers never arrive", async () => {
    const target = await listen(() => {
      // intentionally never respond
    });
    try {
      await expect(fetchWithTimeout(target.url, {}, 100, 1024)).rejects.toThrow(
        /timed out|timeout|abort/i
      );
    } finally {
      await target.close();
    }
  });

  it("keeps the deadline active while reading a slow response body", async () => {
    const target = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"version":');
      setTimeout(() => {
        if (!res.writableEnded) res.end('"2.6.7"}');
      }, 300);
    });
    try {
      await expect(fetchWithTimeout(target.url, {}, 60, 1024)).rejects.toThrow(
        /timed out|timeout|abort/i
      );
    } finally {
      await target.close();
    }
  });

  it("rejects an oversized response while streaming it and does not buffer it all", async () => {
    let chunksWritten = 0;
    let aborted = false;
    const target = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const chunk = Buffer.alloc(16 * 1024, "x");
      const send = (): void => {
        if (res.destroyed) {
          aborted = true;
          return;
        }
        if (chunksWritten >= 256) {
          res.end();
          return;
        }
        chunksWritten += 1;
        res.write(chunk);
        setTimeout(send, 1);
      };
      send();
      res.once("close", () => {
        if (chunksWritten < 256) aborted = true;
      });
    });
    try {
      await expect(fetchWithTimeout(target.url, {}, 5_000, 32 * 1024)).rejects.toThrow(
        /too large|exceeds|size/i
      );
      expect(aborted || chunksWritten < 256).toBe(true);
    } finally {
      await target.close();
    }
  });
});
