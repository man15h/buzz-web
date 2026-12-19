import { schnorr } from "@noble/curves/secp256k1.js";
import { hexToBytes } from "@noble/hashes/utils.js";

export type SignatureClaim = { id: string; pubkey: string; sig: string };

const hex = (value: string, length: number) =>
  value.length === length && /^[0-9a-f]+$/.test(value);

/** BIP-340 over each claim's `id`, for the browser host's `verifySignatures`. */
export function verifyClaims(claims: readonly SignatureClaim[]) {
  return claims.map(({ id, pubkey, sig }) => {
    if (!hex(id, 64) || !hex(pubkey, 64) || !hex(sig, 128)) return false;
    try {
      return schnorr.verify(
        hexToBytes(sig),
        hexToBytes(id),
        hexToBytes(pubkey),
      );
    } catch {
      return false;
    }
  });
}
