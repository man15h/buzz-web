import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type EventTemplate,
} from "nostr-tools";
import { afterEach, expect, test, vi } from "vitest";
import { communityRequest, publishProfile } from "./api";
import { provideWebCommunities } from "./web-api";

const RELAY = "https://relay.example.org";

function signedIn() {
  const key = generateSecretKey();
  vi.stubGlobal("nostr", {
    getPublicKey: async () => getPublicKey(key),
    signEvent: async (event: EventTemplate) => finalizeEvent(event, key),
  });
  const viewer = getPublicKey(key);
  provideWebCommunities(() => viewer);
  return viewer;
}

/** The relay: answers each request with `answer`, recording what was sent. */
function relay(answer: (body: unknown) => unknown) {
  const sent: Array<{ url: string; auth: unknown; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const header = (init.headers as Record<string, string>).Authorization;
      sent.push({
        url,
        auth: header && JSON.parse(atob(header.replace(/^Nostr /, ""))),
        body,
      });
      return Response.json(answer(body));
    }),
  );
  return sent;
}

afterEach(() => {
  vi.unstubAllGlobals();
  provideWebCommunities(() => undefined);
});

test("a profile edit publishes the extension's kind:0 to the relay itself", async () => {
  const viewer = signedIn();
  const sent = relay((body) => ({
    accepted: true,
    event_id: (body as { id: string }).id,
  }));
  await publishProfile(
    RELAY,
    { name: "Ada", picture: "", about: "Hello" },
    { lud16: "kept@example.org" },
  );
  expect(sent).toHaveLength(1);
  const [first] = sent;
  if (!first) throw new Error("Nothing was sent");
  const { url, auth, body } = first;
  expect(url).toBe(`${RELAY}/events`);
  expect(auth).toMatchObject({ kind: 27235, pubkey: viewer });
  const event = body as Parameters<typeof verifyEvent>[0];
  expect(verifyEvent(event)).toBe(true);
  expect(event).toMatchObject({ kind: 0, pubkey: viewer });
  expect(JSON.parse(event.content)).toEqual({
    lud16: "kept@example.org",
    name: "Ada",
    display_name: "Ada",
    picture: "",
    about: "Hello",
  });
});

test("an invite is minted, listed and revoked on the relay, signed", async () => {
  const viewer = signedIn();
  const sent = relay(() => ({ id: "abc", revoked_at: 1 }));
  await communityRequest(RELAY, "invite", { ttl_secs: 86_400, max_uses: 5 });
  await communityRequest(RELAY, "invites", {});
  await communityRequest(RELAY, "invite-revoke", { code: "abc" });
  expect(sent.map(({ url }) => new URL(url).pathname)).toEqual([
    "/api/invites",
    "/api/invites",
    "/api/invites/revoke",
  ]);
  expect(sent.every(({ url }) => url.startsWith(`${RELAY}/`))).toBe(true);
  expect(
    sent.every(
      ({ auth }) =>
        (auth as { pubkey?: string } | undefined)?.pubkey === viewer,
    ),
  ).toBe(true);
  expect(sent[0]?.body).toEqual({ ttl_secs: 86_400, max_uses: 5 });
});

test("before sign-in nothing is sent", async () => {
  provideWebCommunities(() => undefined);
  const sent = relay(() => ({}));
  await expect(communityRequest(RELAY, "invites", {})).rejects.toThrow();
  expect(sent).toEqual([]);
});
