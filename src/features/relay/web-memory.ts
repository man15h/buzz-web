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

// A UTF-16 surrogate without its pair: text no UTF-8 encoder can write.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** JSON.parse, refusing a name repeated in any object and any string that
 * isn't well-formed Unicode, as the desktop's decoder does, so one body
 * never reads two ways. */
function uniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]/g) ?? [];
  const stack: Array<Set<string> | null> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (token === "{") stack.push(new Set());
    else if (token === "[") stack.push(null);
    else if (token === "}" || token === "]") stack.pop();
    else if (token.startsWith('"')) {
      const decoded = JSON.parse(token) as string;
      if (LONE_SURROGATE.test(decoded))
        throw new Error("Invalid memory Unicode");
      if (tokens[i + 1] !== ":") continue;
      const names = stack.at(-1);
      if (!names || names.has(decoded))
        throw new Error("Duplicate memory field");
      names.add(decoded);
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
 * the conversation key, so two desktop checks can't run here: the `d` tag's
 * HMAC of the slug, and the exact re-encryption of the plaintext. Entries are
 * keyed by their decrypted slug instead, newest first. Like the desktop, a
 * read that runs out of time returns what it decoded, marked partial.
 */
export function webAgentMemories(
  query: Query,
  viewer: string,
  decrypt: MemoryDecrypt,
  /** How long one read may take, the query and every decrypt together. */
  limitMs = 10_000,
): MemoryReader {
  return async (agent, signal, slug, onPage, strong) => {
    if (!memoryAgent(agent, viewer)) throw new Error("Invalid memory target");
    const expiry = AbortSignal.timeout(limitMs);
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
      AbortSignal.any([signal, expiry]),
    );
    const expired = new Promise<undefined>((resolve) => {
      if (expiry.aborted) resolve(undefined);
      expiry.addEventListener("abort", () => resolve(undefined), {
        once: true,
      });
    });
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
      signal.throwIfAborted();
      if (expiry.aborted) {
        partial = true;
        break;
      }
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
        // A decrypt the extension hasn't answered in time ends the read.
        const text = await Promise.race([
          decrypt(agent, event.content),
          expired,
        ]);
        signal.throwIfAborted();
        if (text === undefined) {
          partial = true;
          break;
        }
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
        if (signal.aborted) throw error;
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
