import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { afterEach, expect, test, vi } from "vitest";
import { webRelaySigner } from "./web";

const RELAY = "https://relay.example.org";

function signedIn() {
  const key = generateSecretKey();
  vi.stubGlobal("nostr", {
    getPublicKey: async () => getPublicKey(key),
    signEvent: async (event: Parameters<typeof finalizeEvent>[0]) =>
      finalizeEvent(event, key),
  });
  return getPublicKey(key);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("a signed request only goes to the signed-in community", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const signer = webRelaySigner(RELAY, signedIn());
  for (const url of [
    "https://other.example.org/api/events",
    "http://relay.example.org/api/events",
    "https://relay.example.org:8443/api/events",
    `${RELAY}/api/events?as=someone`,
    `${RELAY}/api/events#x`,
  ])
    expect(() => signer.request(url, "{}")).toThrow(
      "Relay request changed community",
    );
  expect(fetch).not.toHaveBeenCalled();
});

test("a request to the community carries NIP-98 auth for its exact URL and body", async () => {
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const viewer = signedIn();
  const url = `${RELAY}/api/events`;
  await webRelaySigner(RELAY, viewer).request(url, '{"a":1}');
  const [sent, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(sent).toBe(url);
  expect(init.method).toBe("POST");
  const auth = (init.headers as Record<string, string>).Authorization ?? "";
  const event = JSON.parse(atob(auth.replace(/^Nostr /, "")));
  expect(event).toMatchObject({ kind: 27235, pubkey: viewer });
  expect(event.tags).toEqual(
    expect.arrayContaining([
      ["u", url],
      ["method", "POST"],
      [
        "payload",
        "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862",
      ],
    ]),
  );
});
