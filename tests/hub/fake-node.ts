import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listenOnFreeTestPort } from "../helpers/test-port.js";
import { repoRoot } from "../stage1/helpers.js";

export type FakeReply = {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string | Buffer;
  delayMs?: number;
  chunks?: Buffer[];
  chunkDelayMs?: number;
  destroyAfterHeaders?: boolean;
  omitBody?: boolean;
};

export type RecordedFakeRequest = {
  method: string;
  path: string;
  authorization: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
};

export type FakeNodeOptions = {
  token: string;
  initialize?: (body: Record<string, unknown>) => FakeReply | Promise<FakeReply>;
  toolsList?: (body: Record<string, unknown>) => FakeReply | Promise<FakeReply>;
  toolCall?: (
    body: Record<string, unknown>
  ) => FakeReply | Promise<FakeReply>;
  onRequest?: (request: RecordedFakeRequest) => void;
};

type ContractFixture = {
  tools: Array<{
    name: string;
    title?: string;
    description?: string;
    inputSchema: unknown;
    annotations?: unknown;
  }>;
};

let cachedTools: ContractFixture["tools"] | undefined;

export function contractTools(): ContractFixture["tools"] {
  if (cachedTools) return cachedTools;
  const parsed = JSON.parse(
    readFileSync(join(repoRoot, "tests", "fixtures", "mcp-tools-contract.json"), "utf8")
  ) as ContractFixture;
  cachedTools = parsed.tools.map((tool) => ({
    name: tool.name,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
  }));
  return cachedTools;
}

export const VALID_INITIALIZE_RESULT = {
  protocolVersion: "2025-11-25",
  capabilities: { tools: { listChanged: true } },
  serverInfo: { name: "opencode-chatgpt-bridge", version: "0.1.0" },
  instructions: "fixture node instructions"
};

export function jsonRpcSuccess(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

export function jsonRpcError(
  id: unknown,
  code = -32000,
  message = "fixture error"
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function toolSuccessBody(result: unknown): Record<string, unknown> {
  const text = JSON.stringify(result);
  return {
    isError: false,
    structuredContent: result,
    content: [{ type: "text", text }]
  };
}

export function toolErrorBody(
  code: string,
  message: string,
  retryable = false
): Record<string, unknown> {
  const structured = { ok: false, error: { code, message, retryable } };
  return {
    isError: true,
    structuredContent: structured,
    content: [{ type: "text", text: JSON.stringify(structured) }]
  };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function sendReply(res: ServerResponse, reply: FakeReply): void {
  const status = reply.status ?? 200;
  res.statusCode = status;
  const headers = {
    "content-type": "application/json",
    ...(reply.headers ?? {})
  };
  res.writeHead(status, headers);
  if (reply.destroyAfterHeaders) {
    setTimeout(() => res.destroy(), reply.delayMs ?? 0);
    return;
  }
  if (reply.omitBody) {
    setTimeout(() => res.end(), reply.delayMs ?? 0);
    return;
  }
  if (reply.chunks) {
    let index = 0;
    const sendNext = (): void => {
      if (res.destroyed) return;
      const chunk = reply.chunks![index];
      if (!chunk) {
        res.end();
        return;
      }
      index += 1;
      res.write(chunk);
      setTimeout(sendNext, reply.chunkDelayMs ?? 0);
    };
    sendNext();
    return;
  }
  const payload =
    reply.rawBody !== undefined
      ? reply.rawBody
      : JSON.stringify(reply.body ?? {});
  const finish = (): void => {
    if (!res.destroyed) res.end(payload);
  };
  if (reply.delayMs) setTimeout(finish, reply.delayMs);
  else finish();
}

export async function startFakeNode(options: FakeNodeOptions): Promise<{
  url: string;
  requests: RecordedFakeRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedFakeRequest[] = [];
  const server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const body = await readBody(req);
    const recorded: RecordedFakeRequest = {
      method: req.method ?? "GET",
      path,
      authorization: req.headers.authorization,
      headers: req.headers,
      body
    };
    requests.push(recorded);
    options.onRequest?.(recorded);
    if (path !== "/mcp" || req.method !== "POST") {
      sendReply(res, { status: 404, body: { error: "not found" } });
      return;
    }
    if (req.headers.authorization !== `Bearer ${options.token}`) {
      sendReply(res, { status: 401, body: { error: "unauthorized" } });
      return;
    }
    const rpc =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>)
        : {};
    const method = rpc.method;
    const id = rpc.id ?? null;
    try {
      if (method === "initialize") {
        const reply = options.initialize
          ? await options.initialize(rpc)
          : { body: jsonRpcSuccess(id, VALID_INITIALIZE_RESULT) };
        sendReply(res, reply);
        return;
      }
      if (method === "tools/list") {
        const reply = options.toolsList
          ? await options.toolsList(rpc)
          : { body: jsonRpcSuccess(id, { tools: contractTools() }) };
        sendReply(res, reply);
        return;
      }
      if (method === "tools/call") {
        if (options.toolCall) {
          const reply = await options.toolCall(rpc);
          sendReply(res, reply);
          return;
        }
        const params =
          typeof rpc.params === "object" && rpc.params !== null
            ? (rpc.params as Record<string, unknown>)
            : {};
        const name = params.name;
        if (name === "list_projects") {
          sendReply(res, {
            body: jsonRpcSuccess(id, toolSuccessBody({ projects: [] }))
          });
          return;
        }
        sendReply(res, {
          body: jsonRpcSuccess(id, toolSuccessBody({ ok: true }))
        });
        return;
      }
      sendReply(res, { body: jsonRpcError(id, -32601, "method not found") });
    } catch {
      sendReply(res, { status: 500, body: { error: "fixture failure" } });
    }
  });
  const port = await listenOnFreeTestPort(server);
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
