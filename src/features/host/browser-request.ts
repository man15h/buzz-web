import {
  type BrowserPluginRecords,
  indexedDbPluginRecords,
} from "../../plugins/browser-store";
import { type BrowserSecrets, browserSecrets } from "./browser-secrets";
import type { SecretSlot } from "./secrets";
import type { HostRequest, HostResponse } from "./service";

// `host.request` in the browser: the page's own fetch, with the checks
// `host_request.rs` and its credential module make natively. The server
// decides whether this page may read its answer (CORS).

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 8192;
const MAX_RESPONSE_HEADER_BYTES = 16 * 1024;
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Headers no request may set, as natively. */
const REFUSED = new Set([
  "host",
  "cookie",
  "proxy-authorization",
  "proxy-authenticate",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);
/** Headers a plugin may set on any credential request (`secret_slots.rs`). */
const BASE_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-unmodified-since",
];
/** Response fields a credential request never returns. */
const PRIVATE = [
  "set-cookie",
  "cookie",
  "authorization",
  "proxy-authorization",
  "x-api-key",
];
const SPELLING =
  "A credential request's URL needs one plain HTTPS spelling, with no fragment, dot segments, repeated slashes or escaped path separators";
const UNDECLARED = "Host request doesn't match its credential's declaration";
const REDACTED = "[REDACTED]";

type Owner = Readonly<{ id: string; revision: string }>;

export function createBrowserRequests({
  plugins,
  secrets,
  fetch: send = (input, init) => globalThis.fetch(input, init),
}: {
  plugins: BrowserPluginRecords;
  secrets: Pick<BrowserSecrets, "value">;
  fetch?: typeof globalThis.fetch;
}) {
  /** Sends `input` for installed plugin `owner`, to an origin it declares. */
  return async function request(
    owner: Owner,
    input: HostRequest,
  ): Promise<HostResponse> {
    const { url, method, headers } = validate(input);
    const plugin = (await plugins.list()).find((item) => item.id === owner.id);
    if (!plugin?.enabled || plugin.revision !== owner.revision)
      throw new Error("Plugin was disabled or updated; refresh the catalog");
    const host = plugin.manifest.host;
    const origins = [
      ...(host?.networkOrigins ?? []),
      ...(host?.userOrigin === true && plugin.userOrigin
        ? [plugin.userOrigin]
        : []),
    ];
    if (!origins.includes(url.origin))
      throw new Error("Host request origin is not declared");
    let scrub: ((text: string) => string) | undefined;
    if (input.secretSlot !== undefined) {
      if (!plainlySpelled(input.url)) throw new Error(SPELLING);
      const saved = await secrets.value({
        id: owner.id,
        revision: owner.revision,
        slot: input.secretSlot,
      });
      allowedBy(saved.slot, saved.origins, url, method, headers);
      headers.set(
        saved.slot.header.toLowerCase(),
        saved.slot.scheme ? `${saved.slot.scheme} ${saved.value}` : saved.value,
      );
      scrub = scrubber(saved.value);
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      input.timeoutMs ?? 30_000,
    );
    try {
      let response: Response;
      try {
        response = await send(url.href, {
          method,
          headers,
          ...(input.body !== undefined && { body: input.body }),
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) throw error;
        throw new Error(
          `${url.origin} did not answer, or does not allow requests from this page (CORS)`,
        );
      }
      return {
        status: response.status,
        headers: responseHeaders(response, scrub),
        body: (scrub ?? same)(await responseText(response)),
      };
    } catch (error) {
      if (controller.signal.aborted) throw new Error("Host request timed out");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

const same = (text: string) => text;

function validate(input: HostRequest) {
  const method = input.method ?? "GET";
  if (input.url.length > 2048) throw new Error("Invalid host request URL");
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new Error("Invalid host request URL");
  }
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Host requests require HTTPS without URL credentials");
  if (!METHODS.includes(method))
    throw new Error("Invalid host request method");
  if (
    input.timeoutMs !== undefined &&
    !(
      Number.isInteger(input.timeoutMs) &&
      input.timeoutMs >= 1 &&
      input.timeoutMs <= 180_000
    )
  )
    throw new Error(
      "Host request timeout must be between 1 and 180000 milliseconds",
    );
  if (
    input.body !== undefined &&
    new TextEncoder().encode(input.body).length > MAX_REQUEST_BYTES
  )
    throw new Error("Host request body is too large");
  // The page's fetch sends no body with these.
  if (input.body !== undefined && (method === "GET" || method === "HEAD"))
    throw new Error("Browser requests can't send a body with GET or HEAD");
  const fields = Object.entries(input.headers ?? {});
  if (
    fields.length > 32 ||
    fields.reduce((sum, [name, value]) => sum + name.length + value.length, 0) >
      MAX_HEADER_BYTES
  )
    throw new Error("Host request headers are too large");
  const headers = new Headers();
  for (const [name, value] of fields) {
    if (!TOKEN.test(name)) throw new Error("Invalid host request header");
    if (REFUSED.has(name.toLowerCase()))
      throw new Error("Host request header is not allowed");
    try {
      headers.set(name, value);
    } catch {
      throw new Error("Invalid host request header");
    }
  }
  return { url, method, headers };
}

/** Whether `slot` declares this request's origin, method, directory and
 * every header the caller set, which can't be the credential's own. As
 * `Prepared::allowed_by` natively. */
function allowedBy(
  slot: SecretSlot,
  origins: readonly string[],
  url: URL,
  method: string,
  headers: Headers,
) {
  const methods = slot.methods ?? [];
  const prefixes = slot.pathPrefixes ?? [];
  const names = [...headers.keys()];
  if (
    !origins.includes(url.origin) ||
    !(methods.length === 0 || methods.some((item) => item === method)) ||
    !(
      prefixes.length === 0 ||
      prefixes.some((prefix) => url.pathname.startsWith(prefix))
    ) ||
    headers.has(slot.header) ||
    !names.every(
      (name) =>
        name === "accept-encoding" ||
        BASE_REQUEST_HEADERS.includes(name) ||
        (slot.requestHeaders ?? []).includes(name),
    )
  )
    throw new Error(UNDECLARED);
}

/** `raw` is spelled one way, as `plainly_spelled` requires natively:
 * `https://`, an authority, then a path with no dot or empty segment, `;`,
 * malformed escape, escaped separator or control byte, and no fragment. */
function plainlySpelled(raw: string) {
  if (raw.slice(0, 8).toLowerCase() !== "https://") return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control bytes are what it refuses.
  if (/[\u0000-\u001f\u007f \\#]/.test(raw)) return false;
  const rest = raw.slice(8);
  const end = rest.search(/[/?]/);
  const authority = end === -1 ? rest.length : end;
  if (authority === 0) return false;
  const after = rest.slice(authority);
  const query = after.indexOf("?");
  const segments = (query === -1 ? after : after.slice(0, query))
    .split("/")
    .slice(1);
  return segments.every(
    (segment, index) =>
      (segment !== "" || index + 1 === segments.length) &&
      segment !== "." &&
      segment !== ".." &&
      !segment.includes(";") &&
      plainEscapes(segment),
  );
}

function plainEscapes(segment: string) {
  const bytes = new TextEncoder().encode(segment);
  const text: number[] = [];
  for (let at = 0; at < bytes.length; ) {
    const byte = bytes[at] ?? 0;
    if (byte !== 0x25) {
      text.push(byte);
      at += 1;
      continue;
    }
    const hex = String.fromCharCode(bytes[at + 1] ?? 0, bytes[at + 2] ?? 0);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return false;
    const decoded = Number.parseInt(hex, 16);
    if (
      decoded < 0x20 ||
      decoded === 0x7f ||
      "./\\?#%;".includes(String.fromCharCode(decoded))
    )
      return false;
    text.push(decoded);
    at += 3;
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(text),
    );
  } catch {
    return false;
  }
  // Forms some servers read as the ASCII punctuation they resemble.
  return !/[\u2024-\u2026\ufe10-\ufe19\ufe50-\ufe6b\uff01-\uff5e]/.test(
    decoded,
  );
}

/** Replaces the value's echoes: the value itself and, from 8 bytes, its
 * standard and URL-safe base64, padded or not. Native also finds escaped
 * spellings; this page can't keep the value from its own code anyway. */
function scrubber(value: string) {
  const spellings = new Set([value]);
  if (value.length >= 8) {
    const standard = btoa(value);
    const urlSafe = standard.replaceAll("+", "-").replaceAll("/", "_");
    for (const spelling of [standard, urlSafe])
      spellings.add(spelling).add(spelling.replace(/=+$/, ""));
  }
  const longestFirst = [...spellings].sort((a, b) => b.length - a.length);
  return (text: string) =>
    longestFirst.reduce(
      (result, spelling) => result.split(spelling).join(REDACTED),
      text,
    );
}

function responseHeaders(
  response: Response,
  scrub: ((text: string) => string) | undefined,
) {
  const headers: Record<string, string> = {};
  let count = 0;
  let bytes = 0;
  response.headers.forEach((value, name) => {
    if (name === "set-cookie" || (scrub && PRIVATE.includes(name))) return;
    count += 1;
    bytes += name.length + value.length;
    if (count > 64 || bytes > MAX_RESPONSE_HEADER_BYTES)
      throw new Error("Host response headers are too large");
    headers[name] = scrub ? scrub(value) : value;
  });
  return headers;
}

async function responseText(response: Response) {
  const tooLarge = () => new Error("Host response is too large");
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES)
    throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_RESPONSE_BYTES) {
      void reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new Error("Host response is not UTF-8");
  }
}

let shared: ReturnType<typeof createBrowserRequests> | undefined;
/** The browser's `host.request`, over the plugins it installed. */
export function browserRequest(owner: Owner, input: HostRequest) {
  shared ??= createBrowserRequests({
    plugins: indexedDbPluginRecords(),
    secrets: browserSecrets(),
  });
  return shared(owner, input);
}
