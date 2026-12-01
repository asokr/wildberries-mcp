/**
 * Multi-tenant request identity helpers.
 *
 * Cabinet keys and logs must never contain a raw WB token or the internal
 * MCP secret. Comparisons of the shared secret go through
 * `crypto.timingSafeEqual`.
 */
import { createHash, timingSafeEqual } from "node:crypto";

const CABINET_ID_MAX = 128;
/** Stable ids only: digits, uuid, slug. Anything else falls back to a token hash. */
const SAFE_CABINET_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Short SHA-256 prefix. The raw token is not recoverable from the key. */
export function cabinetKeyFromToken(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/**
 * Cabinet id from `X-WB-Cabinet-Id`, or a short hash of the token when the
 * header is missing or unsafe (so the raw token can never become a map key).
 */
export function resolveCabinetKey(cabinetIdHeader: string | undefined, token: string): string {
  const hashed = cabinetKeyFromToken(token);
  if (cabinetIdHeader === undefined) return hashed;
  const cleaned = cabinetIdHeader.trim();
  if (!cleaned || cleaned.length > CABINET_ID_MAX || !SAFE_CABINET_ID.test(cleaned)) return hashed;
  // The header must not be the token or a string that contains it.
  if (cleaned === token || cleaned.includes(token)) return hashed;
  return cleaned;
}

/**
 * Constant-time string compare. Unequal lengths still call `timingSafeEqual`
 * (on fixed-size digests) so the function neither throws nor returns early.
 */
export function timingSafeStringEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length === b.length) return timingSafeEqual(a, b);
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  timingSafeEqual(ha, hb);
  return false;
}

/** Remove known secrets from a string. Matching is literal, longest first. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  const sorted = [...secrets].filter((s) => s.length >= 8).sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of sorted) {
    if (!out.includes(secret)) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}
