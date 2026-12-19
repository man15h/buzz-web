import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createWebIdentity } from "./web-identity";

const KEY = "a".repeat(64);
const COMMUNITY = "https://relay.example.org";

beforeEach(() => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => items.set(name, value),
    removeItem: (name: string) => items.delete(name),
  });
  vi.stubGlobal("location", { reload: vi.fn() });
  // An extension that already trusts the site answers without a prompt.
  vi.stubGlobal("nostr", {
    getPublicKey: async () => KEY,
    signEvent: async () => ({}),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("a returning visitor resumes until they sign out", async () => {
  await createWebIdentity().signIn(COMMUNITY);
  expect(await createWebIdentity().resume(0)).toEqual({
    viewer: KEY,
    community: COMMUNITY,
  });

  createWebIdentity().signOut();
  expect(location.reload).toHaveBeenCalled();

  const next = createWebIdentity();
  expect(await next.resume(0)).toBeUndefined();
  expect(next.viewer()).toBeUndefined();
  expect(next.community()).toBe(COMMUNITY);
});
