/**
 * Offline Cryptographic License & Subscription Engine (ECDSA P-256 + SHA-256)
 * Only the Public Key is embedded inside the extension — forging or modifying
 * expiration dates or device IDs without the developer's Private Key is cryptographically infeasible.
 */

const LICENSE_STORAGE_KEYS = {
  DEVICE_ID: 'sfh_device_id',
  LICENSE_CODE: 'sfh_license_code',
  MAX_SEEN_TIME: 'sfh_max_seen_time',
  LAST_NET_SYNC: 'sfh_last_net_sync'
};

export const LICENSE_PREFIX = 'SFH1';

// Public Key ONLY (safe to ship inside the Chrome extension)
const PUBLIC_KEY_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'WrFou9lstUWjw3ZoZQ4vU9IflNbvQTmDtpJeihmJJOM',
  y: 'CCXElVbJ_FLqHM2DJfO006kYXIZoCsoPvPy3o4vBi-k',
  ext: true
};

let cachedPublicKeyPromise = null;

function getSubtle() {
  return globalThis.crypto?.subtle;
}

function getPublicKey() {
  if (!cachedPublicKeyPromise) {
    cachedPublicKeyPromise = getSubtle().importKey(
      'jwk',
      PUBLIC_KEY_JWK,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
  }
  return cachedPublicKeyPromise;
}

export function base64UrlToBytes(b64url) {
  const normalized = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Generates or loads a stable, readable Device ID for this Chrome installation.
 */
export async function getOrCreateDeviceId() {
  const res = await chrome.storage.local.get(LICENSE_STORAGE_KEYS.DEVICE_ID);
  if (res[LICENSE_STORAGE_KEYS.DEVICE_ID]) {
    return res[LICENSE_STORAGE_KEYS.DEVICE_ID];
  }

  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Excludes ambiguous 0/O/1/I
  const rand = new Uint8Array(12);
  globalThis.crypto.getRandomValues(rand);
  let raw = '';
  for (let i = 0; i < rand.length; i++) {
    raw += alphabet[rand[i] % alphabet.length];
  }
  const deviceId = `DEV-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  await chrome.storage.local.set({ [LICENSE_STORAGE_KEYS.DEVICE_ID]: deviceId });
  return deviceId;
}

/**
 * Tracks monotonic highest observed timestamp to defend against local clock rollbacks.
 */
async function getEffectiveNow() {
  const now = Date.now();
  const res = await chrome.storage.local.get(LICENSE_STORAGE_KEYS.MAX_SEEN_TIME);
  const prevMax = Number(res[LICENSE_STORAGE_KEYS.MAX_SEEN_TIME]) || 0;

  if (now > prevMax) {
    await chrome.storage.local.set({ [LICENSE_STORAGE_KEYS.MAX_SEEN_TIME]: now });
    return { effectiveNow: now, clockTampered: false };
  }

  // Allow 5-minute tolerance for normal NTP/DST adjustments
  const clockTampered = prevMax - now > 5 * 60 * 1000;
  return { effectiveNow: prevMax, clockTampered };
}

/**
 * Best-effort network UTC clock check using HTTP Date header (runs at most once every 4 hours).
 */
export async function syncClockWithNetwork(force = false) {
  try {
    const res = await chrome.storage.local.get([
      LICENSE_STORAGE_KEYS.LAST_NET_SYNC,
      LICENSE_STORAGE_KEYS.MAX_SEEN_TIME
    ]);
    const lastSync = Number(res[LICENSE_STORAGE_KEYS.LAST_NET_SYNC]) || 0;
    const prevMax = Number(res[LICENSE_STORAGE_KEYS.MAX_SEEN_TIME]) || 0;
    const now = Date.now();

    if (!force && now - lastSync < 4 * 60 * 60 * 1000) return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch('https://generativelanguage.googleapis.com/', {
      method: 'HEAD',
      cache: 'no-store',
      signal: controller.signal
    });
    clearTimeout(timer);

    const dateHeader = resp.headers.get('date');
    if (dateHeader) {
      const serverMs = Date.parse(dateHeader);
      if (!Number.isNaN(serverMs) && serverMs > 1700000000000) {
        const nextMax = Math.max(prevMax, now, serverMs);
        await chrome.storage.local.set({
          [LICENSE_STORAGE_KEYS.MAX_SEEN_TIME]: nextMax,
          [LICENSE_STORAGE_KEYS.LAST_NET_SYNC]: now
        });
      }
    }
  } catch {
    // Offline or blocked — local monotonic clock continues to protect expiry
  }
}

/**
 * Pure cryptographic verification of an activation code string.
 * Code format: SFH1.<base64url(payloadJson)>.<base64url(ecdsaSignature)>
 */
export async function verifyActivationCode(rawCode, currentDeviceId, effectiveNow = Date.now()) {
  const cleaned = String(rawCode || '').replace(/\s+/g, '').trim();
  if (!cleaned) {
    return { valid: false, reason: 'missing', error: 'يرجى إدخال كود التفعيل.' };
  }

  const parts = cleaned.split('.');
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX) {
    return { valid: false, reason: 'invalid', error: 'صيغة كود التفعيل غير صحيحة.' };
  }

  const [prefix, payloadB64, sigB64] = parts;
  let payload;
  let sigBytes;

  try {
    const payloadBytes = base64UrlToBytes(payloadB64);
    const jsonStr = new TextDecoder().decode(payloadBytes);
    payload = JSON.parse(jsonStr);
    sigBytes = base64UrlToBytes(sigB64);
  } catch {
    return { valid: false, reason: 'invalid', error: 'كود التفعيل تالف أو غير مكتمل.' };
  }

  try {
    const pubKey = await getPublicKey();
    const signingInput = new TextEncoder().encode(`${prefix}.${payloadB64}`);
    const isAuthentic = await getSubtle().verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pubKey,
      sigBytes,
      signingInput
    );

    if (!isAuthentic) {
      return { valid: false, reason: 'invalid', error: 'كود التفعيل غير صحيح أو تم التلاعب به.' };
    }
  } catch {
    return { valid: false, reason: 'invalid', error: 'فشل التحقق التشفيري من كود التفعيل.' };
  }

  // Check device lock
  const targetDevice = String(payload.d || '').trim().toUpperCase();
  if (targetDevice && targetDevice !== '*') {
    if (!currentDeviceId || targetDevice !== currentDeviceId.trim().toUpperCase()) {
      return {
        valid: false,
        reason: 'device_mismatch',
        error: 'هذا الكود مخصص لجهاز آخر ولا يعمل على هذا المتصفح.'
      };
    }
  }

  // Check expiration
  const exp = Number(payload.exp);
  if (!exp || Number.isNaN(exp)) {
    return { valid: false, reason: 'invalid', error: 'تاريخ انتهاء الكود غير صالح.' };
  }

  const remainingMs = exp - effectiveNow;
  const daysLeft = Math.max(0, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)));

  const licenseInfo = {
    id: payload.id || '',
    customer: payload.c || '',
    device: targetDevice || '*',
    issuedAt: Number(payload.iat) || 0,
    expiresAt: exp
  };

  if (remainingMs <= 0) {
    return {
      valid: false,
      reason: 'expired',
      license: licenseInfo,
      daysLeft: 0,
      error: 'انتهت مدة الاشتراك. يرجى طلب كود تفعيل جديد من المطور.'
    };
  }

  return {
    valid: true,
    reason: 'ok',
    license: licenseInfo,
    daysLeft
  };
}

/**
 * Returns the full current subscription status for this installation.
 */
export async function getLicenseStatus({ syncNetwork = false } = {}) {
  const deviceId = await getOrCreateDeviceId();
  if (syncNetwork) {
    await syncClockWithNetwork(false);
  } else {
    // Trigger background non-blocking sync occasionally
    syncClockWithNetwork(false).catch(() => {});
  }

  const { effectiveNow, clockTampered } = await getEffectiveNow();
  const res = await chrome.storage.local.get(LICENSE_STORAGE_KEYS.LICENSE_CODE);
  const storedCode = res[LICENSE_STORAGE_KEYS.LICENSE_CODE] || '';

  if (!storedCode) {
    return {
      active: false,
      reason: 'missing',
      deviceId,
      license: null,
      daysLeft: 0,
      clockTampered
    };
  }

  const check = await verifyActivationCode(storedCode, deviceId, effectiveNow);
  return {
    active: check.valid,
    reason: check.reason,
    error: check.error || '',
    deviceId,
    license: check.license || null,
    daysLeft: check.daysLeft || 0,
    clockTampered
  };
}

/**
 * Verifies and saves a new activation code for this browser installation.
 */
export async function activateWithCode(rawCode) {
  const deviceId = await getOrCreateDeviceId();
  await syncClockWithNetwork(true);
  const { effectiveNow } = await getEffectiveNow();

  const cleaned = String(rawCode || '').replace(/\s+/g, '').trim();
  const check = await verifyActivationCode(cleaned, deviceId, effectiveNow);

  if (!check.valid) {
    throw new Error(check.error || 'كود التفعيل غير صالح.');
  }

  await chrome.storage.local.set({ [LICENSE_STORAGE_KEYS.LICENSE_CODE]: cleaned });
  return {
    active: true,
    reason: 'ok',
    deviceId,
    license: check.license,
    daysLeft: check.daysLeft
  };
}

export async function deactivateLicense() {
  await chrome.storage.local.remove(LICENSE_STORAGE_KEYS.LICENSE_CODE);
  const deviceId = await getOrCreateDeviceId();
  return { active: false, reason: 'missing', deviceId, license: null, daysLeft: 0 };
}
