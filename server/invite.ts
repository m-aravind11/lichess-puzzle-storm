import { createHmac, timingSafeEqual } from 'node:crypto';

export interface Invite {
  code: string;
  userId: string;
  name: string;
  /** Unix seconds. */
  expiresAt: number;
}

const mac = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest();

export function signInvite(secret: string, { code, userId, name, expiresAt }: Invite): string {
  const payload = Buffer.from(JSON.stringify({ s: code, u: userId, n: name, exp: expiresAt })).toString('base64url');
  return `${payload}.${mac(secret, payload).toString('base64url')}`;
}

/** The invite's claims if `token` was signed with `secret`; expiry is left to the caller. */
export function verifyInvite(secret: string, token: string): Invite | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(secret, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof c.s !== 'string' || typeof c.u !== 'string' || !c.u || typeof c.n !== 'string' || !Number.isInteger(c.exp))
      return null;
    return { code: c.s, userId: c.u, name: c.n, expiresAt: c.exp };
  } catch {
    return null;
  }
}
