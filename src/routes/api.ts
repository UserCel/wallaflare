import { OTA_VERSION, OTA_MIN_NATIVE_VERSION, OTA_CHECKSUM, KOPLUGIN_VERSION } from '../views/ota-meta';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { Env, EntryRow, WallabagEntry, TagItem } from '../types';
import {
  getEntries,
  getEntryById,
  getEntriesByIds,
  getEntryByUrl,
  checkEntriesExistByHashes,
  checkEntriesExistByUrls,
  sha1Hex,
  createEntry,
  updateEntry,
  deleteEntry,
  deleteEntriesBatch,
  updateEntriesBatch,
  addTagsToEntriesBatch,
  removeTagFromEntriesBatch,
  entryRowToWallabag,
  getTags,
  getEntryAnnotations,
  createAnnotation,
  updateAnnotation,
  deleteAnnotation,
  getEntryTags,
  addTagsToEntry,
  removeTagFromEntry,
  deleteTag,
  renameOrMergeTag,
  getLibraryCounts,
  getSiteCookies,
  getSiteCookieForDomain,
  saveSiteCookie,
  toggleSiteCookie,
  deleteSiteCookie,
  clearAllSiteCookies,
  getCurrentSyncRevision,
  bumpSyncRevision,
  getSyncState,
  getDeletedEntriesSince,
  checkAuthRateLimit,
  recordFailedAuthAttempt,
  resetAuthRateLimit,
  timingSafeCompare,
  slugify,
  wipeDatabase,
  createApiToken,
  verifyApiToken,
  getApiTokens,
  revokeApiToken,
  getReadingWpm,
  setReadingWpm,
  renameApiToken,
  deleteApiToken,
  verifyMasterPassword,
  setMasterPassword,
  isMasterPasswordConfigured,
  getOrCreateFeedToken,
  setFeedToken,
  getConfig
} from '../db/queries';
import { extractDomain, escapeHtmlText, calculateReadingTime } from '../utils/text';
import { getClientSecret, createSessionToken, validateSessionToken } from '../services/auth';


export function getClientIp(c: any): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    c.req.header('x-real-ip') ||
    '127.0.0.1'
  );
}

async function hasConfiguredReadToken(db: D1Database | undefined, env: Env): Promise<boolean> {
  if (env?.READ_TOKEN && String(env.READ_TOKEN).trim().length > 0) {
    return true;
  }
  if (db) {
    try {
      const feedTok = await getConfig(db, 'feed_token');
      if (feedTok && feedTok.trim().length > 0) {
        return true;
      }
    } catch {}
  }
  return false;
}

export const apiRouter = new Hono<{ Bindings: Env }>();

// -------------------------------------------------------------
// Authentication Middleware
// -------------------------------------------------------------
export const authMiddleware = async (c: any, next: any) => {
  // Skip verify and token exchange endpoints as they handle their own validation
  if (
    c.req.path === '/api/auth/verify' ||
    c.req.path === '/api/auth/token' ||
    c.req.path === '/oauth/v2/token' ||
    c.req.path === '/api/oauth/v2/token'
  ) {
    return next();
  }

  const isConfigured = await isMasterPasswordConfigured(c.env.DB, c.env);
  if (!isConfigured) {
    return next();
  }

  // Allow web session cookie (PHPSESSID) if valid
  if (await validateSessionToken(c, c.env, true)) {
    return next();
  }

  const authHeader = c.req.header('Authorization');
  let token = '';

  if (authHeader && /^bearer\s+/i.test(authHeader)) {
    token = authHeader.replace(/^bearer\s+/i, '').trim();
  } else {
    token = c.req.query('access_token') || c.req.query('token') || '';
  }

  if (!token) {
    token = getCookie(c, 'wf_auth_token') || '';
  }

  // If no token was provided at all (e.g. unauthenticated guest / logged out visitor),
  // reject immediately with 401 without consuming failed rate-limit attempts.
  if (!token) {
    return c.json({
      error: 'Unauthorized',
      message: 'Authentication required. Please provide a valid device or API token.'
    }, 401);
  }

  const ip = getClientIp(c);
  const rateLimit = await checkAuthRateLimit(c.env.DB, ip);
  if (!rateLimit.allowed) {
    return c.json({
      error: 'rate_limited',
      error_description: `Too many failed login attempts. Locked out for ${rateLimit.remaining_minutes || 15} minutes.`,
      locked: true,
      remaining_minutes: rateLimit.remaining_minutes || 15,
      remaining_seconds: rateLimit.remaining_seconds || 900
    }, 429);
  }

  // Zero-Trust Token Verification: verify token against api_tokens table
  const tokenCheck = await verifyApiToken(c.env.DB, token);
  if (tokenCheck.valid) {
    if (rateLimit.has_record) {
      await resetAuthRateLimit(c.env.DB, ip);
    }
    c.set('apiToken', tokenCheck.tokenRow);
    return next();
  }

  // The master password is intentionally NOT accepted on protected endpoints — only issued tokens.
  const failure = await recordFailedAuthAttempt(c.env.DB, ip);
  if (failure.locked) {
    return c.json({
      error: 'rate_limited',
      error_description: 'Too many failed login attempts. You are locked out for 15 minutes.',
      locked: true,
      remaining_minutes: 15,
      attempts_left: 0
    }, 429);
  }

  return c.json({
    error: 'Unauthorized',
    message: `Invalid or revoked device/API token. ${failure.attempts_left} attempt${failure.attempts_left === 1 ? '' : 's'} remaining before a 15-minute lockout.`,
    attempts_left: failure.attempts_left
  }, 401);
};

// -------------------------------------------------------------
// Version & App Handshake
// -------------------------------------------------------------
const versionHandler = (c: any) => {
  c.header('Content-Type', 'application/json');
  return c.text(JSON.stringify('2.6.9'));
};

apiRouter.get('/api/version', versionHandler);
apiRouter.get('/api/version.json', versionHandler);

const infoHandler = async (c: any) => {
  const hasReadToken = await hasConfiguredReadToken(c.env?.DB, c.env);
  return c.json({
    appname: c.env?.APP_NAME || 'Wallaflare',
    version: '2.6.9',
    allowed_registration: false,
    has_read_token: hasReadToken,
  });
};


// -------------------------------------------------------------
// Capacitor OTA App Update Endpoints
// -------------------------------------------------------------
const appVersionHandler = async (c: any) => {
  const hasReadToken = await hasConfiguredReadToken(c.env?.DB, c.env);
  c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
  return c.json({
    version: OTA_VERSION,
    min_native_version: OTA_MIN_NATIVE_VERSION,
    checksum: OTA_CHECKSUM,
    url: '/api/app/bundle.zip',
    has_read_token: hasReadToken,
  });
};

apiRouter.get('/api/app/version', appVersionHandler);
apiRouter.get('/api/app/version.json', appVersionHandler);

// -------------------------------------------------------------
// KOReader Plugin OTA Endpoints
// -------------------------------------------------------------
const kopluginVersionHandler = (c: any) => {
  c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
  return c.json({
    version: KOPLUGIN_VERSION,
    zip_url: '/download/wallaflare.koplugin.zip',
    files_url: '/api/app/koplugin/files.json',
  });
};

const kopluginFilesHandler = async (c: any) => {
  const { KOPLUGIN_FILES } = await import('../views/koplugin-bundle');
  c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
  return c.json({
    version: KOPLUGIN_VERSION,
    files: KOPLUGIN_FILES,
  });
};

apiRouter.get('/api/app/koplugin/version', kopluginVersionHandler);
apiRouter.get('/api/app/koplugin/version.json', kopluginVersionHandler);
apiRouter.get('/api/app/koplugin/files', kopluginFilesHandler);
apiRouter.get('/api/app/koplugin/files.json', kopluginFilesHandler);


let cachedOtaBundleBytes: Uint8Array | null = null;

apiRouter.get('/api/app/bundle.zip', async (c: any) => {
  if (!cachedOtaBundleBytes) {
    const { OTA_BUNDLE_B64 } = await import('../views/ota-bundle');
    const binaryString = atob(OTA_BUNDLE_B64);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    cachedOtaBundleBytes = bytes;
  }

  c.header('Content-Type', 'application/zip');
  c.header('Content-Disposition', 'attachment; filename="bundle.zip"');
  c.header('Cache-Control', 'public, max-age=86400');
  return c.body(cachedOtaBundleBytes);
});

apiRouter.get('/api/info', infoHandler);
apiRouter.get('/api/info.json', infoHandler);


// -------------------------------------------------------------
// OAuth2 Token Endpoints
// -------------------------------------------------------------
function parseOAuthClientLabel(ua: string, deviceName?: string): string {
  const cleanDevice = String(deviceName || '').trim();
  if (cleanDevice) {
    if (/koreader/i.test(cleanDevice)) return cleanDevice;
    return `Wallabag (${cleanDevice})`;
  }

  if (!ua) return 'Wallabag Client';

  // 1. Official KOReader Wallabag Plugin
  if (/koreader/i.test(ua)) {
    const modelMatch = ua.match(/KOReader\/[^\(]*\(([^\s;,\)]+)/i);
    if (modelMatch && modelMatch[1]) {
      return `KOReader Wallabag (${modelMatch[1]})`;
    }
    return 'KOReader Wallabag';
  }

  // 2. Official Wallabag Android App
  if (/wallabag.*android|okhttp|InThePoche|fr\.gaulupeau/i.test(ua)) {
    return 'Wallabag Android App';
  }

  // 3. Wallabagger Browser Extension / Browser Clients
  let os = '';
  if (/android/i.test(ua)) os = 'Android';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/macintosh|mac os x/i.test(ua)) os = 'macOS';
  else if (/windows/i.test(ua)) os = 'Windows';
  else if (/cros/i.test(ua)) os = 'ChromeOS';
  else if (/linux/i.test(ua)) os = 'Linux';

  let browser = '';
  if (/edg/i.test(ua)) browser = 'Edge';
  else if (/chrome|crios/i.test(ua)) browser = 'Chrome';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/safari/i.test(ua)) browser = 'Safari';

  if (browser && os) {
    return `Wallabag Client (${browser} on ${os})`;
  } else if (os) {
    return `Wallabag Client (${os})`;
  } else if (/wallabag/i.test(ua)) {
    return 'Wallabag Client';
  }

  return 'Wallabag OAuth Client';
}

const oauthTokenHandler = async (c: any) => {
  const ip = getClientIp(c);
  const rateLimit = await checkAuthRateLimit(c.env.DB, ip);
  if (!rateLimit.allowed) {
    return c.json({
      error: 'rate_limited',
      error_description: `Too many failed login attempts. Locked out for ${rateLimit.remaining_minutes || 15} minutes.`,
      locked: true,
      remaining_minutes: rateLimit.remaining_minutes || 15,
      remaining_seconds: rateLimit.remaining_seconds || 900
    }, 429);
  }

  let grantType = '';
  let clientId = '';
  let clientSecret = '';
  let username = '';
  let password = '';
  let deviceName = '';
  let body: any = {};

  const contentType = c.req.header('Content-Type') || '';
  if (contentType.includes('application/json')) {
    body = await c.req.json().catch(() => ({}));
    grantType = body.grant_type || '';
    clientId = body.client_id || '';
    clientSecret = body.client_secret || '';
    username = body.username || '';
    password = body.password || '';
    deviceName = body.device_name || body.device || '';
  } else {
    body = await c.req.parseBody().catch(() => ({}));
    grantType = String(body.grant_type || '');
    clientId = String(body.client_id || '');
    clientSecret = String(body.client_secret || '');
    username = String(body.username || '');
    password = String(body.password || '');
    deviceName = String(body.device_name || body.device || '');
  }

  const isConfigured = await isMasterPasswordConfigured(c.env.DB, c.env);
  const expectedClientSecret = getClientSecret(c.env);

  let refreshTokenRowId: number | null = null;
  if (isConfigured) {
    let isMatch = false;

    if (grantType === 'password' || !grantType) {
      const expectedUsername = (c.env.USERNAME || 'wallaflare').toLowerCase();
      const usernameCandidate = String(username || body.username || '').trim().toLowerCase();
      const isUserValid = usernameCandidate === expectedUsername;
      const passwordCandidate = password || body.password || '';
      const passCheck = await verifyMasterPassword(c.env.DB, c.env, passwordCandidate);
      const isPasswordValid = passCheck.valid;
      // client_id / client_secret are public Wallabag-compat identifiers (shown on /developer);
      // the password above is what actually authenticates.
      const isSecretValid = !clientSecret || Boolean(isPasswordValid) || timingSafeCompare(clientSecret, expectedClientSecret) || (c.env.AUTH_TOKEN && timingSafeCompare(clientSecret, c.env.AUTH_TOKEN)) || timingSafeCompare(clientSecret, 'wallaflare');
      isMatch = Boolean(isUserValid && isPasswordValid && isSecretValid);
    } else if (grantType === 'client_credentials') {
      // Never accept public CLIENT_SECRET as an authentication credential; require master password.
      const candidate = password || clientSecret;
      const passCheck = await verifyMasterPassword(c.env.DB, c.env, candidate);
      isMatch = Boolean(candidate && passCheck.valid);
    } else if (grantType === 'refresh_token') {
      const refreshToken = String(c.req.query('refresh_token') || body.refresh_token || '');
      const tokenCheck = await verifyApiToken(c.env.DB, refreshToken);
      isMatch = tokenCheck.valid;
      if (tokenCheck.valid && tokenCheck.tokenRow?.id) {
        refreshTokenRowId = Number(tokenCheck.tokenRow.id);
      }
    } else {
      const candidate = password || clientSecret;
      const passCheck = await verifyMasterPassword(c.env.DB, c.env, candidate);
      isMatch = passCheck.valid;
    }

    if (!isMatch) {
      const failure = await recordFailedAuthAttempt(c.env.DB, ip);
      if (failure.locked) {
        return c.json({
          error: 'rate_limited',
          error_description: 'Too many failed login attempts. Locked out for 15 minutes.',
          locked: true,
          remaining_minutes: 15,
          attempts_left: 0
        }, 429);
      }
      return c.json({
        error: 'invalid_grant',
        error_description: `Invalid username and password combination. ${failure.attempts_left} attempt${failure.attempts_left === 1 ? '' : 's'} remaining before a 15-minute lockout.`,
        attempts_left: failure.attempts_left
      }, 400);
    }
  }

  await resetAuthRateLimit(c.env.DB, ip);

  // Issue real cryptographic token into api_tokens table
  const label = parseOAuthClientLabel(c.req.header('user-agent') || '', deviceName);

  // Rotate refresh_token in place (revoke old token so refresh doesn't leak unbounded tokens)
  if (grantType === 'refresh_token' && refreshTokenRowId && c.env.DB) {
    try {
      await c.env.DB.prepare('DELETE FROM api_tokens WHERE id = ?').bind(refreshTokenRowId).run();
    } catch {
      // Ignore if table doesn't exist
    }
  }

  // Prune any ephemeral test-probe tokens created for the exact same client in the last 2 minutes
  // (e.g. Wallabag Android App runs TestConnectionTask probe immediately followed by SaveConfigurationTask)
  if (c.env.DB && label && (grantType === 'password' || !grantType)) {
    try {
      const cutoffIso = new Date(Date.now() - 2 * 60_000).toISOString();
      await c.env.DB.prepare(`
        DELETE FROM api_tokens 
        WHERE label = ? 
          AND created_at > ?
      `).bind(label, cutoffIso).run();
    } catch {
      // Ignore if table doesn't exist yet
    }
  }

  const tokenObj = await createApiToken(c.env.DB, label, 'wfl_tok_');

  return c.json({
    access_token: tokenObj.token,
    expires_in: 86400 * 365,
    token_type: 'bearer',
    scope: null,
    refresh_token: tokenObj.token,
  });
};

apiRouter.post('/oauth/v2/token', oauthTokenHandler);
apiRouter.post('/api/oauth/v2/token', oauthTokenHandler);

// -------------------------------------------------------------
// Direct Token Exchange Endpoint (for KOReader & Web Dashboard)
// -------------------------------------------------------------
function parseUserAgentLabel(ua: string): string {
  if (!ua) return 'Device Token';
  if (/koreader/i.test(ua)) {
    const modelMatch = ua.match(/KOReader\/[^\(]*\(([^\s;,\)]+)/i);
    if (modelMatch && modelMatch[1]) {
      return `KOReader (${modelMatch[1]})`;
    }
    return 'KOReader Plugin';
  }
  if (/wallabag/i.test(ua)) return 'Wallabag Client';
  let os = '';
  if (/android/i.test(ua)) os = 'Android';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/macintosh|mac os x/i.test(ua)) os = 'macOS';
  else if (/windows/i.test(ua)) os = 'Windows';
  else if (/linux/i.test(ua)) os = 'Linux';

  let browser = '';
  if (/edg/i.test(ua)) browser = 'Edge';
  else if (/chrome|crios/i.test(ua)) browser = 'Chrome';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/safari/i.test(ua)) browser = 'Safari';

  if (browser && os) return `Web Browser (${browser} on ${os})`;
  if (os) return `Device (${os})`;
  return 'Device Token';
}

apiRouter.post('/api/auth/token', async (c: any) => {
  const ip = getClientIp(c);
  const rateLimit = await checkAuthRateLimit(c.env.DB, ip);
  if (!rateLimit.allowed) {
    return c.json({
      success: false,
      error: 'rate_limited',
      message: `Too many failed attempts. Locked out for ${rateLimit.remaining_minutes || 15} minutes.`,
      locked: true,
      remaining_minutes: rateLimit.remaining_minutes || 15,
      remaining_seconds: rateLimit.remaining_seconds || 900
    }, 429);
  }

  const isConfigured = await isMasterPasswordConfigured(c.env.DB, c.env);
  const body = await c.req.json().catch(() => ({}));
  const password = String(body.password || body.token || '');
  const rawLabel = String(body.label || body.device_name || '').trim();
  const label = rawLabel || parseUserAgentLabel(c.req.header('user-agent') || '');

  if (isConfigured) {
    if (!password) {
      return c.json({
        success: false,
        error: 'missing_password',
        message: 'Master password is required.'
      }, 400);
    }
    const passCheck = await verifyMasterPassword(c.env.DB, c.env, password);
    const isMasterValid = passCheck.valid;
    if (!isMasterValid) {
      // If the provided secret is already a valid active device token / PAT, accept and reuse it directly
      const tokenCheck = await verifyApiToken(c.env.DB, password);
      if (tokenCheck.valid && tokenCheck.tokenRow) {
        await resetAuthRateLimit(c.env.DB, ip);
        return c.json({
          success: true,
          token: password,
          id: tokenCheck.tokenRow.id,
          label: tokenCheck.tokenRow.label,
          token_prefix: tokenCheck.tokenRow.token_prefix,
          created_at: tokenCheck.tokenRow.created_at
        });
      }

      const failure = await recordFailedAuthAttempt(c.env.DB, ip);
      if (failure.locked) {
        return c.json({
          success: false,
          error: 'rate_limited',
          message: 'Too many failed login attempts. Locked out for 15 minutes.',
          locked: true,
          remaining_minutes: 15,
          attempts_left: 0
        }, 429);
      }
      return c.json({
        success: false,
        error: 'invalid_password',
        message: `Incorrect master password. ${failure.attempts_left} attempt${failure.attempts_left === 1 ? '' : 's'} remaining before lockout.`,
        attempts_left: failure.attempts_left
      }, 401);
    }
  }

  await resetAuthRateLimit(c.env.DB, ip);
  const tokenObj = await createApiToken(c.env.DB, label, 'wfl_tok_');

  return c.json({
    success: true,
    token: tokenObj.token,
    id: tokenObj.id,
    label: tokenObj.label,
    token_prefix: tokenObj.token_prefix,
    created_at: tokenObj.created_at
  });
});

// -------------------------------------------------------------
// Auth Verify Endpoint (with rate-limiting & attempts feedback)
// -------------------------------------------------------------
apiRouter.post('/api/auth/verify', async (c: any) => {
  const ip = getClientIp(c);
  const rateLimit = await checkAuthRateLimit(c.env.DB, ip);
  if (!rateLimit.allowed) {
    return c.json({
      success: false,
      error: 'rate_limited',
      message: `Too many failed login attempts. Locked out for ${rateLimit.remaining_minutes || 15} minutes.`,
      locked: true,
      remaining_minutes: rateLimit.remaining_minutes || 15,
      remaining_seconds: rateLimit.remaining_seconds || 900
    }, 429);
  }

  const isConfigured = await isMasterPasswordConfigured(c.env.DB, c.env);
  if (!isConfigured) {
    return c.json({ success: true, attempts_left: 5 });
  }

  let token = '';
  const authHeader = c.req.header('Authorization');
  if (authHeader && /^bearer\s+/i.test(authHeader)) {
    token = authHeader.replace(/^bearer\s+/i, '').trim();
  } else {
    const body = await c.req.json().catch(() => ({}));
    token = body.token || body.password || '';
  }

  // Check master password OR check if it is an active device token
  const passCheck = await verifyMasterPassword(c.env.DB, c.env, token);
  const isMasterValid = passCheck.valid;
  let isTokenValid = false;
  if (!isMasterValid) {
    const check = await verifyApiToken(c.env.DB, token);
    isTokenValid = check.valid;
  }

  if (isMasterValid || isTokenValid) {
    await resetAuthRateLimit(c.env.DB, ip);
    return c.json({ success: true, attempts_left: 5 });
  }

  const failure = await recordFailedAuthAttempt(c.env.DB, ip);
  if (failure.locked) {
    return c.json({
      success: false,
      error: 'rate_limited',
      message: 'Too many failed login attempts. You are locked out for 15 minutes.',
      locked: true,
      remaining_minutes: 15,
      attempts_left: 0
    }, 429);
  }

  return c.json({
    success: false,
    error: 'invalid_token',
    message: `Incorrect credentials! ${failure.attempts_left} attempt${failure.attempts_left === 1 ? '' : 's'} remaining before a 15-minute lockout.`,
    attempts_left: failure.attempts_left
  }, 400);
});

// -------------------------------------------------------------
// Personal Access Tokens & Connected Devices Management
// -------------------------------------------------------------
apiRouter.get('/api/tokens', authMiddleware, async (c: any) => {
  const tokens = await getApiTokens(c.env.DB);
  return c.json({ tokens });
});

apiRouter.post('/api/tokens', authMiddleware, async (c: any) => {
  const body = await c.req.json().catch(() => ({}));
  const label = String(body.label || 'Personal Access Token').trim();
  const tokenObj = await createApiToken(c.env.DB, label, 'wfl_pat_');
  return c.json({
    success: true,
    token: tokenObj.token,
    id: tokenObj.id,
    label: tokenObj.label,
    token_prefix: tokenObj.token_prefix,
    created_at: tokenObj.created_at
  }, 201);
});

apiRouter.delete('/api/tokens/:id', authMiddleware, async (c: any) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id) || id <= 0) {
    return c.json({ error: 'Invalid token ID' }, 400);
  }
  const revoked = await revokeApiToken(c.env.DB, id);
  if (!revoked) {
    return c.json({ error: 'Token not found or already deleted' }, 404);
  }
  return c.json({ success: true, message: 'Token deleted successfully' });
});

const renameTokenHandler = async (c: any) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id) || id <= 0) {
    return c.json({ error: 'Invalid token ID' }, 400);
  }
  const body = await c.req.json().catch(() => ({}));
  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (!label) {
    return c.json({ error: 'Token label is required' }, 400);
  }
  const result = await renameApiToken(c.env.DB, id, label);
  if (!result.success) {
    return c.json(
      { error: result.error || 'Failed to rename token' },
      result.error === 'Token not found or revoked' ? 404 : 400
    );
  }
  return c.json({ success: true, id, label: result.label });
};

apiRouter.patch('/api/tokens/:id', authMiddleware, renameTokenHandler);
apiRouter.put('/api/tokens/:id', authMiddleware, renameTokenHandler);

apiRouter.post('/api/oauth/v2/token', oauthTokenHandler);


// -------------------------------------------------------------
// Annotations & Highlights Endpoints (Wallabag v2 Compatible)
// -------------------------------------------------------------
const getAnnotationsHandler = async (c: any) => {
  let rawId = c.req.param('entryId') || '';
  rawId = rawId.replace(/\.json$/, '');
  const entryId = Number(rawId);
  if (isNaN(entryId) || entryId <= 0) {
    return c.json({ error: 'Invalid entry ID' }, 400);
  }
  const annotations = await getEntryAnnotations(c.env.DB, entryId);
  return c.json({
    total: annotations.length,
    rows: annotations,
  });
};

const createAnnotationHandler = async (c: any) => {
  let rawId = c.req.param('entryId') || '';
  rawId = rawId.replace(/\.json$/, '');
  const entryId = Number(rawId);
  if (isNaN(entryId) || entryId <= 0) {
    return c.json({ error: 'Invalid entry ID' }, 400);
  }

  const body = await c.req.json().catch(() => ({}));
  const rawQuote = body.quote !== undefined ? String(body.quote).trim() : '';
  const rawText = body.text !== undefined && body.quote !== undefined ? String(body.text) : (body.comment !== undefined ? String(body.comment) : (body.text !== undefined ? String(body.text) : ''));
  const ranges = Array.isArray(body.ranges) ? body.ranges : [];
  const target = body.target || null;

  // An annotation is valid if it has a quote (pure highlight), a note (text/comment), or valid DOM ranges/target
  const hasRanges = ranges.some((r: any) => r && (r.start || r.end || Number(r.startOffset) > 0 || Number(r.endOffset) > 0));
  if (!rawQuote && !rawText && !hasRanges && !target) {
    return c.json({ error: 'Annotation must contain quote text, a note, or valid ranges' }, 400);
  }

  const quote = rawQuote;
  const text = rawText;
  const color = String(body.color || 'yellow');

  const annotation = await createAnnotation(c.env.DB, entryId, { quote, text, color, ranges, target });
  return c.json(annotation, 201);
};

const updateAnnotationHandler = async (c: any) => {
  let rawId = c.req.param('id') || '';
  rawId = rawId.replace(/\.json$/, '');
  const id = Number(rawId);
  if (isNaN(id) || id <= 0) {
    return c.json({ error: 'Invalid annotation ID' }, 400);
  }

  const body = await c.req.json().catch(() => ({}));
  const annotation = await updateAnnotation(c.env.DB, id, {
    text: body.text !== undefined ? String(body.text) : (body.comment !== undefined ? String(body.comment) : undefined),
    quote: body.quote !== undefined ? String(body.quote) : undefined,
    ranges: Array.isArray(body.ranges) ? body.ranges : undefined,
    color: body.color !== undefined ? String(body.color) : undefined,
    target: body.target !== undefined ? body.target : undefined,
    updated_at: body.updated_at !== undefined ? String(body.updated_at) : undefined
  });

  if (!annotation) {
    return c.json({ error: 'Annotation not found' }, 404);
  }
  return c.json(annotation);
};

const deleteAnnotationHandler = async (c: any) => {
  let rawId = c.req.param('id') || '';
  rawId = rawId.replace(/\.json$/, '');
  const id = Number(rawId);
  if (isNaN(id) || id <= 0) {
    return c.json({ error: 'Invalid annotation ID' }, 400);
  }

  const deleted = await deleteAnnotation(c.env.DB, id);
  if (!deleted) {
    return c.json({ error: 'Annotation not found' }, 404);
  }
  return c.json({ success: true, message: 'Annotation deleted' });
};

apiRouter.get('/api/annotations/:entryId', authMiddleware, getAnnotationsHandler);
apiRouter.get('/api/annotations/:entryId.json', authMiddleware, getAnnotationsHandler);
apiRouter.post('/api/annotations/:entryId', authMiddleware, createAnnotationHandler);
apiRouter.post('/api/annotations/:entryId.json', authMiddleware, createAnnotationHandler);
apiRouter.put('/api/annotations/:id', authMiddleware, updateAnnotationHandler);
apiRouter.put('/api/annotations/:id.json', authMiddleware, updateAnnotationHandler);
apiRouter.patch('/api/annotations/:id', authMiddleware, updateAnnotationHandler);
apiRouter.patch('/api/annotations/:id.json', authMiddleware, updateAnnotationHandler);
apiRouter.delete('/api/annotations/:id', authMiddleware, deleteAnnotationHandler);
apiRouter.delete('/api/annotations/:id.json', authMiddleware, deleteAnnotationHandler);

// -------------------------------------------------------------
// Tag Management Endpoints
// -------------------------------------------------------------
const tagsHandler = async (c: any) => {
  const tags = await getTags(c.env.DB);
  const cacheHeader = c.req.header('Cache-Control') || '';
  const isNoCache = cacheHeader.includes('no-cache') || Boolean(c.req.query('_t')) || Boolean(c.req.query('t'));
  if (isNoCache) {
    c.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
  } else {
    c.header('Cache-Control', 'private, max-age=300, stale-while-revalidate=600');
  }
  return c.json(tags);
};

apiRouter.get('/api/tags', authMiddleware, tagsHandler);
apiRouter.get('/api/tags.json', authMiddleware, tagsHandler);

const createTagHandler = async (c: any) => {
  let label = '';
  const contentType = c.req.header('Content-Type') || '';
  if (contentType.includes('application/json')) {
    const body = await c.req.json().catch(() => ({}));
    label = body.label || body.tag || body.name || '';
  } else {
    const form = await c.req.parseBody().catch(() => ({}));
    label = String(form.label || form.tag || form.name || '');
  }

  if (!label || !label.trim()) {
    return c.json({ error: 'Tag label is required' }, 400);
  }

  const cleanLabel = label.trim();
  const slug = slugify(cleanLabel);

  await c.env.DB.prepare('INSERT OR IGNORE INTO tags (label, slug) VALUES (?, ?)').bind(cleanLabel, slug).run();
  const tag = await (c.env.DB as D1Database).prepare('SELECT id, label, slug FROM tags WHERE slug = ? LIMIT 1').bind(slug).first<TagItem>();

  return c.json(tag || { id: Date.now(), label: cleanLabel, slug, entry_count: 0 }, 200);
};

apiRouter.post('/api/tags', authMiddleware, createTagHandler);
apiRouter.post('/api/tags.json', authMiddleware, createTagHandler);

const deleteGlobalTagHandler = async (c: any) => {
  const param = decodeURIComponent(c.req.param('id').replace(/\.json$/, ''));
  const ok = await deleteTag(c.env.DB, param);
  return c.json({ success: ok });
};

apiRouter.delete('/api/tags/:id', authMiddleware, deleteGlobalTagHandler);
apiRouter.delete('/api/tags/:id.json', authMiddleware, deleteGlobalTagHandler);

const patchGlobalTagHandler = async (c: any) => {
  const rawId = decodeURIComponent(c.req.param('id').replace(/\.json$/, '')).trim();
  if (!rawId) return c.json({ error: 'Invalid Tag ID' }, 400);
  let tagId: number | null = null;
  const parsed = Number(rawId);
  if (/^\d+$/.test(rawId) && Number.isInteger(parsed) && parsed > 0) {
    tagId = parsed;
  } else {
    const clean = rawId.replace(/^#+/, '').trim();
    const slug = slugify(clean);
    const row = await (c.env.DB as D1Database).prepare(
      'SELECT id FROM tags WHERE slug = ? OR LOWER(label) = LOWER(?) LIMIT 1'
    ).bind(slug, clean).first<{ id: number }>();
    if (row) tagId = row.id;
  }
  if (!tagId) return c.json({ error: 'Tag not found or invalid update' }, 404);
  const body = await c.req.json().catch(() => ({}));
  const res = await renameOrMergeTag(c.env.DB, tagId, {
    label: body.label !== undefined ? String(body.label) : undefined,
    merge_into_id: body.merge_into_id !== undefined ? Number(body.merge_into_id) : undefined,
  });
  if (!res.success) return c.json({ error: 'Tag not found or invalid update' }, 404);
  return c.json(res);
};

apiRouter.patch('/api/tags/:id', authMiddleware, patchGlobalTagHandler);
apiRouter.patch('/api/tags/:id.json', authMiddleware, patchGlobalTagHandler);

const deleteTagByLabelHandler = async (c: any) => {
  let tagLabel = c.req.query('tag') || '';
  if (!tagLabel) {
    const body = await c.req.json().catch(() => ({}));
    tagLabel = body.tag || '';
  }
  const clean = String(tagLabel).trim();
  if (!clean) return c.json({ error: 'Missing tag parameter' }, 400);
  const ok = await deleteTag(c.env.DB, clean);
  if (!ok) return c.json({ error: 'Tag not found' }, 404);
  return c.json({ success: true, tag: clean });
};

apiRouter.delete('/api/tag/label', authMiddleware, deleteTagByLabelHandler);
apiRouter.delete('/api/tag/label.json', authMiddleware, deleteTagByLabelHandler);
apiRouter.delete('/api/tags/label', authMiddleware, deleteTagByLabelHandler);
apiRouter.delete('/api/tags/label.json', authMiddleware, deleteTagByLabelHandler);

const getEntryTagsHandler = async (c: any) => {
  const id = Number(c.req.param('id').replace(/\.json$/, ''));
  if (isNaN(id)) return c.json({ error: 'Invalid Entry ID' }, 400);
  const entry = await getEntryById(c.env.DB, id);
  if (!entry) return c.json({ error: 'Entry not found' }, 404);
  const tags = await getEntryTags(c.env.DB, id);
  return c.json(tags);
};

apiRouter.get('/api/entries/:id/tags', authMiddleware, getEntryTagsHandler);
apiRouter.get('/api/entries/:id/tags.json', authMiddleware, getEntryTagsHandler);

const addEntryTagsHandler = async (c: any) => {
  const id = Number(c.req.param('id').replace(/\.json$/, ''));
  if (isNaN(id)) return c.json({ error: 'Invalid Entry ID' }, 400);

  let rawTags: any = '';
  const contentType = c.req.header('Content-Type') || '';
  if (contentType.includes('application/json')) {
    const body = await c.req.json().catch(() => ({}));
    rawTags = body.tags || body.tag || '';
  } else {
    const form = await c.req.parseBody().catch(() => ({}));
    rawTags = form.tags || form.tag || '';
  }

  const tags = await addTagsToEntry(c.env.DB, id, rawTags);
  const entry = await getEntryById(c.env.DB, id);
  return c.json(entry ? entryRowToWallabag(entry, tags) : tags);
};

apiRouter.post('/api/entries/:id/tags', authMiddleware, addEntryTagsHandler);
apiRouter.post('/api/entries/:id/tags.json', authMiddleware, addEntryTagsHandler);

const deleteEntryTagHandler = async (c: any) => {
  const entryId = Number(c.req.param('id').replace(/\.json$/, ''));
  const tagParam = c.req.param('tag').replace(/\.json$/, '');
  if (isNaN(entryId)) return c.json({ error: 'Invalid Entry ID' }, 400);

  const tags = await removeTagFromEntry(c.env.DB, entryId, tagParam);
  const entry = await getEntryById(c.env.DB, entryId);
  return c.json(entry ? entryRowToWallabag(entry, tags) : tags);
};

apiRouter.delete('/api/entries/:id/tags/:tag', authMiddleware, deleteEntryTagHandler);
apiRouter.delete('/api/entries/:id/tags/:tag.json', authMiddleware, deleteEntryTagHandler);

// -------------------------------------------------------------
// Check If Article Exists (conforms to Wallabag EntryRestController)
// -------------------------------------------------------------
const checkExistsHandler = async (c: any) => {
  const urlObj = new URL(c.req.url);
  const returnId = urlObj.searchParams.get('return_id') === '1' || urlObj.searchParams.get('return_id') === 'true';

  let hashedUrls: string[] = urlObj.searchParams.getAll('hashed_urls[]').concat(urlObj.searchParams.getAll('hashed_urls'));
  const hashedUrl = urlObj.searchParams.get('hashed_url');
  if (hashedUrl) {
    hashedUrls.push(hashedUrl);
  }

  const urls: string[] = urlObj.searchParams.getAll('urls[]').concat(urlObj.searchParams.getAll('urls'));
  const url = urlObj.searchParams.get('url');
  if (url) {
    urls.push(url);
  }

  const urlHashMap: Record<string, string> = {};
  for (const u of urls) {
    const hash = sha1Hex(u);
    hashedUrls.push(hash);
    urlHashMap[hash] = u;
  }

  if (hashedUrls.length === 0) {
    return c.json({ error: 'URL is empty' }, 400);
  }

  // Query D1 by indexed hashed_url in chunks of 80 instead of scanning the entire entries table
  const normalizedHashes = Array.from(new Set(hashedUrls.map(h => h.toLowerCase())));
  const dbHashMap = new Map<string, number>();
  for (let i = 0; i < normalizedHashes.length; i += 80) {
    const chunk = normalizedHashes.slice(i, i + 80);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await (c.env.DB as D1Database)
      .prepare(`SELECT id, hashed_url FROM entries WHERE hashed_url IN (${placeholders})`)
      .bind(...chunk)
      .all<{ id: number; hashed_url: string | null }>();
    for (const row of rows.results || []) {
      if (row.hashed_url) {
        dbHashMap.set(row.hashed_url.toLowerCase(), row.id);
      }
    }
  }

  const results: Record<string, any> = {};
  for (const h of hashedUrls) {
    const entryId = dbHashMap.get(h.toLowerCase());
    if (returnId) {
      results[h] = entryId !== undefined ? entryId : null;
    } else {
      results[h] = entryId !== undefined;
    }
  }

  // Replace hashed URL keys with original raw URL strings where appropriate
  for (const [hash, rawUrl] of Object.entries(urlHashMap)) {
    if (results[hash] !== undefined) {
      results[rawUrl] = results[hash];
      delete results[hash];
    }
  }

  // If single url or single hashed_url was queried, return {"exists": ...}
  if (url || hashedUrl) {
    const firstKey = Object.keys(results)[0];
    return c.json({ exists: results[firstKey] });
  }

  return c.json(results);
};

apiRouter.get('/api/entries/exists', authMiddleware, checkExistsHandler);
apiRouter.get('/api/entries/exists.json', authMiddleware, checkExistsHandler);

// -------------------------------------------------------------
// List Articles: GET /api/entries(.json)
// -------------------------------------------------------------
const getEntriesHandler = async (c: any) => {
  const query = c.req.query();
  const detail: 'full' | 'metadata' = query.detail === 'metadata' ? 'metadata' : 'full';
  
  const filter: any = {
    page: query.page ? Number(query.page) : 1,
    perPage: query.perPage ? Number(query.perPage) : 30,
    order: (query.order as any) || 'desc',
    sort: (query.sort as any) || 'created',
    search: query.search || undefined,
    domain_name: query.domain_name || undefined,
    since: query.since !== undefined && query.since !== '' ? query.since : undefined,
    tags: query.tags || query.tag || undefined,
    includeAnnotations: detail !== 'metadata',
  };

  if (query.archive !== undefined && query.archive !== '') {
    filter.is_archived = Number(query.archive);
  }
  if (query.starred !== undefined && query.starred !== '') {
    filter.is_starred = Number(query.starred);
  }

  const result = await getEntries(c.env.DB, filter);
  const buildPageHref = (targetPage: number) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== '') sp.set(k, String(v));
    }
    sp.set('page', String(targetPage));
    sp.set('perPage', String(result.limit));
    return `/api/entries.json?${sp.toString()}`;
  };

  const links: Record<string, { href: string }> = {
    self: { href: buildPageHref(result.page) },
    first: { href: buildPageHref(1) },
    last: { href: buildPageHref(result.pages) },
  };
  if (result.page > 1) {
    links.previous = { href: buildPageHref(result.page - 1) };
  }
  if (result.page < result.pages) {
    links.next = { href: buildPageHref(result.page + 1) };
  }

  const username = c.env?.USERNAME || 'wallaflare';

  return c.json({
    page: result.page,
    limit: result.limit,
    pages: result.pages,
    total: result.total,
    _links: links,
    _embedded: {
      items: result.entries.map(e => entryRowToWallabag(e, undefined, detail, username)),
    },
  });
};

apiRouter.get('/api/entries', authMiddleware, getEntriesHandler);
apiRouter.get('/api/entries.json', authMiddleware, getEntriesHandler);

// -------------------------------------------------------------
// Unified Dashboard & App Sync: GET /api/sync(.json)
// Returns entries, all tags (including unused), and counts in 1 handshake
// -------------------------------------------------------------
const syncHandler = async (c: any) => {
  const query = c.req.query();
  const perPage = query.perPage ? Number(query.perPage) : 50;
  const page = query.page ? Number(query.page) : 1;
  const sinceRev = query.since_rev !== undefined && query.since_rev !== '' ? Number(query.since_rev) : undefined;
  const sort = query.sort || undefined;
  const order = query.order || undefined;
  const search = query.search || undefined;
  const tags = query.tags || query.tag || undefined;
  const is_archived = query.archive !== undefined ? Number(query.archive) : undefined;
  const is_starred = query.starred !== undefined ? Number(query.starred) : undefined;

  const [syncState, readingWpm, hasReadToken] = await Promise.all([
    getSyncState(c.env.DB),
    getReadingWpm(c.env.DB),
    hasConfiguredReadToken(c.env.DB, c.env),
  ]);
  const currentRev = syncState.revision;
  const instanceId = syncState.instance_id;

  // If client provides since_rev that matches server's current revision, return lightweight 304-style status
  if (sinceRev !== undefined && !isNaN(sinceRev) && sinceRev === currentRev && page === 1 && !search && !tags && is_archived === undefined && is_starred === undefined) {
    const counts = await getLibraryCounts(c.env.DB);
    c.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    return c.json({
      up_to_date: true,
      sync_rev: currentRev,
      instance_id: instanceId,
      counts: counts,
      reading_wpm: readingWpm,
      ota_version: OTA_VERSION,
      ota_checksum: OTA_CHECKSUM,
      koplugin_version: KOPLUGIN_VERSION,
      koplugin_url: '/download/wallaflare.koplugin.zip',
      has_read_token: hasReadToken,
    });
  }

  const isDeltaSync = (sinceRev !== undefined && !isNaN(sinceRev) && sinceRev > 0);
  const entriesFilter: any = {
    page,
    perPage,
    order,
    sort,
    search,
    tags,
    is_archived: isDeltaSync ? undefined : is_archived,
    is_starred: isDeltaSync ? undefined : is_starred,
    since_rev: isDeltaSync ? sinceRev : undefined
  };

  const includeCookies = query.include_cookies === '1' || query.include_cookies === 'true';
  const [entriesResult, allTags, counts, deletedIds, siteCookies] = await Promise.all([
    getEntries(c.env.DB, entriesFilter),
    getTags(c.env.DB),
    getLibraryCounts(c.env.DB),
    sinceRev !== undefined && !isNaN(sinceRev) ? getDeletedEntriesSince(c.env.DB, sinceRev) : Promise.resolve([]),
    getSiteCookies(c.env.DB, includeCookies),
  ]);

  c.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
  return c.json({
    up_to_date: false,
    sync_rev: currentRev,
    instance_id: instanceId,
    entries: entriesResult.entries.map(e => entryRowToWallabag(e)),
    tags: allTags,
    counts: counts,
    deleted_ids: deletedIds,
    site_cookies: siteCookies,
    total: entriesResult.total,
    page: entriesResult.page,
    limit: entriesResult.limit,
    pages: entriesResult.pages,
    reading_wpm: readingWpm,
    ota_version: OTA_VERSION,
    ota_checksum: OTA_CHECKSUM,
    koplugin_version: KOPLUGIN_VERSION,
    koplugin_url: '/download/wallaflare.koplugin.zip',
    has_read_token: hasReadToken,
  });
};

apiRouter.get('/api/sync', authMiddleware, syncHandler);
apiRouter.get('/api/sync.json', authMiddleware, syncHandler);

apiRouter.get('/api/settings', authMiddleware, async (c: any) => {
  const readingWpm = await getReadingWpm(c.env.DB);
  return c.json({ reading_wpm: readingWpm });
});

const updateSettingsHandler = async (c: any) => {
  const body = await c.req.json().catch(() => ({}));
  if (body.reading_wpm !== undefined) {
    const num = Number(body.reading_wpm);
    if (!Number.isFinite(num)) {
      return c.json({ error: 'reading_wpm must be a valid number' }, 400);
    }
    const saved = await setReadingWpm(c.env.DB, num);
    return c.json({ reading_wpm: saved });
  }
  const readingWpm = await getReadingWpm(c.env.DB);
  return c.json({ reading_wpm: readingWpm });
};

apiRouter.put('/api/settings', authMiddleware, updateSettingsHandler);
apiRouter.patch('/api/settings', authMiddleware, updateSettingsHandler);

// -------------------------------------------------------------

// -------------------------------------------------------------
// Site Cookies Vault Endpoints (Paywalled & Logged-In Sites)
// -------------------------------------------------------------
apiRouter.get('/api/site-cookies', authMiddleware, async (c: any) => {
  const list = await getSiteCookies(c.env.DB);
  return c.json({
    success: true,
    sites: list
  });
});

apiRouter.post('/api/site-cookies', authMiddleware, async (c: any) => {
  const body = await c.req.json().catch(() => ({}));
  const domain = String(body.domain || '').trim();
  const siteName = String(body.site_name || body.name || '').trim();
  const cookieValue = String(body.cookie_value || body.cookie || '').trim();

  if (!domain || !cookieValue) {
    return c.json({ error: 'Domain and cookie_value are required' }, 400);
  }

  await saveSiteCookie(c.env.DB, domain, siteName, cookieValue);
  return c.json({ success: true, domain, site_name: siteName || domain });
});

apiRouter.patch('/api/site-cookies/:domain', authMiddleware, async (c: any) => {
  const domain = c.req.param('domain') || '';
  const body = await c.req.json().catch(() => ({}));
  const isEnabled = body.is_enabled !== undefined ? Boolean(body.is_enabled) : true;
  if (!domain) return c.json({ error: 'Domain is required' }, 400);

  const success = await toggleSiteCookie(c.env.DB, domain, isEnabled);
  return c.json({ success, domain, is_enabled: isEnabled ? 1 : 0 });
});

apiRouter.delete('/api/site-cookies', authMiddleware, async (c: any) => {
  const cleared = await clearAllSiteCookies(c.env.DB);
  return c.json({ success: cleared, message: 'All site cookies deleted' });
});

apiRouter.delete('/api/site-cookies/:domain', authMiddleware, async (c: any) => {
  const domain = c.req.param('domain') || '';
  if (!domain) return c.json({ error: 'Domain is required' }, 400);

  const deleted = await deleteSiteCookie(c.env.DB, domain);
  return c.json({ success: deleted });
});

// Ingest Article: POST /api/entries(.json)
// -------------------------------------------------------------
const postEntryHandler = async (c: any) => {
  let body: any = {};
  const contentType = c.req.header('Content-Type') || '';

  if (contentType.includes('application/json')) {
    body = await c.req.json().catch(() => ({}));
  } else {
    body = await c.req.parseBody().catch(() => ({}));
  }

  const url = body.url ? String(body.url).trim() : '';
  const title = body.title ? String(body.title).trim() : '';
  const content = body.content ? String(body.content).trim() : '';
  const rawTags = body.tags || body.tag || undefined;

  // Duplicate URL check: Return existing entry if already in library
  if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
    const existing = await getEntryByUrl(c.env.DB, url);
    if (existing) {
      let updatedTags = (existing as any).tags || [];
      if (rawTags) {
        updatedTags = await addTagsToEntry(c.env.DB, existing.id, rawTags);
      }
      const addedDate = existing.created_at 
        ? new Date(existing.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })
        : 'an earlier date';
      const wallabagObj = entryRowToWallabag(existing, updatedTags);
      (wallabagObj as any).already_exists = true;
      (wallabagObj as any).added_date_str = addedDate;
      return c.json(wallabagObj, 200);
    }
  }

  let entryData: Partial<EntryRow> & { tags?: string | string[] } = {};
  const rawHtml = body.html ? String(body.html).trim() : '';

  if (title && content) {
    if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
      console.log(`[API:Ingest] 📱 Client-extracted article: "${title}" (${url}) [${content.length} chars]`);
    } else {
      console.log(`[API:Ingest] 📝 Custom text note: "${title}" [${content.length} chars]`);
    }
    // Custom pasted / manual text entry
    const { extractArticleFromHtml, extractCoverImageFromUrl } = await import('../services/extractor');
    const extracted = extractArticleFromHtml(content, url || undefined);
    let previewPicture = body.preview_picture || extracted.previewPicture || null;
    
    // Auto-extract preview cover image from Source URL if not already provided
    if (!previewPicture && url && (url.startsWith('http://') || url.startsWith('https://'))) {
      previewPicture = await extractCoverImageFromUrl(url);
    }

    const domainName = url && (url.startsWith('http://') || url.startsWith('https://'))
      ? (extracted.domainName || extractDomain(url))
      : 'direct-input';

    entryData = {
      url: url || undefined,
      title,
      content: extracted.content,
      preview_picture: previewPicture,
      domain_name: domainName,
      reading_time: extracted.readingTime,
      language: body.language || extracted.language || 'en',
      author: body.author ? String(body.author).trim() : (extracted.byline || null),
      published_at: body.published_at || extracted.publishedAt || null,
      is_archived: body.archive ? Number(body.archive) : 0,
      is_starred: body.starred ? Number(body.starred) : 0,
      tags: rawTags,
    };
  } else if (url && rawHtml) {
    console.log(`[API:Ingest] 📱 Native Android pre-fetched HTML received for: ${url} [${rawHtml.length} chars]`);
    const { extractArticleFromHtml, extractCoverImageFromUrl } = await import('../services/extractor');
    const extracted = extractArticleFromHtml(rawHtml, url);
    let previewPicture = body.preview_picture || extracted.previewPicture || null;
    if (!previewPicture) {
      previewPicture = await extractCoverImageFromUrl(url);
    }
    const domainName = extracted.domainName || extractDomain(url);
    entryData = {
      url,
      title: body.title || extracted.title || 'Untitled Article',
      content: extracted.content,
      preview_picture: previewPicture,
      domain_name: domainName,
      reading_time: extracted.readingTime || 1,
      language: body.language || extracted.language || 'en',
      author: body.author ? String(body.author).trim() : (extracted.byline || null),
      published_at: body.published_at || extracted.publishedAt || null,
      is_archived: body.archive ? Number(body.archive) : 0,
      is_starred: body.starred ? Number(body.starred) : 0,
      tags: rawTags,
    };
  } else if (url) {
    console.log(`[API:Ingest] ☁️ Server-side scraping triggered on Cloudflare Worker for: ${url}`);
    // Automated web scraper
    const existing = await getEntryByUrl(c.env.DB, url);
    if (existing) {
      const addedDate = existing.created_at 
        ? new Date(existing.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })
        : 'an earlier date';
      const wallabagObj = entryRowToWallabag(existing);
      (wallabagObj as any).already_exists = true;
      (wallabagObj as any).added_date_str = addedDate;
      return c.json(wallabagObj, 200);
    }

    try {
      const domain = extractDomain(url);
      const storedCookie = await getSiteCookieForDomain(c.env.DB, domain);
      if (storedCookie) {
        console.log(`[API:Ingest] 🔑 Attached stored subscription cookie for domain: ${domain}`);
      }
      const { extractArticleFromUrl } = await import('../services/extractor');
      const extracted = await extractArticleFromUrl(url, storedCookie || undefined);
      console.log(`[API:Ingest] ☁️ Server scraping succeeded for: "${extracted.title || title || url}"`);
      entryData = {
        url,
        title: title || extracted.title,
        content: extracted.content,
        preview_picture: extracted.previewPicture,
        domain_name: extracted.domainName,
        reading_time: extracted.readingTime,
        language: extracted.language,
        author: body.author || extracted.byline || null,
        published_at: body.published_at || extracted.publishedAt || null,
        is_archived: body.archive ? Number(body.archive) : 0,
        is_starred: body.starred ? Number(body.starred) : 0,
        tags: rawTags,
      };
    } catch (err: any) {
      let fallbackDomain = 'unknown';
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return c.json({ error: 'Invalid URL protocol' }, 400);
        }
        fallbackDomain = parsed.hostname;
      } catch {
        return c.json({ error: 'Invalid URL format' }, 400);
      }
      console.warn(`[API:Ingest] ⚠️ Server scraping error for ${url}: ${err?.message}`);
      entryData = {
        url,
        title: title || url,
        content: `<p><a href="${escapeHtmlText(url)}">${escapeHtmlText(url)}</a></p>`,
        domain_name: fallbackDomain,
        reading_time: 1,
        language: 'en',
        author: body.author ? String(body.author).trim() : null,
        published_at: body.published_at || null,
        is_archived: body.archive ? Number(body.archive) : 0,
        is_starred: body.starred ? Number(body.starred) : 0,
        tags: rawTags,
      };
    }
  } else {
    return c.json({ error: 'Missing required field: url or (title and content)' }, 400);
  }

  const saved = await createEntry(c.env.DB, entryData);
  return c.json(entryRowToWallabag(saved), 200);
};

apiRouter.post('/api/entries', authMiddleware, postEntryHandler);
apiRouter.post('/api/entries.json', authMiddleware, postEntryHandler);

// -------------------------------------------------------------
// Chunked Library Import: POST /api/import/batch
// -------------------------------------------------------------
apiRouter.post('/api/import/batch', authMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const items = Array.isArray(body.items) ? body.items : null;
  if (!items || items.length === 0) {
    return c.json({ error: 'items array is required' }, 400);
  }
  if (items.length > 50) {
    return c.json({ error: 'Maximum 50 items per import batch' }, 400);
  }

  const { sanitizeHtmlFragment } = await import('../services/extractor');
  let batchRev: number | null = null;
  let imported = 0;
  let skipped = 0;

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') {
      skipped++;
      continue;
    }

    const rawUrl = raw.url ? String(raw.url).trim() : '';
    let validUrl: string | null = null;
    let domainName = 'direct-input';

    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          validUrl = parsed.toString();
          domainName = parsed.hostname;
        }
      } catch {}
    }

    if (validUrl) {
      const existing = await getEntryByUrl(c.env.DB, validUrl);
      if (existing) {
        skipped++;
        continue;
      }
    }

    if (batchRev === null) {
      batchRev = await bumpSyncRevision(c.env.DB);
    }

    const title = raw.title ? String(raw.title).trim() : (validUrl || 'Untitled Imported Article');
    const rawContent = raw.content ? String(raw.content) : '';
    const content = rawContent.trim()
      ? sanitizeHtmlFragment(rawContent)
      : (validUrl ? `<p><a href="${escapeHtmlText(validUrl)}">${escapeHtmlText(validUrl)}</a></p>` : '<p>Imported note</p>');

    const created = await createEntry(c.env.DB, {
      url: validUrl || undefined,
      title,
      content,
      domain_name: raw.domain_name ? String(raw.domain_name) : domainName,
      preview_picture: raw.preview_picture ? String(raw.preview_picture) : null,
      author: raw.author ? String(raw.author) : null,
      published_at: raw.published_at ? String(raw.published_at) : null,
      reading_time: raw.reading_time ? Number(raw.reading_time) : calculateReadingTime(content.replace(/<[^>]+>/g, ' ')),
      language: raw.language ? String(raw.language) : 'en',
      is_archived: raw.is_archived ? 1 : 0,
      is_starred: raw.is_starred ? 1 : 0,
      revision: batchRev,
      tags: Array.isArray(raw.tags)
        ? raw.tags.map((t: any) => (typeof t === 'string' ? t : (t?.label || t?.slug || ''))).filter(Boolean)
        : raw.tags,
    });

    if (Array.isArray(raw.annotations) && raw.annotations.length > 0) {
      for (const ann of raw.annotations) {
        if (!ann || !ann.quote) continue;
        await createAnnotation(c.env.DB, created.id, {
          quote: String(ann.quote),
          text: ann.text ? String(ann.text) : '',
          color: ann.color ? String(ann.color) : 'yellow',
          ranges: Array.isArray(ann.ranges) ? ann.ranges : [],
          target: ann.target,
          revision: batchRev,
        });
      }
    }

    imported++;
  }

  return c.json({ success: true, imported, skipped, total: items.length });
});

// -------------------------------------------------------------

// -------------------------------------------------------------
// Helper to extract Entry IDs from request (Body or Query)
// -------------------------------------------------------------
async function extractIdsFromRequest(c: any): Promise<number[]> {
  let ids: any[] = [];
  const queryIds = c.req.query('ids') || c.req.query('entries');
  if (queryIds) {
    if (Array.isArray(queryIds)) ids = queryIds;
    else ids = String(queryIds).split(',').map((s: string) => s.trim());
  } else {
    const contentType = c.req.header('Content-Type') || '';
    if (contentType.includes('application/json')) {
      const body = await c.req.json().catch(() => ({}));
      if (Array.isArray(body)) ids = body;
      else if (Array.isArray(body.ids)) ids = body.ids;
      else if (Array.isArray(body.entries)) ids = body.entries;
      else if (typeof body.ids === 'string') ids = body.ids.split(',');
      else if (typeof body.entries === 'string') ids = body.entries.split(',');
    } else {
      const form = await c.req.parseBody().catch(() => ({}));
      if (Array.isArray(form['ids[]'])) ids = form['ids[]'];
      else if (Array.isArray(form.ids)) ids = form.ids;
      else if (typeof form.ids === 'string') ids = form.ids.split(',');
      else if (typeof form.entries === 'string') ids = form.entries.split(',');
    }
  }
  return ids.map(Number).filter(n => !isNaN(n) && n > 0);
}

// -------------------------------------------------------------
// Mass Delete Entries: DELETE /api/entries/list(.json)
// -------------------------------------------------------------
const batchDeleteEntriesHandler = async (c: any) => {
  const ids = await extractIdsFromRequest(c);
  if (ids.length === 0) {
    return c.json({ error: 'No valid entry IDs provided' }, 400);
  }

  const deletedCount = await deleteEntriesBatch(c.env.DB, ids);
  return c.json({ ids, count: deletedCount, success: true, message: 'Entries deleted' });
};

apiRouter.delete('/api/entries/list', authMiddleware, batchDeleteEntriesHandler);
apiRouter.delete('/api/entries/list.json', authMiddleware, batchDeleteEntriesHandler);
apiRouter.delete('/api/entries/lists', authMiddleware, batchDeleteEntriesHandler);
apiRouter.delete('/api/entries/lists.json', authMiddleware, batchDeleteEntriesHandler);

// -------------------------------------------------------------
// Mass Update Entries (Star/Archive): PATCH /api/entries/list(.json)
// -------------------------------------------------------------
const batchPatchEntriesHandler = async (c: any) => {
  let body: any = {};
  const contentType = c.req.header('Content-Type') || '';
  if (contentType.includes('application/json')) {
    body = await c.req.json().catch(() => ({}));
  } else {
    body = await c.req.parseBody().catch(() => ({}));
  }

  let ids: any[] = [];
  if (Array.isArray(body.ids)) ids = body.ids;
  else if (Array.isArray(body.entries)) ids = body.entries;
  else if (typeof body.ids === 'string') ids = body.ids.split(',');
  else if (c.req.query('ids')) ids = String(c.req.query('ids')).split(',');

  const validIds = ids.map(Number).filter(n => !isNaN(n) && n > 0);
  if (validIds.length === 0) {
    return c.json({ error: 'No valid entry IDs provided' }, 400);
  }

  const updates: { is_starred?: number; is_archived?: number } = {};
  if (body.starred !== undefined) updates.is_starred = Number(body.starred);
  if (body.archive !== undefined) updates.is_archived = Number(body.archive);
  if (body.is_starred !== undefined) updates.is_starred = Number(body.is_starred);
  if (body.is_archived !== undefined) updates.is_archived = Number(body.is_archived);

  const updatedCount = await updateEntriesBatch(c.env.DB, validIds, updates);
  return c.json({ ids: validIds, count: updatedCount, success: true });
};

apiRouter.patch('/api/entries/list', authMiddleware, batchPatchEntriesHandler);
apiRouter.patch('/api/entries/list.json', authMiddleware, batchPatchEntriesHandler);
apiRouter.patch('/api/entries/lists', authMiddleware, batchPatchEntriesHandler);
apiRouter.patch('/api/entries/lists.json', authMiddleware, batchPatchEntriesHandler);

// -------------------------------------------------------------
// Mass Add Tags to Entries: POST /api/entries/tags/lists(.json)
// -------------------------------------------------------------
const batchAddTagsHandler = async (c: any) => {
  let body: any = {};
  const contentType = c.req.header('Content-Type') || '';
  if (contentType.includes('application/json')) {
    body = await c.req.json().catch(() => ({}));
  } else {
    body = await c.req.parseBody().catch(() => ({}));
  }

  let ids: any[] = [];
  if (Array.isArray(body.entries)) ids = body.entries;
  else if (Array.isArray(body.ids)) ids = body.ids;
  else if (typeof body.entries === 'string') ids = body.entries.split(',');
  else if (typeof body.ids === 'string') ids = body.ids.split(',');

  const validIds = ids.map(Number).filter(n => !isNaN(n) && n > 0);
  const tags = body.tags || body.tag || '';

  if (validIds.length === 0) {
    return c.json({ error: 'No valid entry IDs provided' }, 400);
  }

  await addTagsToEntriesBatch(c.env.DB, validIds, tags);
  return c.json({ ids: validIds, success: true, message: 'Tags added to entries' });
};

apiRouter.post('/api/entries/tags/lists', authMiddleware, batchAddTagsHandler);
apiRouter.post('/api/entries/tags/lists.json', authMiddleware, batchAddTagsHandler);
apiRouter.post('/api/entries/tags/list', authMiddleware, batchAddTagsHandler);
apiRouter.post('/api/entries/tags/list.json', authMiddleware, batchAddTagsHandler);

// -------------------------------------------------------------
// Mass Remove Tag from Entries: DELETE /api/entries/tags/list(.json)
// -------------------------------------------------------------
const batchRemoveTagsHandler = async (c: any) => {
  let body: any = {};
  const contentType = c.req.header('Content-Type') || '';
  if (contentType.includes('application/json')) {
    body = await c.req.json().catch(() => ({}));
  } else {
    body = await c.req.parseBody().catch(() => ({}));
  }

  let ids: any[] = [];
  if (Array.isArray(body.entries)) ids = body.entries;
  else if (Array.isArray(body.ids)) ids = body.ids;
  else if (typeof body.entries === 'string') ids = body.entries.split(',');
  else if (c.req.query('entries')) ids = String(c.req.query('entries')).split(',');
  else if (c.req.query('ids')) ids = String(c.req.query('ids')).split(',');

  const validIds = ids.map(Number).filter(n => !isNaN(n) && n > 0);
  const tagParam = body.tag || body.tag_id || c.req.query('tag') || c.req.query('tag_id') || '';

  if (validIds.length === 0) {
    return c.json({ error: 'No valid entry IDs provided' }, 400);
  }

  await removeTagFromEntriesBatch(c.env.DB, validIds, tagParam);
  return c.json({ ids: validIds, success: true, message: 'Tags removed from entries' });
};

apiRouter.delete('/api/entries/tags/list', authMiddleware, batchRemoveTagsHandler);
apiRouter.delete('/api/entries/tags/list.json', authMiddleware, batchRemoveTagsHandler);
apiRouter.delete('/api/entries/tags/lists', authMiddleware, batchRemoveTagsHandler);
apiRouter.delete('/api/entries/tags/lists.json', authMiddleware, batchRemoveTagsHandler);

// -------------------------------------------------------------
// Digest EPUB Export: GET /api/entries/digest.epub
// -------------------------------------------------------------
const exportDigestEpubHandler = async (c: any) => {
  const idsParam = c.req.query('ids');
  const filter = (c.req.query('filter') || 'unread').toLowerCase();
  const rawLimit = Number(c.req.query('limit')) || 25;
  const limit = Math.min(Math.max(rawLimit, 1), 50);

  let entries: EntryRow[] = [];

  if (idsParam) {
    const ids = idsParam.split(',').map((s: string) => Number(s.trim())).filter((n: number) => !isNaN(n));
    if (ids.length > 0) {
      entries = await getEntriesByIds(c.env.DB, ids.slice(0, 50));
    }
  } else {
    const options: any = {
      perPage: limit,
      page: 1,
      sort: 'created',
      order: 'desc',
    };
    if (filter === 'unread') {
      options.is_archived = 0;
    } else if (filter === 'starred') {
      options.is_starred = 1;
    } else if (filter === 'archive') {
      options.is_archived = 1;
    }
    const res = await getEntries(c.env.DB, options);
    entries = res.entries || [];
  }

  if (entries.length === 0) {
    return c.json({ error: 'No entries found for digest' }, 404);
  }

  const dateStr = new Date().toISOString().split('T')[0];
  const title = c.req.query('title') || `Wallaflare Digest — ${dateStr}`;
  const maxImages = c.env?.EPUB_MAX_IMAGES !== undefined ? Number(c.env.EPUB_MAX_IMAGES) : undefined;

  const { generateDigestEpub } = await import('../services/epub');
  const epubBytes = await generateDigestEpub(
    entries.map(e => ({
      id: e.id,
      title: e.title || 'Untitled',
      content: e.content || '',
      url: e.url,
      domain_name: e.domain_name,
      preview_picture: e.preview_picture,
      reading_time: e.reading_time,
      created_at: e.created_at,
      published_at: e.published_at || null,
      author: e.author || null,
      language: e.language || 'en',
      tags: (e as any).tags || [],
    })),
    { title, maxImages }
  );

  const safeFilename = `wallaflare_digest_${dateStr}.epub`;

  return new Response(epubBytes as BodyInit, {
    status: 200,
    headers: {
      'Content-Type': 'application/epub+zip',
      'Content-Disposition': `attachment; filename="${safeFilename}"`,
      'Content-Length': String(epubBytes.byteLength),
      'Cache-Control': 'no-cache',
    },
  });
};

apiRouter.get('/api/entries/digest.epub', authMiddleware, exportDigestEpubHandler);
apiRouter.get('/api/entries/digest', authMiddleware, exportDigestEpubHandler);

// Single Entry: GET /api/entries/:id(.json)
// -------------------------------------------------------------
const getSingleEntryHandler = async (c: any) => {
  const id = Number(c.req.param('id').replace(/\.json$/, ''));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid ID' }, 400);
  }

  const entry = await getEntryById(c.env.DB, id);
  if (!entry) {
    return c.json({ error: 'Entry not found' }, 404);
  }

  return c.json(entryRowToWallabag(entry));
};

apiRouter.get('/api/entries/:id', authMiddleware, getSingleEntryHandler);
apiRouter.get('/api/entries/:id.json', authMiddleware, getSingleEntryHandler);

// -------------------------------------------------------------
// Update Article: PATCH /api/entries/:id(.json)
// -------------------------------------------------------------
const patchEntryHandler = async (c: any) => {
  const id = Number(c.req.param('id').replace(/\.json$/, ''));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid ID' }, 400);
  }

  let body: any = {};
  const contentType = c.req.header('Content-Type') || '';
  if (contentType.includes('application/json')) {
    body = await c.req.json().catch(() => ({}));
  } else {
    body = await c.req.parseBody().catch(() => ({}));
  }

  const updates: Partial<EntryRow> & { tags?: string | string[] } = {};

  if (body.archive !== undefined) updates.is_archived = Number(body.archive);
  if (body.is_archived !== undefined) updates.is_archived = Number(body.is_archived);
  if (body.starred !== undefined) updates.is_starred = Number(body.starred);
  if (body.is_starred !== undefined) updates.is_starred = Number(body.is_starred);
  if (body.title !== undefined) updates.title = String(body.title);
  if (body.content !== undefined) {
    const { sanitizeHtmlFragment } = await import('../services/extractor');
    updates.content = sanitizeHtmlFragment(String(body.content));
  }
  if (body.tags !== undefined) updates.tags = body.tags;
  if (body.reading_progress !== undefined) {
    const p = Number(body.reading_progress);
    if (!isNaN(p)) {
      updates.reading_progress = Math.min(1, Math.max(0, p));
    }
  }
  if (body.bookmark !== undefined) {
    if (body.bookmark === null) {
      updates.bookmark = null;
    } else if (typeof body.bookmark === 'string') {
      updates.bookmark = body.bookmark.trim() ? body.bookmark : null;
    } else if (typeof body.bookmark === 'object') {
      updates.bookmark = JSON.stringify({
        quote: String(body.bookmark.quote || '').slice(0, 300),
        prefix: body.bookmark.prefix ? String(body.bookmark.prefix).slice(0, 100) : undefined,
        position: typeof body.bookmark.position === 'number' ? body.bookmark.position : undefined,
        progress: typeof body.bookmark.progress === 'number' ? body.bookmark.progress : undefined,
        updated_at: body.bookmark.updated_at ? String(body.bookmark.updated_at) : new Date().toISOString()
      });
    }
  }

  const updated = await updateEntry(c.env.DB, id, updates);
  if (!updated) {
    return c.json({ error: 'Entry not found' }, 404);
  }

  return c.json(entryRowToWallabag(updated));
};

apiRouter.patch('/api/entries/:id', authMiddleware, patchEntryHandler);
apiRouter.patch('/api/entries/:id.json', authMiddleware, patchEntryHandler);

// -------------------------------------------------------------
// Re-fetch / Reload Article: PATCH /api/entries/:id/reload(.json)
// -------------------------------------------------------------
const reloadEntryHandler = async (c: any) => {
  const id = Number(c.req.param('id').replace(/\.json$/, ''));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid ID' }, 400);
  }

  const entry = await getEntryById(c.env.DB, id);
  if (!entry) {
    return c.json({ error: 'Entry not found' }, 404);
  }

  if (!entry.url || entry.domain_name === 'direct-input') {
    return c.json({ error: 'Cannot re-fetch custom pasted text or URL-less entry' }, 400);
  }

  try {
    const domain = extractDomain(entry.url);
    const storedCookie = await getSiteCookieForDomain(c.env.DB, domain);
    const { extractArticleFromUrl } = await import('../services/extractor');
    const extracted = await extractArticleFromUrl(entry.url, storedCookie || undefined);
    if (!extracted.content || extracted.content.length < 50) {
      return c.json({ error: 'Could not extract readable article text from source (page may be blocked or JS-rendered)' }, 422);
    }

    const updates: Partial<EntryRow> = {
      title: extracted.title || entry.title,
      content: extracted.content,
      preview_picture: extracted.previewPicture || entry.preview_picture,
      domain_name: extracted.domainName || entry.domain_name,
      reading_time: extracted.readingTime || entry.reading_time,
      language: extracted.language || entry.language,
    };
    if (extracted.byline) updates.author = extracted.byline;
    if (extracted.publishedAt) updates.published_at = extracted.publishedAt;

    const updated = await updateEntry(c.env.DB, id, updates);
    return c.json(entryRowToWallabag(updated || entry), 200);
  } catch (err: any) {
    const msg = err.message || 'Could not fetch from source';
    return c.json({ error: `Failed to re-fetch: ${msg}` }, 422);
  }
};

apiRouter.patch('/api/entries/:id/reload', authMiddleware, reloadEntryHandler);
apiRouter.patch('/api/entries/:id/reload.json', authMiddleware, reloadEntryHandler);


// -------------------------------------------------------------
// Delete Article: DELETE /api/entries/:id(.json)
// -------------------------------------------------------------
const deleteEntryHandler = async (c: any) => {
  const id = Number(c.req.param('id').replace(/\.json$/, ''));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid ID' }, 400);
  }

  const expectId = c.req.query('expect') === 'id';
  const existing = await getEntryById(c.env.DB, id);
  if (!existing) {
    if (expectId) {
      return c.json({ id });
    }
    return c.json({ error: 'Entry not found' }, 404);
  }

  const success = await deleteEntry(c.env.DB, id);
  if (!success) {
    return c.json({ error: 'Failed to delete entry' }, 500);
  }

  if (expectId) {
    return c.json({ id });
  }

  return c.json(entryRowToWallabag(existing));
};

apiRouter.delete('/api/entries/:id', authMiddleware, deleteEntryHandler);
apiRouter.delete('/api/entries/:id.json', authMiddleware, deleteEntryHandler);

// -------------------------------------------------------------
// EPUB Export: GET /api/entries/:id/export.epub
// -------------------------------------------------------------
const exportEpubHandler = async (c: any) => {
  const id = Number(c.req.param('id').replace(/\.epub$/, ''));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid ID' }, 400);
  }

  const entry = await getEntryById(c.env.DB, id);
  if (!entry) {
    return c.json({ error: 'Entry not found' }, 404);
  }

  const maxImages = c.env?.EPUB_MAX_IMAGES !== undefined ? Number(c.env.EPUB_MAX_IMAGES) : undefined;
  const { generateEpub } = await import('../services/epub');
  const epubBytes = await generateEpub({
    id: entry.id,
    title: entry.title || 'Untitled',
    content: entry.content || '',
    url: entry.url,
    domain_name: entry.domain_name,
    preview_picture: entry.preview_picture,
    reading_time: entry.reading_time,
    created_at: entry.created_at,
    published_at: entry.published_at || null,
    author: entry.author || null,
    language: entry.language || 'en',
    tags: entry.tags,
  }, { maxImages });

  const rawTitle = (entry.title || 'article').replace(/[\r\n\t]/g, ' ').trim();
  const safeAsciiFilename = rawTitle.replace(/[^\w\s.-]/g, '').trim().replace(/\s+/g, '_') || `article_${entry.id}`;
  const encodedUtf8Filename = encodeURIComponent(`${rawTitle}.epub`);

  return new Response(epubBytes as BodyInit, {
    status: 200,
    headers: {
      'Content-Type': 'application/epub+zip',
      'Content-Disposition': `attachment; filename="${safeAsciiFilename}.epub"; filename*=UTF-8''${encodedUtf8Filename}`,
      'Content-Length': String(epubBytes.byteLength),
      'Cache-Control': 'no-cache',
    },
  });
};

apiRouter.get('/api/entries/:id/export.epub', authMiddleware, exportEpubHandler);

const exportFormattedEntryHandler = (format: 'pdf' | 'txt' | 'json') => async (c: any) => {
  const id = Number(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

  const entry = await getEntryById(c.env.DB, id);
  if (!entry) return c.json({ error: 'Entry not found' }, 404);

  const rawTitle = (entry.title || `article_${entry.id}`).replace(/[^\w\s.-]/g, '').trim().replace(/\s+/g, '_') || `article_${entry.id}`;

  if (format === 'pdf') {
    const { generatePdf } = await import('../services/pdf');
    const pdfBytes = await generatePdf({
      title: entry.title || 'Untitled',
      content: entry.content || '',
      url: entry.url,
      domain_name: entry.domain_name,
      preview_picture: entry.preview_picture,
      reading_time: entry.reading_time,
      created_at: entry.created_at,
      published_at: entry.published_at || null,
      author: entry.author || null,
      tags: (entry as any).tags,
    });
    return new Response(pdfBytes as BodyInit, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${rawTitle}.pdf"`,
      },
    });
  }

  if (format === 'txt') {
    const plain = (entry.content || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const txt = `${entry.title || 'Untitled'}\n${entry.url || ''}\n\n${plain}\n`;
    return new Response(txt, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${rawTitle}.txt"`,
      },
    });
  }

  const payload = entryRowToWallabag(entry, undefined, 'full', c.env?.USERNAME || 'wallaflare');
  return new Response(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${rawTitle}.json"`,
    },
  });
};

apiRouter.get('/api/entries/:id/export.pdf', authMiddleware, exportFormattedEntryHandler('pdf'));
apiRouter.get('/api/entries/:id/export.txt', authMiddleware, exportFormattedEntryHandler('txt'));
apiRouter.get('/api/entries/:id/export.json', authMiddleware, exportFormattedEntryHandler('json'));

const getUserHandler = (c: any) => {
  const username = c.env?.USERNAME || 'wallaflare';
  const now = new Date().toISOString();
  return c.json({
    id: 1,
    username,
    email: 'user@wallaflare.local',
    name: username,
    created_at: now,
    updated_at: now,
    default_client: 'wallaflare',
  });
};
apiRouter.get('/api/user', authMiddleware, getUserHandler);
apiRouter.get('/api/user.json', authMiddleware, getUserHandler);

const getConfigHandler = async (c: any) => {
  const [feedToken, readingWpm] = await Promise.all([
    getOrCreateFeedToken(c.env.DB, c.env),
    getReadingWpm(c.env.DB),
  ]);
  return c.json({
    feed_token: feedToken,
    feed_limit: 50,
    reading_speed: readingWpm,
  });
};
apiRouter.get('/api/config', authMiddleware, getConfigHandler);
apiRouter.get('/api/config.json', authMiddleware, getConfigHandler);





// -------------------------------------------------------------
// Client Info Endpoint (For KOReader & Sync Settings Modal)
// -------------------------------------------------------------
apiRouter.get('/api/client-info', authMiddleware, async (c: any) => {
  const origin = new URL(c.req.url).origin;
  const clientSecret = getClientSecret(c.env);
  const hasReadToken = await hasConfiguredReadToken(c.env?.DB, c.env);
  return c.json({
    server_url: origin,
    client_id: 'wallaflare',
    client_secret: clientSecret,
    username: c.env?.USERNAME || 'wallaflare',
    has_read_token: hasReadToken,
  });
});


// -------------------------------------------------------------
// Database Reset / Wipe Endpoint: POST /api/admin/reset-database(.json)
// -------------------------------------------------------------
const resetDatabaseHandler = async (c: any) => {
  const rateLimitKey = `reset:${getClientIp(c)}`;
  if (c.env.DB) {
    const rateLimit = await checkAuthRateLimit(c.env.DB, rateLimitKey);
    if (!rateLimit.allowed) {
      return c.json({
        error: 'rate_limited',
        message: `Too many failed attempts. Locked out for ${rateLimit.remaining_minutes || 15} minutes.`,
        locked: true,
        remaining_minutes: rateLimit.remaining_minutes || 15
      }, 429);
    }
  }

  let body: any = {};
  const contentType = c.req.header('Content-Type') || '';
  if (contentType.includes('application/json')) {
    body = await c.req.json().catch(() => ({}));
  } else {
    body = await c.req.parseBody().catch(() => ({}));
  }

  const providedToken = String(body.token || body.password || body.auth_token || '').trim();
  const isConfigured = await isMasterPasswordConfigured(c.env.DB, c.env);

  // If password is configured on server, require exact password match in body
  if (isConfigured) {
    const passCheck = await verifyMasterPassword(c.env.DB, c.env, providedToken);
    if (!passCheck.valid) {
      if (c.env.DB) {
        const failure = await recordFailedAuthAttempt(c.env.DB, rateLimitKey);
        if (failure.locked) {
          return c.json({ error: 'Too many failed attempts. Locked out for 15 minutes.' }, 429);
        }
      }
      return c.json({ error: 'Invalid authentication token / password' }, 401);
    }
    if (c.env.DB) {
      await resetAuthRateLimit(c.env.DB, rateLimitKey);
    }
  }

  const resetResult = await wipeDatabase(c.env.DB);
  return c.json({
    success: true,
    message: 'Cloudflare D1 database has been wiped clean',
    instance_id: resetResult.instance_id,
    sync_rev: 1
  });
};

apiRouter.post('/api/admin/reset-database', authMiddleware, resetDatabaseHandler);
apiRouter.post('/api/admin/reset-database.json', authMiddleware, resetDatabaseHandler);

// -------------------------------------------------------------
// Change Master Password: POST /api/admin/change-password
// -------------------------------------------------------------
apiRouter.post('/api/admin/change-password', async (c) => {
  const ip = getClientIp(c);
  if (c.env.DB) {
    const rateLimit = await checkAuthRateLimit(c.env.DB, ip, 'admin');
    if (!rateLimit.allowed) {
      return c.json({
        success: false,
        error: 'rate_limited',
        message: `Too many failed attempts. Locked out for ${rateLimit.remaining_minutes || 15} minutes.`
      }, 429);
    }
  }

  const body = await c.req.json().catch(() => ({}));
  const currentPassword = String(body.current_password || body.password || '').trim();
  const newPassword = String(body.new_password || '').trim();

  if (!newPassword || newPassword.length < 8) {
    return c.json({
      success: false,
      error: 'invalid_password',
      message: 'New password must be at least 8 characters long.'
    }, 400);
  }

  const isConfigured = await isMasterPasswordConfigured(c.env.DB, c.env);
  if (isConfigured) {
    if (!currentPassword) {
      return c.json({
        success: false,
        error: 'missing_current_password',
        message: 'Current master password is required.'
      }, 400);
    }
    const check = await verifyMasterPassword(c.env.DB, c.env, currentPassword);
    if (!check.valid) {
      if (c.env.DB) await recordFailedAuthAttempt(c.env.DB, ip, 'admin');
      return c.json({
        success: false,
        error: 'invalid_current_password',
        message: 'Current master password is incorrect.'
      }, 401);
    }
  }

  if (c.env.DB) {
    await resetAuthRateLimit(c.env.DB, ip, 'admin');
    await setMasterPassword(c.env.DB, newPassword);
  }

  // Issue updated session token for seamless continuous login
  const sessionToken = await createSessionToken(c.env);
  const secureAttr = new URL(c.req.url).protocol === 'https:' ? '; Secure' : '';
  c.header('Set-Cookie', `PHPSESSID=${sessionToken}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=31536000`);

  return c.json({
    success: true,
    message: 'Master password has been updated and securely hashed in Cloudflare D1.'
  });
});

// -------------------------------------------------------------
// Syndication Feed Token: GET /api/feed-token & POST /api/feed-token
// -------------------------------------------------------------
apiRouter.get('/api/feed-token', authMiddleware, async (c) => {
  const origin = new URL(c.req.url).origin;
  const feedToken = await getOrCreateFeedToken(c.env.DB, c.env);

  return c.json({
    success: true,
    feed_token: feedToken,
    opds_url: `${origin}/opds?token=${feedToken}`,
    rss_urls: {
      all: `${origin}/feed/all?token=${feedToken}`,
      unread: `${origin}/feed/unread?token=${feedToken}`,
      starred: `${origin}/feed/starred?token=${feedToken}`,
      archive: `${origin}/feed/archive?token=${feedToken}`
    }
  });
});

apiRouter.post('/api/feed-token', authMiddleware, async (c) => {
  const origin = new URL(c.req.url).origin;
  const body = await c.req.json().catch(() => ({}));
  const requestedToken = String(body.token || '').trim();

  let finalToken: string;
  try {
    if (!c.env.DB) {
      return c.json({ success: false, error: 'no_db', message: 'D1 database binding required to manage feed tokens.' }, 500);
    }
    finalToken = await setFeedToken(c.env.DB, requestedToken);
  } catch (err: any) {
    return c.json({
      success: false,
      error: 'invalid_token_format',
      message: err.message || 'Invalid feed token format.'
    }, 400);
  }

  return c.json({
    success: true,
    feed_token: finalToken,
    opds_url: `${origin}/opds?token=${finalToken}`,
    rss_urls: {
      all: `${origin}/feed/all?token=${finalToken}`,
      unread: `${origin}/feed/unread?token=${finalToken}`,
      starred: `${origin}/feed/starred?token=${finalToken}`,
      archive: `${origin}/feed/archive?token=${finalToken}`
    }
  });
});
