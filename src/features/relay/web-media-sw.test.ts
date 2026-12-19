import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";

const SOURCE = readFileSync(
  new URL("../../../public/web-media-sw.js", import.meta.url),
  "utf8",
);
const APP = "https://web.example.org/";
const RELAY = "https://relay.example.org";
const FILE = `${RELAY}/media/${"a".repeat(64)}.png`;
const AUTH = "Nostr token";

/** Runs the worker script against a fake `self` holding a live token. */
function mediaWorker() {
  const listeners = new Map<string, (event: unknown) => void>();
  const fetch = vi.fn(async () => new Response("bytes"));
  const self = {
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    registration: { scope: APP },
    clients: { matchAll: async () => [], claim: async () => {} },
    skipWaiting: () => {},
  };
  new Function("self", "fetch", SOURCE)(self, fetch);
  listeners.get("message")?.({
    data: {
      type: "media-token",
      origin: RELAY,
      authorization: AUTH,
      expires: Date.now() / 1000 + 60,
    },
  });
  /** The response the worker gives, or undefined when it lets the read pass. */
  const read = async (
    target: string,
    { mode = "no-cors", destination = "image", path = "_media" } = {},
  ) => {
    let answer: Promise<Response> | undefined;
    listeners.get("fetch")?.({
      request: {
        method: "GET",
        url: `${APP}${path}?${new URLSearchParams({ u: target })}`,
        mode,
        destination,
        headers: new Headers(),
        signal: undefined,
      },
      respondWith: (response: Response | Promise<Response>) => {
        answer = Promise.resolve(response);
      },
    });
    return answer;
  };
  return { fetch, read };
}

test("a media read is fetched from the relay with the viewer's token", async () => {
  const { fetch, read } = mediaWorker();
  expect((await read(FILE))?.status).toBe(200);
  expect(fetch).toHaveBeenCalledWith(
    FILE,
    expect.objectContaining({ headers: { Authorization: AUTH } }),
  );
});

test("the worker fetches nothing but relay media for media elements", async () => {
  const { fetch, read } = mediaWorker();
  for (const [target, request] of [
    [FILE, { mode: "navigate", destination: "document" }],
    [FILE, { destination: "iframe" }],
    [FILE, { destination: "script" }],
    [FILE, { destination: "worker" }],
    [`${RELAY}/api/events`, {}],
    [`${RELAY}/media/${"a".repeat(64)}.png?x=1`, {}],
    [`http://relay.example.org/media/${"a".repeat(64)}.png`, {}],
    [`https://user:pass@relay.example.org/media/${"a".repeat(64)}`, {}],
  ] as const)
    expect((await read(target, request))?.status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
  expect(await read(FILE, { path: "index.html" })).toBeUndefined();
});
