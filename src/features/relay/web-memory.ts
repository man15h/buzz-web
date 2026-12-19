import {
  MEMORY_EVENT_LIMIT,
  MEMORY_TEXT_BYTES,
  memoryAgent,
  memoryListing,
  memorySlug,
  type MemoryListing,
  type MemoryReader,
} from "../agents/memory";
import type { ReadFilter, RelayEvent } from "./events";

const MEMORY_KIND = 30174;

/** NIP-44 decryption of one agent's envelope, done by the signed-in key. */
export type MemoryDecrypt = (
  agent: string,
  ciphertext: string,
) => Promise<string>;

type Query = (
  filters: readonly ReadFilter[],
  signal?: AbortSignal,
) => Promise<RelayEvent[]>;

/** JSON.parse, refusing a name repeated in any object, as the desktop's
 * decoder does, so one body never reads two ways. */
function uniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]/g) ?? [];
  const stack: Array<Set<string> | null> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (token === "{") stack.push(new Set());
    else if (token === "[") stack.push(null);
    else if (token === "}" || token === "]") stack.pop();
    else if (token.startsWith('"') && tokens[i + 1] === ":") {
      const name = JSON.parse(token) as string;
      const names = stack.at(-1);
      if (!names || names.has(name)) throw new Error("Duplicate memory field");
      names.add(name);
    }
  }
  return value;
}

/** One tag named `name`, returning its value. */
function single(event: RelayEvent, name: string) {
  const tags = event.tags.filter((tag) => tag[0] === name);
  return tags.length === 1 ? tags[0]?.[1] : undefined;
}

/**
 * The browser's copy of the desktop memory read: the NIP-AE entries an agent
 * encrypted to this viewer, decrypted by the extension. The extension keeps
 * the conversation key, so the `d` tag's HMAC of the slug can't be checked
 * here; entries are keyed by their decrypted slug instead, newest first.
 */
export function webAgentMemories(
  query: Query,
  viewer: string,
  decrypt: MemoryDecrypt,
): MemoryReader {
  return async (agent, signal, slug, onPage, strong) => {
    if (!memoryAgent(agent, viewer)) throw new Error("Invalid memory target");
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const events = await query(
      [
        {
          kinds: [MEMORY_KIND],
          authors: [agent],
          "#p": [viewer],
          limit: MEMORY_EVENT_LIMIT,
          ...(strong ? { consistency: "strong" as const } : {}),
        },
      ],
      bounded,
    );
    type Head = {
      slug: string;
      body: string | null;
      eventId: string;
      createdAt: number;
    };
    const heads = new Map<string, Head>();
    let partial = events.length >= MEMORY_EVENT_LIMIT;
    let bytes = 0;
    for (const event of events.slice(0, MEMORY_EVENT_LIMIT)) {
      bounded.throwIfAborted();
      let entry: Head;
      try {
        if (
          event.kind !== MEMORY_KIND ||
          event.pubkey !== agent ||
          single(event, "p") !== viewer ||
          !/^[0-9a-f]{64}$/.test(single(event, "d") ?? "") ||
          event.content.length > 87472
        )
          throw new Error("Invalid memory envelope");
        const text = await decrypt(agent, event.content);
        const body = uniqueJson(text) as {
          slug?: unknown;
          profile?: unknown;
          value?: unknown;
        } | null;
        if (!body || !memorySlug(body.slug))
          throw new Error("Invalid memory slug");
        const value = body.slug === "core" ? body.profile : body.value;
        if (
          body.slug === "core"
            ? typeof value !== "string"
            : value !== null && typeof value !== "string"
        )
          throw new Error("Invalid memory body");
        entry = {
          slug: body.slug,
          body: value as string | null,
          eventId: event.id,
          createdAt: event.created_at,
        };
      } catch (error) {
        if (bounded.aborted) throw error;
        partial = true;
        continue;
      }
      if (slug !== undefined && entry.slug !== slug) continue;
      const previous = heads.get(entry.slug);
      if (
        previous &&
        (previous.createdAt > entry.createdAt ||
          (previous.createdAt === entry.createdAt &&
            previous.eventId <= entry.eventId))
      )
        continue;
      bytes +=
        new TextEncoder().encode(JSON.stringify(entry)).length -
        (previous
          ? new TextEncoder().encode(JSON.stringify(previous)).length
          : 0);
      if (bytes > MEMORY_TEXT_BYTES)
        throw new Error("Decoded memory budget exceeded");
      heads.set(entry.slug, entry);
    }
    const all = [...heads.values()];
    const deleted = all
      .filter((entry) => entry.body === null)
      .map(({ slug, createdAt }) => ({ slug, createdAt }));
    const listing: MemoryListing = memoryListing({
      entries: all.filter((entry) => entry.body !== null),
      ...(deleted.length ? { deleted } : {}),
      partial,
    });
    onPage?.(listing);
    return listing;
  };
}
