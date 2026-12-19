import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  finalizeEvent,
  generateSecretKey,
  verifyEvent,
  type EventTemplate,
} from "nostr-tools";
import { afterEach, expect, test, vi } from "vitest";
import { UPLOAD_FAILURES } from "./attachments";
import { webAttachmentUpload } from "./web-upload";

const RELAY = "https://relay.example.org";
const key = generateSecretKey();
const sign = async (event: EventTemplate) => finalizeEvent(event, key);

type Sent = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
};

/** Node has no XHR: a fake that answers every PUT with `answer`. */
function relay(answer: (sent: Sent) => { status: number; body: string }) {
  const sent: Sent[] = [];
  class FakeXhr {
    status = 0;
    response: unknown = null;
    responseURL = "";
    responseType = "";
    upload: { onprogress?: (e: ProgressEvent) => void } = {};
    onload?: () => void;
    onerror?: () => void;
    ontimeout?: () => void;
    onabort?: () => void;
    #request: Sent = { method: "", url: "", headers: {}, body: null };
    open(method: string, url: string) {
      this.#request = { method, url, headers: {}, body: null };
    }
    setRequestHeader(name: string, value: string) {
      this.#request.headers[name] = value;
    }
    getResponseHeader(name: string) {
      return name === "content-type" ? "application/json" : null;
    }
    abort() {
      this.onabort?.();
    }
    send(body: Blob) {
      this.#request.body = body;
      sent.push(this.#request);
      const { status, body: text } = answer(this.#request);
      this.status = status;
      this.responseURL = this.#request.url;
      this.response = new Blob([text]);
      this.upload.onprogress?.({
        loaded: body.size,
        total: body.size,
        lengthComputable: true,
      } as ProgressEvent);
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  return sent;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("an upload PUTs the exact bytes to the relay with a 60 s token for their hash", async () => {
  const bytes = new TextEncoder().encode("hello, relay");
  const hash = bytesToHex(sha256(bytes));
  const sent = relay(() => ({
    status: 200,
    body: JSON.stringify({
      url: `${RELAY}/media/${hash}.txt`,
      type: "text/plain",
      size: bytes.length,
      sha256: hash,
    }),
  }));
  const progress = vi.fn();
  const result = await webAttachmentUpload(RELAY, sign)(
    new File([bytes], "notes.txt", { type: "text/plain" }),
    new AbortController().signal,
    progress,
    "attachment",
  );

  expect(result).toMatchObject({ name: "notes.txt", sha256: hash });
  expect(progress).toHaveBeenLastCalledWith(bytes.length, bytes.length);
  expect(sent).toHaveLength(1);
  const [request] = sent;
  expect(request).toMatchObject({ method: "PUT", url: `${RELAY}/upload` });
  expect(request?.headers["X-SHA-256"]).toBe(hash);
  const token = JSON.parse(
    atob(request?.headers.Authorization?.replace(/^Nostr /, "") ?? ""),
  );
  expect(verifyEvent(token)).toBe(true);
  expect(token.kind).toBe(24242);
  const tag = (name: string) =>
    (token.tags as string[][]).find(([n]) => n === name)?.[1];
  expect(tag("t")).toBe("upload");
  expect(tag("x")).toBe(hash);
  expect(tag("usage")).toBe("attachment");
  expect(tag("server")).toBe("relay.example.org");
  expect(Number(tag("expiration")) - token.created_at).toBeLessThanOrEqual(60);
});

test("files only the desktop can convert are refused before upload, with the reason", async () => {
  const sent = relay(() => ({ status: 500, body: "" }));
  const ftyp = (brand: string) =>
    new Uint8Array([
      0,
      0,
      0,
      16,
      ...new TextEncoder().encode(`ftyp${brand}`),
      0,
      0,
      0,
      0,
    ]);
  const cases: [File, string][] = [
    [new File([ftyp("heic")], "photo.heic"), UPLOAD_FAILURES.web_heic],
    [new File([ftyp("qt  ")], "clip.mov"), UPLOAD_FAILURES.web_video],
    [
      new File(
        [new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])],
        "clip.webm",
      ),
      UPLOAD_FAILURES.web_video,
    ],
    [
      new File(
        [new TextEncoder().encode("RIFF\0\0\0\0WAVE")],
        "voice-note-1.wav",
      ),
      UPLOAD_FAILURES.web_audio,
    ],
  ];
  for (const [file, reason] of cases)
    await expect(
      webAttachmentUpload(RELAY, sign)(file, new AbortController().signal),
    ).rejects.toThrow(reason);
  expect(sent).toHaveLength(0);
});
