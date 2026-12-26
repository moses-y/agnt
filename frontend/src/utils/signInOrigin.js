const STANDARD_ORIGINS = new Set([
  'https://agnt.gg',
  'https://www.agnt.gg',
  'https://app.agnt.gg',
  'https://alpha.agnt.gg',
  'http://localhost:3333',
  'http://127.0.0.1:3333',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);
const INSTANCE_HOST = /^[a-z0-9]+(?:-[a-z0-9]+)*\.t1\.agnt\.gg$/;
const PRIVATE_HOST = /^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/;
const CGNAT_HOST = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseOrigin(candidate) {
  if (typeof candidate !== 'string' || !candidate) return null;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/** Returns true when the origin uses direct sign-in redirects without registration. */
export function isStandardSignInOrigin(candidate) {
  const url = parseOrigin(candidate);
  if (!url) return false;
  if (STANDARD_ORIGINS.has(url.origin)) return true;
  if (url.protocol === 'https:' && url.port === '' && INSTANCE_HOST.test(url.hostname)) return true;
  if (PRIVATE_HOST.test(url.hostname)) return true;
  return false;
}

/** Returns true when the origin can be saved on a user's account for Google sign-in. */
export function isRegisterableOrigin(candidate) {
  const url = parseOrigin(candidate);
  if (!url || url.origin.length > 255) return false;
  if (url.protocol === 'https:') return true;
  return LOOPBACK_HOSTS.has(url.hostname) || PRIVATE_HOST.test(url.hostname) || CGNAT_HOST.test(url.hostname);
}
