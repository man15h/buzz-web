// Buzz web: relay media reads need a signed Blossom `get` token, and an
// `<img>` can't send one. The page signs a token per relay with its Nostr
// extension and hands it here; this worker adds it to `_media` reads.
// Desktop never registers it.

const tokens = new Map(); // relay origin -> { authorization, expires }
const waiting = new Map(); // relay origin -> [resolve]
const BUSY_RETRIES = 10;
// A token closer than this to its expiration isn't sent; the page signs anew.
const TOKEN_MARGIN_SECONDS = 15;
// Media reads only: an `<img>`, `<video>`, `<audio>` or the page's own fetch.
// Never a document or a script, which would run on this app's origin.
const MEDIA_DESTINATIONS = new Set(["image", "video", "audio", ""]);
const VARIANT =
  /\/([0-9a-f]{64})\.(thumb\.webp|emoji\.webp|medium\.webp|large\.webp)$/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

self.addEventListener("message", (event) => {
  const data = event.data;
  if (
    data?.type !== "media-token" ||
    typeof data.origin !== "string" ||
    typeof data.authorization !== "string" ||
    typeof data.expires !== "number"
  )
    return;
  tokens.set(data.origin, {
    authorization: data.authorization,
    expires: data.expires,
  });
  for (const resolve of waiting.get(data.origin) ?? []) resolve();
  waiting.delete(data.origin);
});

async function token(origin) {
  const live = () => {
    const held = tokens.get(origin);
    return held && held.expires - Date.now() / 1000 > TOKEN_MARGIN_SECONDS
      ? held
      : undefined;
  };
  if (live()) return live();
  const arrived = new Promise((resolve) => {
    waiting.set(origin, [...(waiting.get(origin) ?? []), resolve]);
    setTimeout(resolve, 10_000);
  });
  for (const client of await self.clients.matchAll({ type: "window" }))
    client.postMessage({ type: "media-token-needed", origin });
  await arrived;
  return live();
}

/** Only `/media/<sha256>[.ext]` on the relay's own origin. */
function mediaTarget(raw) {
  let target;
  try {
    target = new URL(raw ?? "");
  } catch {
    return undefined;
  }
  return target.protocol === "https:" &&
    !target.username &&
    !target.password &&
    !target.search &&
    !target.hash &&
    /^\/media\/[0-9a-f]{64}(?:\.[a-z0-9.]{1,16})?$/.test(target.pathname)
    ? target
    : undefined;
}

async function read(target, request) {
  const held = await token(target.origin);
  if (!held) return new Response("Media sign-in unavailable", { status: 503 });
  const range = request.headers.get("range");
  return fetch(target.href, {
    headers: {
      Authorization: held.authorization,
      ...(range && /^bytes=\d+-\d*$/.test(range) ? { Range: range } : {}),
    },
    redirect: "error",
    signal: request.signal,
  });
}

async function media(request, url) {
  const target = mediaTarget(url.searchParams.get("u"));
  if (!target) return new Response("Media target rejected", { status: 403 });
  let response = await read(target, request);
  // The relay builds a variant on first read and answers 503 + Retry-After.
  const variant = VARIANT.test(target.pathname);
  for (
    let retry = 0;
    variant &&
    response.status === 503 &&
    response.headers.has("retry-after") &&
    retry < BUSY_RETRIES;
    retry++
  ) {
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    response = await read(target, request);
  }
  // A relay with no such variant still has the original.
  const original = mediaTarget(url.searchParams.get("o"));
  if (
    variant &&
    response.status === 404 &&
    original &&
    original.origin === target.origin
  ) {
    await response.body?.cancel();
    response = await read(original, request);
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const scope = new URL(self.registration.scope);
  if (
    event.request.method !== "GET" ||
    url.origin !== scope.origin ||
    url.pathname !== `${scope.pathname}_media`
  )
    return;
  if (
    event.request.mode === "navigate" ||
    !MEDIA_DESTINATIONS.has(event.request.destination)
  ) {
    event.respondWith(new Response("Not a media read", { status: 403 }));
    return;
  }
  event.respondWith(media(event.request, url));
});
