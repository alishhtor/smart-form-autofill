/**
 * URL pattern matching utilities for matching saved page configurations
 * against active browser URLs — including Hash-Routed SPAs (e.g. https://site.com/#/route/123).
 */

export const MATCH_TYPES = {
  PREFIX: 'prefix',     // Matches URLs starting with pattern (origin + path + hash route prefix)
  EXACT: 'exact',       // Exact URL match (ignoring trailing slash)
  DOMAIN: 'domain',     // Any page on the same hostname
  WILDCARD: 'wildcard', // Supports * wildcards
  REGEX: 'regex'        // Full JavaScript regular expression
};

/**
 * Returns true if the URL hash looks like an SPA route (e.g. #/login, #!/form, #/customer.open/123)
 * rather than an in-page anchor (e.g. #top, #section-2).
 */
function hasSpaHashRoute(rawUrl) {
  const hashIdx = (rawUrl || '').indexOf('#');
  if (hashIdx < 0) return false;
  const hashPart = rawUrl.slice(hashIdx + 1);
  return hashPart.startsWith('/') || hashPart.startsWith('!/');
}

/**
 * Strips non-route anchor hashes (#top) while preserving SPA hash routes (#/route).
 */
function stripAnchorKeepSpaHash(rawUrl) {
  const str = (rawUrl || '').trim();
  if (hasSpaHashRoute(str)) {
    return str.replace(/\/+$/, '');
  }
  return str.split('#')[0].replace(/\/+$/, '');
}

/**
 * Normalizes a URL by stripping trailing slash (preserving SPA hash routes).
 */
export function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
    if (hasSpaHashRoute(rawUrl)) {
      const cleanHash = u.hash.replace(/\/+$/, '');
      return `${u.origin}${cleanPath}${u.search}${cleanHash}`;
    }
    return `${u.origin}${cleanPath}${u.search}`;
  } catch {
    return stripAnchorKeepSpaHash(rawUrl);
  }
}

/**
 * Extracts a smart default prefix pattern:
 * - Preserves SPA hash routes like https://fitr.cbi.iq/#/cbi.cashsale.new
 * - Strips trailing numeric record IDs from hash routes (e.g. /#/customer.customer.open/1999090 -> /#/customer.customer.open)
 *   so one page rule works across all customer records!
 */
export function buildDefaultPattern(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'file:') {
      return `${u.protocol}//${u.pathname}`;
    }
    const cleanPath = u.pathname.replace(/\/+$/, '') || '';
    if (hasSpaHashRoute(rawUrl)) {
      let cleanHash = u.hash.split('?')[0].replace(/\/+$/, '');
      // Generalize trailing numeric IDs (e.g. #/customer.customer.open/1999090 -> #/customer.customer.open)
      cleanHash = cleanHash.replace(/\/\d+$/, '');
      return `${u.origin}${cleanPath}/${cleanHash}`.replace(/\/\/#/, '/#');
    }
    return `${u.origin}${cleanPath}`;
  } catch {
    return stripAnchorKeepSpaHash(rawUrl);
  }
}

/**
 * Checks whether a single saved page rule matches a given URL.
 */
export function matchesPageUrl(page, currentUrl) {
  if (!page || !page.urlPattern || !currentUrl) return false;
  const pattern = page.urlPattern.trim();
  const type = page.matchType || MATCH_TYPES.PREFIX;

  try {
    if (type === MATCH_TYPES.EXACT) {
      return normalizeUrl(currentUrl) === normalizeUrl(pattern);
    }

    if (type === MATCH_TYPES.PREFIX) {
      const cur = stripAnchorKeepSpaHash(currentUrl);
      const pat = stripAnchorKeepSpaHash(pattern);
      if (cur === pat) return true;
      if (cur.startsWith(pat)) {
        const nextChar = cur.charAt(pat.length);
        return nextChar === '' || nextChar === '/' || nextChar === '?' || nextChar === '#';
      }
      return false;
    }

    if (type === MATCH_TYPES.DOMAIN) {
      const curHost = new URL(currentUrl).hostname.toLowerCase();
      let patHost = pattern.toLowerCase();
      if (patHost.includes('://')) {
        patHost = new URL(patHost).hostname.toLowerCase();
      } else {
        patHost = patHost.split('/')[0];
      }
      return curHost === patHost || curHost.endsWith('.' + patHost);
    }

    if (type === MATCH_TYPES.WILDCARD) {
      const escaped = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*');
      const regex = new RegExp(`^${escaped}$`, 'i');
      return regex.test(stripAnchorKeepSpaHash(currentUrl));
    }

    if (type === MATCH_TYPES.REGEX) {
      const regex = new RegExp(pattern, 'i');
      return regex.test(currentUrl);
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Returns all matching pages sorted by specificity (exact > wildcard/regex > prefix > domain, then longer pattern).
 */
export function findMatchingPages(pages, currentUrl, { includeDisabled = false } = {}) {
  const priority = {
    [MATCH_TYPES.EXACT]: 5,
    [MATCH_TYPES.REGEX]: 4,
    [MATCH_TYPES.WILDCARD]: 3,
    [MATCH_TYPES.PREFIX]: 2,
    [MATCH_TYPES.DOMAIN]: 1
  };

  return (pages || [])
    .filter((p) => (includeDisabled || p.enabled !== false) && matchesPageUrl(p, currentUrl))
    .sort((a, b) => {
      const pa = priority[a.matchType || MATCH_TYPES.PREFIX] || 0;
      const pb = priority[b.matchType || MATCH_TYPES.PREFIX] || 0;
      if (pb !== pa) return pb - pa;
      return (b.urlPattern || '').length - (a.urlPattern || '').length;
    });
}
