import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip44,
} from "nostr-tools";
import { expect, test } from "vitest";
import type { RelayEvent } from "./events";
import { webAgentMemories } from "./web-memory";

const viewerKey = generateSecretKey();
const viewer = getPublicKey(viewerKey);
const agentKey = generateSecretKey();
const agent = getPublicKey(agentKey);
const toViewer = nip44.v2.utils.getConversationKey(agentKey, viewer);
const decrypt = async (from: string, ciphertext: string) =>
  nip44.v2.decrypt(
    ciphertext,
    nip44.v2.utils.getConversationKey(viewerKey, from),
  );

let d = 0;
function memory(body: unknown, created_at: number, p = viewer): RelayEvent {
  return finalizeEvent(
    {
      kind: 30174,
      created_at,
      tags: [
        ["d", (d++).toString(16).padStart(64, "0")],
        ["p", p],
      ],
      content: nip44.v2.encrypt(
        typeof body === "string" ? body : JSON.stringify(body),
        toViewer,
      ),
    },
    agentKey,
  ) as unknown as RelayEvent;
}

test("the newest entry per slug wins, deletions are kept, and bad envelopes make it partial", async () => {
  const events = [
    memory({ slug: "core", profile: "old" }, 10),
    memory({ slug: "core", profile: "new" }, 20),
    memory({ slug: "mem/notes", value: "a note" }, 15),
    memory({ slug: "mem/gone", value: null }, 30),
    memory('{"slug":"mem/x","value":"a","value":"b"}', 40),
    memory({ slug: "mem/other", value: "not mine" }, 50, agent),
  ];
  const filters: unknown[] = [];
  const read = webAgentMemories(
    async (sent) => {
      filters.push(...sent);
      return events;
    },
    viewer,
    decrypt,
  );
  const listing = await read(agent, new AbortController().signal);
  expect(filters).toEqual([
    { kinds: [30174], authors: [agent], "#p": [viewer], limit: 256 },
  ]);
  expect(listing.entries.map(({ slug, body }) => [slug, body])).toEqual([
    ["core", "new"],
    ["mem/notes", "a note"],
  ]);
  expect(listing.deleted).toEqual([{ slug: "mem/gone", createdAt: 30 }]);
  expect(listing.partial).toBe(true);
});

test("a decrypt still unanswered when time runs out returns what was read, as partial", async () => {
  const events = [
    memory({ slug: "core", profile: "kept" }, 10),
    memory({ slug: "mem/slow", value: "never" }, 20),
  ];
  let calls = 0;
  // The first answer is ready plaintext, so a loaded runner can't time it out.
  const read = webAgentMemories(
    async () => events,
    viewer,
    async () =>
      calls++ === 0
        ? JSON.stringify({ slug: "core", profile: "kept" })
        : new Promise<string>(() => {}),
    200,
  );
  const listing = await read(agent, new AbortController().signal);
  expect(listing.entries.map(({ slug }) => slug)).toEqual(["core"]);
  expect(listing.partial).toBe(true);
});

test("a lone surrogate escape in a value drops that entry and makes the read partial", async () => {
  const events = [
    memory({ slug: "core", profile: "kept" }, 10),
    memory('{"slug":"mem/bad","value":"\\ud800"}', 20),
  ];
  const read = webAgentMemories(async () => events, viewer, decrypt);
  const listing = await read(agent, new AbortController().signal);
  expect(listing.entries.map(({ slug }) => slug)).toEqual(["core"]);
  expect(listing.partial).toBe(true);
});

test("the viewer's own key is never a memory target", async () => {
  const read = webAgentMemories(async () => [], viewer, decrypt);
  await expect(read(viewer, new AbortController().signal)).rejects.toThrow(
    "Invalid memory target",
  );
});
