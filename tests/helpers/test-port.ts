import { createServer, type Server } from "node:net";

const MIN_PORT = 20000;
const PORT_COUNT = 12000;
let nextCandidate = MIN_PORT + ((process.pid * 97) % PORT_COUNT);

async function isPortAvailable(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      probe.close(() => resolve(true));
    });
  });
}

export async function getFreeTestPort(): Promise<number> {
  for (let offset = 0; offset < PORT_COUNT; offset += 1) {
    const port = MIN_PORT + ((nextCandidate - MIN_PORT + offset) % PORT_COUNT);
    if (await isPortAvailable(port)) {
      nextCandidate = MIN_PORT + ((port - MIN_PORT + 1) % PORT_COUNT);
      return port;
    }
  }
  throw new Error("No free test port available in test port range");
}

export async function listenOnFreeTestPort(server: Server): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await getFreeTestPort();
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen({ port, host: "127.0.0.1", exclusive: true });
      });
      const address = server.address();
      if (typeof address === "object" && address) return address.port;
      return port;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  throw new Error("Could not bind test server to a free port");
}
