import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { EventTemplate } from "nostr-tools";
import {
  hostUpload,
  UploadError,
  type AttachmentUpload,
  type UploadProgress,
  type UploadUsage,
} from "./attachments";
import {
  audioUploadDemuxer,
  isHeic,
  isVoiceNote,
  videoDemuxer,
} from "./video-preparation";

// A strict relay refuses an upload token that expires over 60 s after signing.
const UPLOAD_TOKEN_SECONDS = 60;

/** The browser has no media converter, so files the desktop host converts
 * are refused here with a reason, before any bytes leave. An MP4 goes up as
 * it is; the relay names what it refuses (codec, metadata, size). */
export async function webUploadable(file: File, signal: AbortSignal) {
  const header = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  signal.throwIfAborted();
  if (isVoiceNote(file.name) || audioUploadDemuxer(file.name, header))
    throw new UploadError("web_audio");
  if (isHeic(header, file.name)) throw new UploadError("web_heic");
  const demuxer = videoDemuxer(header);
  const quicktime = String.fromCharCode(...header.subarray(8, 12)) === "qt  ";
  if ((demuxer && demuxer !== "mov") || quicktime)
    throw new UploadError("web_video");
  if (!demuxer && file.type.startsWith("video/"))
    throw new UploadError("web_video");
  return file;
}

/** SHA-256 of the exact bytes, read in chunks so a video never sits whole in
 * memory. */
async function fileSha256(file: Blob, signal: AbortSignal) {
  const hash = sha256.create();
  const reader = file.stream().getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      hash.update(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return bytesToHex(hash.digest());
}

const NULL_BODY = new Set([204, 205, 304]);

/** `fetch` can't report upload progress, so the PUT goes through XHR and its
 * answer is handed back as a `Response`. */
function put(
  url: string,
  file: File,
  headers: Record<string, string>,
  signal: AbortSignal,
  progress?: UploadProgress,
) {
  return new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const settle = () => signal.removeEventListener("abort", abort);
    xhr.open("PUT", url);
    xhr.responseType = "blob";
    for (const [name, value] of Object.entries(headers))
      xhr.setRequestHeader(name, value);
    if (progress)
      xhr.upload.onprogress = (event) =>
        progress(
          event.loaded,
          event.lengthComputable ? event.total : file.size,
        );
    xhr.onload = () => {
      settle();
      // A redirect would carry the token elsewhere; XHR can't refuse one.
      if (xhr.responseURL && xhr.responseURL !== url)
        return reject(new UploadError("failed"));
      const type = xhr.getResponseHeader("content-type");
      resolve(
        new Response(
          NULL_BODY.has(xhr.status) ? null : (xhr.response as Blob),
          {
            status: xhr.status,
            headers: type ? { "Content-Type": type } : {},
          },
        ),
      );
    };
    xhr.onerror = xhr.ontimeout = () => {
      settle();
      reject(new UploadError("failed"));
    };
    xhr.onabort = () => {
      settle();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) return abort();
    xhr.send(file);
  });
}

/** Uploads from the page: the extension signs a Blossom `upload` token bound
 * to this file's hash and this relay, valid for 60 s, and the PUT goes only
 * to the signed-in relay's `/upload`. */
export function webAttachmentUpload(
  origin: string,
  sign: (event: EventTemplate) => Promise<unknown>,
): AttachmentUpload {
  const url = `${origin}/upload`;
  const server = new URL(origin).host;
  const send = async (
    file: File,
    signal: AbortSignal,
    progress?: UploadProgress,
    usage?: UploadUsage,
  ) => {
    const hash = await fileSha256(file, signal);
    const now = Math.floor(Date.now() / 1000);
    const token = await sign({
      kind: 24242,
      created_at: now,
      content: "Upload attachment",
      tags: [
        ["x", hash],
        ...(usage ? [["usage", usage]] : []),
        ["t", "upload"],
        ["server", server],
        ["expiration", String(now + UPLOAD_TOKEN_SECONDS)],
      ],
    });
    signal.throwIfAborted();
    const bytes = new TextEncoder().encode(JSON.stringify(token));
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return put(
      url,
      file,
      {
        Authorization: `Nostr ${btoa(binary)}`,
        "Content-Type": file.type || "application/octet-stream",
        "X-SHA-256": hash,
      },
      signal,
      progress,
    );
  };
  return hostUpload(send, origin, webUploadable);
}
