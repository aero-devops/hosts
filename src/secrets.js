import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Join tokens and host keys are 192 random bits. The hub keeps only their
 * SHA-256 digests, so its data file never holds a usable credential.
 */
export function newSecret(prefix) {
  return `${prefix}_${randomBytes(24).toString('base64url')}`;
}

export function digest(secret) {
  return createHash('sha256').update(String(secret)).digest('hex');
}

/** Compares a secret with a stored digest in constant time. */
export function matches(secret, storedDigest) {
  if (typeof secret !== 'string' || typeof storedDigest !== 'string') return false;
  const a = Buffer.from(digest(secret), 'hex');
  const b = Buffer.from(storedDigest, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
