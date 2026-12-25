import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const fixtureRoot = new URL("../fixtures/opencode-v2.6.7/", import.meta.url);

export function fixturePath(relativePath: string): string {
  return fileURLToPath(new URL(relativePath, fixtureRoot));
}

export function loadFixture<T = unknown>(relativePath: string): T {
  return JSON.parse(readFileSync(fixturePath(relativePath), "utf8")) as T;
}

export type RecordedRequest = {
  method: string;
  pathname: string;
  query: Record<string, string>;
  headers: Headers;
  body: unknown;
};

export type OpencodeV2Mock = {
  baseUrl: string;
  fetch: typeof fetch;
  requests: RecordedRequest[];
};

export function createOpencodeV2Mock(): OpencodeV2Mock {
  const requests: RecordedRequest[] = [];
  const baseUrl = "http://127.0.0.1:4096";

  const json = (value: unknown, status = 200): Response =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" }
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? new URL(input)
        : input instanceof URL
          ? input
          : new URL(input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string") {
      body = JSON.parse(init.body) as unknown;
    }
    requests.push({
      method,
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: new Headers(init?.headers),
      body
    });

    if (method === "GET" && url.pathname === "/api/info") {
      return json(loadFixture("responses/server-info.json"));
    }
    if (method === "GET" && url.pathname === "/api/session") {
      return json(loadFixture("responses/session-list.json"));
    }
    if (method === "POST" && url.pathname === "/api/session") {
      return json(loadFixture("responses/session-created.json"));
    }
    if (method === "GET" && url.pathname === "/api/session/active") {
      return json(loadFixture("responses/session-active.json"));
    }
    if (method === "GET" && /^\/api\/session\/[^/]+$/.test(url.pathname)) {
      return json(loadFixture("responses/session.json"));
    }
    if (method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
      return json(loadFixture("responses/prompt-accepted.json"));
    }
    if (method === "GET" && /^\/api\/session\/[^/]+\/message$/.test(url.pathname)) {
      return json(loadFixture("responses/message-list.json"));
    }
    if (method === "GET" && /^\/api\/session\/[^/]+\/diff$/.test(url.pathname)) {
      return json(loadFixture("responses/diff.json"));
    }
    if (method === "POST" && /^\/api\/session\/[^/]+\/interrupt$/.test(url.pathname)) {
      return json(loadFixture("responses/session-interrupt.json"));
    }
    if (method === "GET" && /^\/api\/session\/[^/]+\/permission$/.test(url.pathname)) {
      return json(loadFixture("responses/permission-list.json"));
    }
    return json(loadFixture("responses/error-invalid-request.json"), 404);
  };

  return { baseUrl, fetch: fetchImpl, requests };
}
