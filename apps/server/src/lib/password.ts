import { hash, verify } from '@node-rs/argon2';
// Argon2id with OWASP-recommended parameters (19 MiB, t=2, p=1).
const opts = { memoryCost: 19456, timeCost: 2, parallelism: 1, algorithm: 2 as const };
export const hashPassword = (pw: string) => hash(pw, opts);
export async function verifyPassword(hashStr: string, pw: string): Promise<boolean> {
  try { return await verify(hashStr, pw); } catch { return false; }
}
// Used to equalize timing when the account does not exist.
let dummy: string | null = null;
export async function dummyVerify(pw: string) { dummy ??= await hashPassword('nexus-dummy-password'); await verifyPassword(dummy, pw); }
