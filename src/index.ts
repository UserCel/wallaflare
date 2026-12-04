import { OTA_VERSION, OTA_MIN_NATIVE_VERSION } from './views/ota-meta';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { Env } from './types';
import { apiRouter } from './routes/api';
import { webRouter, renderNotFoundPage } from './routes/web';
import { opdsRouter } from './routes/opds';
import { feedRouter } from './routes/feed';
import { ensureDatabaseSchema } from './db/queries';

const app = new Hono<{ Bindings: Env }>();

const SKIP_DB_SCHEMA_PATHS = new Set([
  '/robots.txt',
  '/favicon.ico',
  '/favicon.svg',
  '/sw.js',
  '/manifest.webmanifest',
  '/manifest.json',
  '/api/version',
  '/api/version.json',
  '/api/info',
  '/api/info.json',
  '/api/app/version',
  '/api/app/version.json',
  '/api/app/bundle.zip',
  '/api/app/koplugin/version',
  '/api/app/koplugin/version.json',
  '/api/app/koplugin/files',
  '/api/app/koplugin/files.json',
  '/download/wallaflare.koplugin.zip',
]);

// Enable CORS, Wallabag identification headers, and automatic schema migrations
app.use('*', async (c, next) => {
  if (c.env?.DB && c.req.method !== 'OPTIONS') {
    const path = c.req.path;
    if (!SKIP_DB_SCHEMA_PATHS.has(path) && !path.startsWith('/img/')) {
      await ensureDatabaseSchema(c.env.DB);
    }
  }
  c.header('X-Wallabag-Version', '2.6.9');
  c.header('X-Powered-By', 'wallabag');
  c.header('X-Wallaflare-Web-Version', OTA_VERSION);
  c.header('X-Wallaflare-Min-Native', OTA_MIN_NATIVE_VERSION);
  c.header('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  c.header(
    'Content-Security-Policy',
    "default-src 'self' 'unsafe-inline' https: data: blob:; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net data:; img-src 'self' https: http: data: blob:; connect-src 'self' https: http: data: blob:; object-src 'none'; base-uri 'self';"
  );
  return next();
});

// Search Engine Crawlers Exclusion
app.get('/robots.txt', (c) => {
  c.header('Content-Type', 'text/plain');
  return c.text('User-agent: *\nDisallow: /\n');
});

app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
  exposeHeaders: ['Content-Length', 'Content-Disposition', 'X-Wallabag-Version', 'X-Powered-By', 'X-Wallaflare-Web-Version', 'X-Wallaflare-Min-Native'],
  maxAge: 86400,
}));

// Route groups
app.route('/', webRouter);
app.route('/', apiRouter);
app.route('/', opdsRouter);
app.route('/', feedRouter);

// Global Error Handler
app.onError((err, c) => {
  console.error('Server error:', err);
  return c.json({
    error: 'Internal Server Error',
    message: err.message,
  }, 500);
});

// 404 Fallback
app.notFound((c) => {
  const path = c.req.path;
  const accept = c.req.header('Accept') || '';
  const isApiOrMachine =
    path.startsWith('/api/') ||
    path.startsWith('/oauth/') ||
    path.startsWith('/opds') ||
    path.startsWith('/feed') ||
    (accept.includes('application/json') && !accept.includes('text/html'));

  if (isApiOrMachine) {
    return c.json({ error: 'Not Found', path }, 404);
  }
  return c.html(renderNotFoundPage(path), 404);
});

export default app;
