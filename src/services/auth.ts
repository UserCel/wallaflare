import { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { Env } from '../types';
import { timingSafeCompare, verifyApiToken, getConfig, isMasterPasswordConfigured } from '../db/queries';

export function getExpectedSecret(env: Env): string | undefined {
  return env.AUTH_TOKEN;
}

export function getClientSecret(env: Env): string {
  return env.CLIENT_SECRET || 'wallaflare';
}

export async function createSessionToken(env: Env, secretSeed?: string): Promise<string> {
  let seed = secretSeed;
  if (!seed && env.DB) {
    try {
      const stored = await getConfig(env.DB, 'admin_password');
      if (stored) seed = stored;
    } catch (e) {}
  }
  if (!seed) {
    seed = env.AUTH_TOKEN;
  }
  if (!seed) {
    return 'wallaflare_session_open';
  }
  const enc = new TextEncoder().encode(`${seed}:wallaflare_session_salt_v1`);
  const hash = await crypto.subtle.digest('SHA-256', enc);
  const hex = Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `wfl_sess_${hex.substring(0, 32)}`;
}

export async function validateSessionToken(
  c: Context<{ Bindings: Env }> | string | undefined | null,
  env: Env,
  knownConfigured?: boolean
): Promise<boolean> {
  const isConfigured = knownConfigured !== undefined
    ? knownConfigured
    : await isMasterPasswordConfigured(env.DB, env);
  if (!isConfigured) {
    return true;
  }

  let cookieVal: string | undefined;
  if (typeof c === 'object' && c !== null && 'req' in c) {
    cookieVal = getCookie(c as any, 'PHPSESSID') || getCookie(c as any, 'wf_auth_token');
  } else if (typeof c === 'string') {
    cookieVal = c;
  }

  if (!cookieVal) {
    return false;
  }

  // 1. Check against D1 hashed password session
  if (env.DB) {
    try {
      const d1Hash = await getConfig(env.DB, 'admin_password');
      if (d1Hash) {
        const expectedSession = await createSessionToken(env, d1Hash);
        if (timingSafeCompare(cookieVal, expectedSession)) {
          return true;
        }
      }
    } catch (e) {}
  }

  // 2. Check against env.AUTH_TOKEN session
  if (env.AUTH_TOKEN) {
    const expectedEnvSession = await createSessionToken(env, env.AUTH_TOKEN);
    if (timingSafeCompare(cookieVal, expectedEnvSession)) {
      return true;
    }
  }

  // 3. Check against api_tokens table (e.g. cookie contains valid token)
  if (env.DB) {
    try {
      const tokenCheck = await verifyApiToken(env.DB, cookieVal);
      if (tokenCheck.valid) {
        return true;
      }
    } catch (e) {}
  }

  return false;
}

export function extractToken(c: Context<{ Bindings: Env }>): string | null {
  const authHeader = c.req.header('Authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.substring(7).trim();
  }

  const tokenFromQuery = c.req.query('access_token') || c.req.query('token');
  if (tokenFromQuery) {
    return tokenFromQuery.trim();
  }

  const cookieToken = getCookie(c, 'wf_auth_token');
  if (cookieToken) {
    return cookieToken.trim();
  }

  return null;
}
