import { UserError } from "../errors.js";

const DEFAULT_MAX_BYTES = 256 * 1024;

export class FetchTimeoutError extends UserError {}
export class FetchSizeLimitError extends UserError {}
export class FetchTransportError extends UserError {}

async function readBodyBounded(
  response: Response,
  maxBytes: number
): Promise<ArrayBuffer | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new FetchSizeLimitError(`Response body exceeds the ${maxBytes} byte size limit`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output.buffer;
}

export async function fetchWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs = 15_000,
  maxBytes = DEFAULT_MAX_BYTES,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl(input, {
      ...init,
      redirect: init.redirect ?? "error",
      signal: controller.signal
    });
    const body = await readBodyBounded(response, maxBytes);
    if (body === null) {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      });
    }
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
  } catch (error) {
    if (timedOut) {
      throw new FetchTimeoutError(`Request timed out after ${timeoutMs} ms`);
    }
    if (error instanceof UserError) throw error;
    throw new FetchTransportError("Backend request failed");
  } finally {
    clearTimeout(timer);
  }
}
