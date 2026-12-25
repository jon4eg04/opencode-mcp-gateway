import { describe, expect, it } from "vitest";
import { SessionCursorStore } from "../../src/sessions/cursors.js";

describe("stage 3 bounded session cursor store", () => {
  it("issues opaque handles bound to project, limit and search context", () => {
    const store = new SessionCursorStore();
    const context = { projectId: "project-a", limit: 20, search: "Alpha" };
    const first = store.issue(context, "native-cursor-1");
    const second = store.issue(context, "native-cursor-2");
    expect(first).not.toBe(second);
    expect(first).not.toContain("native-cursor");
    expect(first.length).toBeLessThanOrEqual(64);
    expect(store.get(first)).toEqual({ context, nativeCursor: "native-cursor-1" });
    expect(store.get("forged")).toBeNull();
  });

  it("expires handles after the TTL and never returns stale cursors", () => {
    let now = 1_000;
    const store = new SessionCursorStore({ ttlMs: 500, now: () => now });
    const handle = store.issue({ projectId: "p", limit: 10, search: "" }, "native");
    expect(store.get(handle)).not.toBeNull();
    now += 501;
    expect(store.get(handle)).toBeNull();
    expect(store.get(handle)).toBeNull();
  });

  it("bounds the number of retained handles by evicting the oldest", () => {
    const store = new SessionCursorStore({ maxEntries: 2 });
    const first = store.issue({ projectId: "p", limit: 10, search: "" }, "one");
    const second = store.issue({ projectId: "p", limit: 10, search: "" }, "two");
    const third = store.issue({ projectId: "p", limit: 10, search: "" }, "three");
    expect(store.get(first)).toBeNull();
    expect(store.get(second)).toEqual({
      context: { projectId: "p", limit: 10, search: "" },
      nativeCursor: "two"
    });
    expect(store.get(third)).toEqual({
      context: { projectId: "p", limit: 10, search: "" },
      nativeCursor: "three"
    });
  });
});
