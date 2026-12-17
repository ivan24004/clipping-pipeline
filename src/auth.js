import crypto from 'node:crypto';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'forwarded', 'x-real-ip'];

function timingSafeEqualStr(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function isLoopbackAddress(addr) {
  if (!addr) return false;
  return LOOPBACK_ADDRS.has(String(addr).trim());
}

export function hasProxyHeaders(req) {
  return PROXY_HEADERS.some((header) => Boolean(req.headers?.[header]));
}

export function isPublicRoute(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  return req.path === '/health' || req.path.startsWith('/processed/');
}

function checkAuthorizationHeader(authHeader, expectedPassword) {
  if (!authHeader || typeof authHeader !== 'string') return false;
  const trimmed = authHeader.trim();

  if (trimmed.toLowerCase().startsWith('bearer ')) {
    const token = trimmed.slice(7).trim();
    return Boolean(token) && timingSafeEqualStr(token, expectedPassword);
  }

  if (trimmed.toLowerCase().startsWith('basic ')) {
    const decoded = Buffer.from(trimmed.slice(6).trim(), 'base64').toString('utf8');
    const sepIdx = decoded.indexOf(':');
    if (sepIdx === -1) return false;
    const password = decoded.slice(sepIdx + 1);
    return timingSafeEqualStr(password, expectedPassword);
  }

  return false;
}

export function createAuthMiddleware(config) {
  const adminPassword = (config.adminPassword || '').trim();

  return function authMiddleware(req, res, next) {
    if (isPublicRoute(req)) {
      return next();
    }

    const wantsJson = req.path.startsWith('/api/') || req.accepts(['html', 'json']) === 'json';

    if (adminPassword) {
      if (checkAuthorizationHeader(req.headers?.authorization, adminPassword)) {
        return next();
      }
      res.set('WWW-Authenticate', 'Basic realm="Clipping Pipeline"');
      if (wantsJson) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      return res.status(401).type('text/plain').send('Authentication required');
    }

    // No ADMIN_PASSWORD configured: allow only direct localhost requests (block tunneled/remote visitors)
    const remoteAddr = req.socket?.remoteAddress || req.ip;
    if (isLoopbackAddress(remoteAddr) && !hasProxyHeaders(req)) {
      return next();
    }

    const msg = 'Admin routes are restricted to localhost unless ADMIN_PASSWORD is set in .env';
    if (wantsJson) {
      return res.status(403).json({ error: msg });
    }
    return res.status(403).type('text/plain').send(msg);
  };
}
