import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import type { User } from '@gier/db';
import type { Ctx } from '../context';
import { defaultUser, ensureUser } from './users';

/**
 * Who sends a request (ADR-017). Without accounts everyone is the default user. With Cloudflare
 * Access, Gier checks the signed token Access adds to every request instead of trusting the plain
 * email header: anyone who reaches Gier around Access (LAN, container port) could set that header.
 */
export type Identity = { ok: true; user: User } | { ok: false; reason: string };

export async function identify(ctx: Ctx, headers: Headers): Promise<Identity> {
  switch (ctx.env.GIER_AUTH) {
    case 'none':
      return { ok: true, user: defaultUser(ctx) };
    case 'header': {
      const email = headers.get(ctx.env.GIER_AUTH_HEADER)?.trim();
      if (!email || !email.includes('@')) return { ok: false, reason: 'no_identity' };
      return { ok: true, user: ensureUser(ctx, email, email) };
    }
    case 'cloudflare-access': {
      const token = headers.get('cf-access-jwt-assertion') ?? cookie(headers, 'CF_Authorization');
      if (!token) return { ok: false, reason: 'no_token' };
      const claims = await verifyAccessToken(ctx, token);
      if (!claims.ok) return claims;
      return { ok: true, user: ensureUser(ctx, claims.email, claims.email) };
    }
  }
}

function cookie(headers: Headers, name: string): string | null {
  for (const part of (headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=') || null;
  }
  return null;
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

const KEYS_TTL_MS = 3600_000;
const keyCache = new Map<string, { at: number; keys: Map<string, KeyObject> }>();

/** Only for tests. */
export const forgetAccessKeys = () => keyCache.clear();

async function accessKeys(ctx: Ctx, refresh: boolean): Promise<Map<string, KeyObject>> {
  const team = ctx.env.CF_ACCESS_TEAM_DOMAIN!;
  const cached = keyCache.get(team);
  const age = cached ? ctx.now().getTime() - cached.at : Infinity;
  // A refresh for an unknown key id at most once a minute, so made-up ids cannot hammer Access.
  if (cached && (refresh ? age < 60_000 : age < KEYS_TTL_MS)) return cached.keys;
  const res = await ctx.http(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Cloudflare Access certs: HTTP ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, KeyObject>();
  for (const jwk of body.keys ?? [])
    if (jwk.kid && jwk.kty === 'RSA')
      keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
  keyCache.set(team, { at: ctx.now().getTime(), keys });
  return keys;
}

const b64json = (part: string) =>
  JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;

/** Verifies a Cloudflare Access application token (RS256, issuer = team domain, audience = AUD). */
export async function verifyAccessToken(
  ctx: Ctx,
  token: string,
): Promise<{ ok: true; email: string } | { ok: false; reason: string }> {
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_token' };
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = b64json(h);
    claims = b64json(p);
  } catch {
    return { ok: false, reason: 'malformed_token' };
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string')
    return { ok: false, reason: 'unsupported_token' };
  let key = (await accessKeys(ctx, false)).get(header.kid);
  // Access rotates its keys; an unknown key id may be a new one.
  if (!key) key = (await accessKeys(ctx, true)).get(header.kid);
  if (!key) return { ok: false, reason: 'unknown_key' };
  const valid = verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
  if (!valid) return { ok: false, reason: 'bad_signature' };

  const now = ctx.now().getTime() / 1000;
  const skew = 60;
  if (claims.iss !== `https://${ctx.env.CF_ACCESS_TEAM_DOMAIN}`)
    return { ok: false, reason: 'issuer' };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(ctx.env.CF_ACCESS_AUD)) return { ok: false, reason: 'audience' };
  if (typeof claims.exp !== 'number' || claims.exp + skew < now)
    return { ok: false, reason: 'expired' };
  if (typeof claims.nbf === 'number' && claims.nbf - skew > now)
    return { ok: false, reason: 'not_yet_valid' };
  // Service tokens have no email: they are not a person with products.
  if (typeof claims.email !== 'string' || !claims.email.includes('@'))
    return { ok: false, reason: 'no_email' };
  return { ok: true, email: claims.email.toLowerCase() };
}
