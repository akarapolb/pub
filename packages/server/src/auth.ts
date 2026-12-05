import { createHash, timingSafeEqual } from "node:crypto";

/** Keys are kept as their SHA-256, so what sits in memory (and in a heap dump) cannot be sent as a key. */
export const hashKey = (key: string): string => createHash("sha256").update(key, "utf8").digest("hex");

export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1]! : null;
}

export interface Credentials {
  /** SHA-256 of an API key to the product it opens. */
  keys: ReadonlyMap<string, string>;
  /** SHA-256 of the admin key, or null when there is none and the admin routes are shut. */
  adminKeyHash: string | null;
}

export type Identity = { kind: "product"; product: string } | { kind: "admin" };

const sameHash = (a: string, b: string): boolean => {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
};

export function identify(credentials: Credentials, token: string | null): Identity | null {
  if (!token) return null;
  const hash = hashKey(token);
  const product = credentials.keys.get(hash);
  if (product !== undefined) return { kind: "product", product };
  if (credentials.adminKeyHash !== null && sameHash(hash, credentials.adminKeyHash)) return { kind: "admin" };
  return null;
}
