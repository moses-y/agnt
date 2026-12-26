/**
 * Pure origin-classification helpers for PhoneAccessSection.
 * Kept separate from the Vue component so URL and network-class checks stay
 * small, reusable, and easy to unit test.
 */

/**
 * Normalise both shapes into one. A backend that predates candidate origins
 * sends only `urls: string[]`; treating that as an empty candidate list would
 * blank a panel that used to work.
 */
export function toOrigins(payload) {
  if (Array.isArray(payload?.origins) && payload.origins.length) return payload.origins;
  return (payload?.urls || []).map((origin) => ({ origin, source: 'interface', label: '', external: true }));
}

export function hostOf(origin) {
  try {
    return new URL(origin).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

export function isLanOrigin(origin) {
  const h = hostOf(origin);
  return /^192\.168\./.test(h) || /^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
}

export function isTailscaleFunnelEntry(entry) {
  return Boolean(entry?.funnel || entry?.source === 'tailscale-funnel');
}

export function isTailscaleOrigin(origin, entry) {
  const s = entry?.source;
  const h = hostOf(origin);
  return (
    s === 'tailscale-serve' ||
    s === 'tailscale-funnel' ||
    /\.ts\.net$/i.test(h) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)
  );
}

export function originHint(origin, entry) {
  if (isTailscaleFunnelEntry(entry)) {
    return 'Tailscale Funnel is enabled — reachable from the public internet.';
  }
  if (isTailscaleOrigin(origin, entry)) return 'Your phone needs to be on the same VPN or tailnet.';
  if (String(origin || '').startsWith('https://')) return 'Reachable from anywhere this address resolves.';
  return 'Your phone needs a network route to this address.';
}

/**
 * Would a browser grant a microphone and camera at this address?
 *
 * https anywhere, or http on a loopback host. The backend answers this per
 * origin (`secure`); this is the fallback for a backend that predates the
 * field, and it applies the identical rule rather than assuming either way.
 */
export function isSecureOrigin(origin) {
  try {
    const u = new URL(origin);
    if (u.protocol === 'https:') return true;
    const h = u.hostname.replace(/^\[|\]$/g, '');
    return u.protocol === 'http:' && (h === 'localhost' || h === '::1' || h.startsWith('127.'));
  } catch {
    return false;
  }
}

export function originIsSecure(o) {
  return typeof o?.secure === 'boolean' ? o.secure : isSecureOrigin(o?.origin || '');
}
