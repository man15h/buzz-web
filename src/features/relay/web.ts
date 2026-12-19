import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { EventTemplate } from "nostr-tools";
import { communityDestination } from "../communities/destination";
import { validDirectMessageParticipants } from "./direct-message-policy";
import {
  createEventVerifier,
  eventDto,
  type RelayEvent,
  type SignatureVerifier,
} from "./events";
import { verifiedProfileAuthority } from "./verified-profile";
import { MEMBERSHIP_AUTHORITY_EXTENSION } from "./membership-authority";
import { nativeSidebar } from "./native-sidebar";
import { nativeWriteKinds, NOT_A_COMMUNITY_ERROR, relaySelf } from "./native";
import { liveReplayLag } from "./live";
import {
  parseReadBlob,
  readCoordinate,
  unreadCoordinate,
  READ_STATE_EVENT_BYTES,
  READ_STATE_PLAINTEXT_BYTES,
} from "./read-state-model";
import { FOLLOW_PLAINTEXT_BYTES, parseFollowPayload } from "./follow-sync";
import {
  followCoordinate,
  readStateRefusal,
  type ReadStateSigning,
  type ThreadFollowsSigning,
} from "./read-state-host";
import {
  readSnapshotCommunity,
  readSnapshotFilter,
  parseReadSnapshot,
  readSnapshotText,
} from "./read-state-snapshot";
import {
  ACTIVITY_API_BASE,
  activityApiSupported,
  activityFailure,
  intentBody,
} from "./activity-api";
import { readApiFailure } from "./http-admission";
import { verifyClaims } from "./web-verify";
import { webAgentActivity } from "./web-observer";
import { webAgentMemories } from "./web-memory";
import { webAttachmentUpload } from "./web-upload";
import {
  acceptReadStatePublish,
  admitSignedRequest,
  connectSignedTransport,
  parseEvents,
  type ReadTransport,
  type Signer,
} from "./transport";

/** The page interface a NIP-07 browser extension (Alby, nos2x…) injects. */
export type NostrExtension = {
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<unknown>;
  nip44?: {
    encrypt(pubkey: string, plaintext: string): Promise<string>;
    decrypt(pubkey: string, ciphertext: string): Promise<string>;
  };
};

/** The extension, once it has injected `window.nostr`. */
export function nostrExtension(): NostrExtension | undefined {
  const nostr = (globalThis as { nostr?: Partial<NostrExtension> }).nostr;
  return typeof nostr?.getPublicKey === "function" &&
    typeof nostr.signEvent === "function"
    ? (nostr as NostrExtension)
    : undefined;
}

function extension() {
  const nostr = nostrExtension();
  if (!nostr) throw new Error("No Nostr extension found");
  return nostr;
}

/** Own-key NIP-44: read state, thread follows and the sidebar are encrypted
 * to the viewer's own key, the way the desktop host encrypts them. */
function selfCipher(viewer: string) {
  const nip44 = () => {
    const cipher = extension().nip44;
    if (!cipher) throw new Error("Your Nostr extension can't decrypt (NIP-44)");
    return cipher;
  };
  return {
    encrypt: (plaintext: string) => nip44().encrypt(viewer, plaintext),
    decrypt: (ciphertext: string) => nip44().decrypt(viewer, ciphertext),
  };
}

const bytes = (text: string) => new TextEncoder().encode(text).length;

function base64(text: string) {
  let binary = "";
  for (const byte of new TextEncoder().encode(text))
    binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The extension signs; its result is only trusted as this viewer's valid event. */
async function signAs(viewer: string, event: EventTemplate) {
  const signed = eventDto(await extension().signEvent(event));
  if (signed.pubkey !== viewer)
    throw new Error("Your Nostr extension changed account");
  return signed;
}

/** NIP-98: every POST, and a GET that speaks for the viewer, carries a kind
 * 27235 event over its exact URL, method and body. */
async function signedFetch(
  viewer: string,
  url: string,
  body: string | undefined,
  signal?: AbortSignal,
) {
  const method = body === undefined ? "GET" : "POST";
  const auth = await signAs(viewer, {
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    content: "",
    tags: [
      ["u", url],
      ["method", method],
      ...(body === undefined
        ? []
        : [["payload", bytesToHex(sha256(utf8ToBytes(body)))]]),
      ["nonce", bytesToHex(crypto.getRandomValues(new Uint8Array(16)))],
    ],
  });
  signal?.throwIfAborted();
  return fetch(url, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      Authorization: `Nostr ${base64(JSON.stringify(auth))}`,
    },
    body: body ?? null,
    signal: signal ?? null,
    redirect: "error",
  });
}

/** Requests leave only for this community's origin, signed unless `unsigned`. */
export async function webRelayRequest(
  community: string,
  path: string,
  viewer: string | undefined,
  body?: unknown,
  signal?: AbortSignal,
) {
  const origin = communityDestination(community).url;
  const bounded = AbortSignal.any([
    ...(signal ? [signal] : []),
    AbortSignal.timeout(30_000),
  ]);
  const url = `${origin}${path}`;
  if (!viewer)
    return fetch(url, {
      headers: { Accept: "application/nostr+json" },
      signal: bounded,
      redirect: "error",
    });
  return signedFetch(
    viewer,
    url,
    body === undefined ? undefined : JSON.stringify(body),
    bounded,
  );
}

// A worker that hasn't answered by then is treated as failed.
const VERIFY_TIMEOUT_MS = 10_000;
let verifier: Worker | undefined;
let verifications = 0;
const pending = new Map<
  number,
  (valid: readonly boolean[] | undefined) => void
>();
/** The worker failed to load or died: every waiting batch is checked on the
 * page instead, and the next batch starts a new worker. */
function dropVerifier() {
  verifier?.terminate();
  verifier = undefined;
  for (const settle of pending.values()) settle(undefined);
  pending.clear();
}
/** BIP-340 checks run in a worker, off the page's main thread. If the worker
 * fails or stalls, the page checks them itself rather than hang every read. */
export const verifyWebSignatures: SignatureVerifier = (claims, signal) => {
  if (!claims.length) return Promise.resolve([]);
  const batch = claims.map(({ id, pubkey, sig }) => ({ id, pubkey, sig }));
  let worker: Worker;
  try {
    worker = verifier ??= new Worker(
      new URL("./web-verify.worker.ts", import.meta.url),
      { type: "module" },
    );
  } catch {
    return Promise.resolve(verifyClaims(batch));
  }
  worker.onmessage = ({
    data,
  }: MessageEvent<{ id: number; valid: boolean[] }>) => {
    pending.get(data.id)?.(data.valid);
    pending.delete(data.id);
  };
  worker.onerror = worker.onmessageerror = dropVerifier;
  const id = ++verifications;
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      pending.delete(id);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      if (pending.has(id)) dropVerifier();
    }, VERIFY_TIMEOUT_MS);
    signal?.addEventListener("abort", abort, { once: true });
    pending.set(id, (valid) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(valid ?? verifyClaims(batch));
    });
    worker.postMessage({ id, claims: batch });
  });
};

/** Device evidence can be verified before any relay connection exists. */
export function verifyWebStored(values: readonly unknown[]) {
  return parseEvents(values, createEventVerifier(verifyWebSignatures));
}

/** Relay media goes through the page's service worker (`web-media-sw.js`),
 * which adds a Blossom `get` token: an `<img>` can't send a header itself. */
export function webMediaUrl(
  url: string,
  _channel?: string | null,
  original?: string,
): string {
  const query = new URLSearchParams({ u: url });
  if (original) query.set("o", original);
  return `${import.meta.env.BASE_URL}_media?${query}`;
}

// A strict relay refuses a `get` token that expires over 60 s after it was signed.
const MEDIA_TOKEN_SECONDS = 60;
/** Keeps the service worker holding a fresh `get` token for this relay. The
 * token names the server, not a file, so one signature covers every image. */
function startMediaTokens(viewer: string, origin: string) {
  const worker = navigator.serviceWorker;
  if (!worker) return () => {};
  let expires = 0;
  let signing: Promise<void> | undefined;
  const send = async () => {
    const now = Math.floor(Date.now() / 1000);
    if (expires - now > 30) return;
    const token = await signAs(viewer, {
      kind: 24242,
      created_at: now,
      content: "Get buzz-media",
      tags: [
        ["t", "get"],
        ["expiration", String(now + MEDIA_TOKEN_SECONDS)],
        ["server", new URL(origin).host],
      ],
    });
    expires = now + MEDIA_TOKEN_SECONDS;
    (await worker.ready).active?.postMessage({
      type: "media-token",
      origin,
      // Blossom tokens travel base64url, as the development host sends them.
      authorization: `Nostr ${base64(JSON.stringify(token)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`,
      expires,
    });
  };
  const refresh = () => {
    if (signing) return;
    signing = send()
      .catch(() => {
        expires = 0;
      })
      .finally(() => {
        signing = undefined;
      });
  };
  // The worker asks when it has a read and no live token.
  const asked = ({ data }: MessageEvent) => {
    if (data?.type === "media-token-needed" && data.origin === origin) {
      expires = 0;
      refresh();
    }
  };
  worker.addEventListener("message", asked);
  refresh();
  // No timer: tokens are short, so sign only when the worker has a read.
  return () => worker.removeEventListener("message", asked);
}

/** One token provider per viewer and relay, however many transports are
 * open on it: each extra one would ask the extension to sign again. */
const mediaTokens = new Map<string, { users: number; stop: () => void }>();
function provideMediaTokens(viewer: string, origin: string) {
  const key = `${viewer} ${origin}`;
  let shared = mediaTokens.get(key);
  if (!shared) {
    shared = { users: 0, stop: startMediaTokens(viewer, origin) };
    mediaTokens.set(key, shared);
  }
  shared.users += 1;
  let stopped = false;
  return () => {
    if (stopped || !shared) return;
    stopped = true;
    shared.users -= 1;
    if (shared.users > 0) return;
    shared.stop();
    mediaTokens.delete(key);
  };
}

/** Registers the media worker once per page; reads wait for it to control the page. */
export function registerWebMediaWorker() {
  if (!("serviceWorker" in navigator)) return;
  void navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}web-media-sw.js`, {
      scope: import.meta.env.BASE_URL,
    })
    .catch((error: unknown) => {
      console.warn("Media worker unavailable", error);
    });
}

export function webRelaySigner(community: string, viewer: string): Signer {
  const origin = communityDestination(community).url;
  return {
    async getPublicKey() {
      return viewer;
    },
    signEvent: (event) =>
      signAs(viewer, {
        kind: event.kind,
        created_at: event.created_at,
        tags: event.tags,
        content: event.content,
      }),
    request(url, body, signal) {
      const target = new URL(url);
      if (target.origin !== origin || target.search || target.hash)
        throw new Error("Relay request changed community");
      return signedFetch(viewer, url, body, signal);
    },
    media: webMediaUrl,
    verifySignatures: verifyWebSignatures,
  };
}

export async function webRelayInfo(origin: string, signal?: AbortSignal) {
  const response = await webRelayRequest(
    origin,
    "/",
    undefined,
    undefined,
    signal,
  );
  if (!response.ok) throw new Error("Community discovery failed");
  const info: unknown = await response.json().catch(() => undefined);
  if (!info || typeof info !== "object" || Array.isArray(info))
    throw new Error(NOT_A_COMMUNITY_ERROR);
  return info as Record<string, unknown>;
}

// Original NIP-44 can expand 65,535 plaintext bytes to 87,472 base64 characters.
const READ_STATE_RECEIVE_EVENT_BYTES = 96 * 1024;
function ownEvent(
  event: RelayEvent,
  viewer: string,
  coordinate: (event: RelayEvent) => unknown,
  maxBytes: number,
  error: string,
) {
  if (
    event.pubkey !== viewer ||
    !coordinate(event) ||
    bytes(JSON.stringify(event)) > maxBytes
  )
    throw new Error(error);
  return event;
}

/** Read state and thread follows, encrypted to self as `browser-host/read-state.mjs` does. */
function webReadState(
  origin: string,
  viewer: string,
  info: Record<string, unknown>,
) {
  const cipher = selfCipher(viewer);
  const readCommunity = readSnapshotCommunity(info.read_state_snapshot);
  const publish = async (event: RelayEvent, signal: AbortSignal) => {
    const response = await admitSignedRequest(
      origin,
      viewer,
      () => webRelayRequest(origin, "/events", viewer, event, signal),
      signal,
      readStateRefusal,
    );
    signal.throwIfAborted();
    await acceptReadStatePublish(response, event.id);
  };
  const intent = (raw: { slot: string; createdAt: number }, error: string) => {
    if (
      !/^[0-9a-f]{32}$/.test(raw.slot) ||
      Math.abs(raw.createdAt - Math.floor(Date.now() / 1000)) > 60
    )
      throw new Error(error);
  };
  return {
    readState: {
      ...(readCommunity ? { communityId: readCommunity } : {}),
      async decode(events: readonly RelayEvent[], signal: AbortSignal) {
        if (events.length > 16)
          throw new Error("Read-state decode capacity exceeded");
        const decoded = [];
        for (const event of events) {
          signal.throwIfAborted();
          ownEvent(
            event,
            viewer,
            readCoordinate,
            READ_STATE_RECEIVE_EVENT_BYTES,
            "Invalid read-state event",
          );
          const plaintext = await cipher.decrypt(event.content);
          if (bytes(plaintext) > 128 * 1024)
            throw new Error("Read-state plaintext capacity exceeded");
          const blob: unknown = JSON.parse(plaintext);
          parseReadBlob(blob);
          if (((blob as { v?: unknown }).v === 2) !== !!unreadCoordinate(event))
            throw new Error("Read-state version does not match its coordinate");
          decoded.push({ eventId: event.id, blob });
        }
        return decoded;
      },
      async sign(raw: ReadStateSigning, signal: AbortSignal) {
        intent(raw, "Invalid read-state signing intent");
        parseReadBlob(raw.blob);
        const plaintext = JSON.stringify(raw.blob);
        if (bytes(plaintext) > READ_STATE_PLAINTEXT_BYTES)
          throw new Error("Read-state publication capacity exceeded");
        const event = await signAs(viewer, {
          kind: 30078,
          created_at: raw.createdAt,
          tags:
            raw.blob.v === 2
              ? [
                  ["d", `read-state-unread-v2:${raw.slot}`],
                  ["t", "read-state-unread-v2"],
                ]
              : [
                  ["d", `read-state:${raw.slot}`],
                  ["t", "read-state"],
                ],
          content: await cipher.encrypt(plaintext),
        });
        signal.throwIfAborted();
        return ownEvent(
          event,
          viewer,
          readCoordinate,
          READ_STATE_EVENT_BYTES,
          "Invalid read-state event",
        );
      },
      async publish(event: RelayEvent, signal: AbortSignal) {
        ownEvent(
          event,
          viewer,
          readCoordinate,
          READ_STATE_EVENT_BYTES,
          "Invalid read-state event",
        );
        await publish(event, signal);
      },
      async decodeFollows(events: readonly RelayEvent[], signal: AbortSignal) {
        if (events.length > 16)
          throw new Error("Thread-follows decode capacity exceeded");
        const decoded = [];
        for (const event of events) {
          signal.throwIfAborted();
          ownEvent(
            event,
            viewer,
            followCoordinate,
            READ_STATE_RECEIVE_EVENT_BYTES,
            "Invalid thread-follows event",
          );
          // An own record this key can't read is unknown, not empty.
          try {
            const text = await cipher.decrypt(event.content);
            if (bytes(text) > FOLLOW_PLAINTEXT_BYTES) throw new Error();
            const payload: unknown = JSON.parse(text);
            parseFollowPayload(payload);
            decoded.push({ eventId: event.id, payload });
          } catch {
            decoded.push({ eventId: event.id, payload: null });
          }
        }
        return decoded;
      },
      async signFollows(raw: ThreadFollowsSigning, signal: AbortSignal) {
        intent(raw, "Invalid thread-follows signing intent");
        parseFollowPayload(raw.payload);
        const text = JSON.stringify(raw.payload);
        if (bytes(text) > FOLLOW_PLAINTEXT_BYTES)
          throw new Error("Thread-follows publication capacity exceeded");
        const event = await signAs(viewer, {
          kind: 30078,
          created_at: raw.createdAt,
          tags: [
            ["d", `thread-follows:${raw.slot}`],
            ["t", "thread-follows"],
          ],
          content: await cipher.encrypt(text),
        });
        signal.throwIfAborted();
        return ownEvent(
          event,
          viewer,
          followCoordinate,
          READ_STATE_EVENT_BYTES,
          "Invalid thread-follows event",
        );
      },
      async publishFollows(event: RelayEvent, signal: AbortSignal) {
        ownEvent(
          event,
          viewer,
          followCoordinate,
          READ_STATE_EVENT_BYTES,
          "Invalid thread-follows event",
        );
        await publish(event, signal);
      },
    },
    ...(readCommunity
      ? {
          async readStateSnapshot(signal: AbortSignal) {
            const response = await admitSignedRequest(
              origin,
              viewer,
              () =>
                webRelayRequest(
                  origin,
                  "/query",
                  viewer,
                  readSnapshotFilter(viewer),
                  signal,
                ),
              signal,
              undefined,
              "read",
            );
            signal.throwIfAborted();
            if (!response.ok)
              throw new Error((await readApiFailure(response)).error);
            return parseReadSnapshot(
              JSON.parse(await readSnapshotText(response)),
              viewer,
              readCommunity,
              signal,
            );
          },
        }
      : {}),
  };
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
/** A participant-set command (kind 41010), or adding people to a DM (41011),
 * as `browser-host/direct-messages.mjs` builds it. */
async function openWebDirectMessage(
  origin: string,
  viewer: string,
  pubkeys: readonly string[],
  signal: AbortSignal,
  history?: Parameters<NonNullable<ReadTransport["openDirectMessage"]>>[2],
) {
  const channel = history?.channelId;
  const adding = channel !== undefined;
  if (!validDirectMessageParticipants(pubkeys, viewer, adding))
    throw new Error(
      adding
        ? "Choose who to add to this DM."
        : "Choose between one and eight other people.",
    );
  if (adding && !UUID.test(channel))
    throw new Error("Choose a direct message to add people to.");
  const include = history?.includeHistory;
  const event = await signAs(viewer, {
    kind: adding ? 41011 : 41010,
    content: "",
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ...(adding ? [["h", channel]] : []),
      ...pubkeys.map((pubkey) => ["p", pubkey]),
      ...(include ? [["history", include === true ? "include" : include]] : []),
      ["client", crypto.randomUUID()],
    ],
  });
  signal.throwIfAborted();
  const response = await admitSignedRequest(
    origin,
    viewer,
    () => webRelayRequest(origin, "/events", viewer, event, signal),
    signal,
  );
  if (!response.ok) throw new Error((await readApiFailure(response)).error);
  const receipt = (await response.json()) as {
    event_id?: unknown;
    accepted?: unknown;
    message?: unknown;
  };
  if (
    receipt?.event_id !== event.id ||
    receipt.accepted !== true ||
    typeof receipt.message !== "string" ||
    !receipt.message.startsWith("response:")
  )
    throw new Error("The direct message could not be opened. Try again.");
  const result = JSON.parse(receipt.message.slice(9)) as {
    channel_id?: unknown;
  };
  if (typeof result?.channel_id !== "string" || !UUID.test(result.channel_id))
    throw new Error("The relay returned an invalid direct message.");
  return result.channel_id;
}

/** The browser host: relay I/O straight from the page, signed by a NIP-07
 * extension. Desktop-only capabilities (local agents, project git,
 * workflows, channel kits) are absent, so their features stay hidden. */
export function connectWebTransport(viewer: Promise<string>) {
  return async (
    community: string,
    signal?: AbortSignal,
  ): Promise<ReadTransport> => {
    const origin = communityDestination(community).url;
    const self = await viewer;
    const info = await webRelayInfo(origin, signal);
    const author = relaySelf(info);
    if (!author) throw new Error("Relay did not advertise its identity");
    const extensions = Array.isArray(info.supported_extensions)
      ? info.supported_extensions
      : [];
    const creation =
      Array.isArray(info.supported_nips) && info.supported_nips.includes(29);
    const transport = await connectSignedTransport(
      webRelaySigner(origin, self),
      origin,
      author,
      undefined,
      liveReplayLag(info),
    );
    signal?.throwIfAborted();
    const writer = transport.writer;
    if (!writer) throw new Error("Relay writer is unavailable");
    const stopTokens = provideMediaTokens(self, origin);
    signal?.addEventListener("abort", stopTokens, { once: true });
    // Agents encrypt telemetry and memory to the viewer; the extension decrypts.
    const decrypt = async (agent: string, ciphertext: string) => {
      const cipher = extension().nip44;
      if (!cipher)
        throw new Error("Your Nostr extension can't decrypt (NIP-44)");
      return cipher.decrypt(agent, ciphertext);
    };
    return {
      ...transport,
      ...webAgentActivity(transport.subscribe?.bind(transport), self, decrypt),
      readAgentMemories: webAgentMemories(
        transport.query.bind(transport),
        self,
        decrypt,
      ),
      ...(activityApiSupported(info)
        ? {
            activityApi: {
              request: (path: string, body: unknown, signal: AbortSignal) => {
                const signed =
                  body === undefined ? undefined : intentBody(body);
                if (body !== undefined && !signed)
                  return Promise.reject(
                    new Error("Read state intents are malformed"),
                  );
                return admitSignedRequest(
                  origin,
                  self,
                  () =>
                    webRelayRequest(
                      origin,
                      `${ACTIVITY_API_BASE}${path}`,
                      self,
                      signed,
                      signal,
                    ),
                  signal,
                  activityFailure,
                  signed ? "request" : "read",
                );
              },
            },
          }
        : {}),
      openDirectMessage: (pubkeys, signal, history) =>
        openWebDirectMessage(origin, self, pubkeys, signal, history),
      ...nativeSidebar(transport, webSidebarKeys(self)),
      ...webReadState(origin, self, info),
      async channelActivity(channelIds, signal) {
        if (
          channelIds.length < 1 ||
          channelIds.length > 128 ||
          channelIds.some((id) => !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
        )
          throw new Error("Activity filter rejected");
        return transport.query(
          channelIds.map((channelId) => ({
            kinds: [9, 40002, 40008, 45001, 45003],
            "#h": [channelId],
            limit: 1,
          })),
          signal,
          "channel-activity",
          "background",
        );
      },
      ...(extensions.includes("nip-cl")
        ? { channelIdentity: true as const }
        : {}),
      ...(extensions.includes(MEMBERSHIP_AUTHORITY_EXTENSION)
        ? { membershipAuthority: true as const }
        : {}),
      ...(extensions.includes("buzz-search-sort")
        ? { searchSort: true as const }
        : {}),
      ...(extensions.includes("buzz-dm-agents")
        ? { directMessageAgents: true as const }
        : {}),
      ...(extensions.includes("buzz-search-from")
        ? { searchFrom: true as const }
        : {}),
      verifiedProfiles: verifiedProfileAuthority(info),
      uploadAttachment: webAttachmentUpload(origin, (event) =>
        signAs(self, event),
      ),
      writer: {
        ...writer,
        kinds: [...nativeWriteKinds, ...(creation ? [9007] : [])],
      },
    };
  };
}

const SIDEBAR_COORDINATE =
  /^(?:channel-(?:sections|workspaces|stars|mutes|sort|filter|workspace-sort|workspace-filter)|main-agent)$/;
/** The sidebar's own-key records: decode verified self-authored ones, sign
 * one coordinate at a time. Mirrors `decode_sidebar`/`sign_sidebar` in
 * `src-tauri/src/identity.rs`. */
function webSidebarKeys(viewer: string) {
  const cipher = selfCipher(viewer);
  return {
    async decode(events: readonly RelayEvent[]) {
      if (events.length > 5) throw new Error("Invalid sidebar records");
      const decoded: Record<string, unknown> = {};
      for (const event of events) {
        const ds = event.tags.filter(([name]) => name === "d");
        const coordinate = ds[0]?.[1];
        if (
          event.kind !== 30078 ||
          event.pubkey !== viewer ||
          ds.length !== 1 ||
          !coordinate ||
          !SIDEBAR_COORDINATE.test(coordinate) ||
          coordinate in decoded
        )
          throw new Error("Invalid sidebar record");
        const plaintext = await cipher.decrypt(event.content);
        if (bytes(plaintext) > 128 * 1024)
          throw new Error("Sidebar plaintext budget exceeded");
        decoded[coordinate] = JSON.parse(plaintext);
      }
      return decoded;
    },
    async sign(coordinate: string, payload: unknown, createdAt: number) {
      if (!SIDEBAR_COORDINATE.test(coordinate))
        throw new Error("Invalid sidebar coordinate");
      return signAs(viewer, {
        kind: 30078,
        created_at: createdAt,
        tags: [
          ["d", coordinate],
          ["t", coordinate],
        ],
        content: await cipher.encrypt(JSON.stringify(payload)),
      });
    },
  };
}
