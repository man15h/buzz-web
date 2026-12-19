import { verifyClaims, type SignatureClaim } from "./web-verify";

self.onmessage = ({
  data,
}: MessageEvent<{ id: number; claims: SignatureClaim[] }>) => {
  self.postMessage({ id: data.id, valid: verifyClaims(data.claims) });
};
