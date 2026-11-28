// Puntos 7 y 8: cabeceras de seguridad HTTP, protección CSRF y cifrado de credenciales desde el front-end.
import { constants, generateKeyPairSync, privateDecrypt, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const CSRF_COOKIE = "aerocontrol_csrf";
export const CSRF_HEADER = "x-csrf-token";
export const CREDENTIAL_CHALLENGE_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_CHALLENGES = 5000;

/** Returns true when the request arrived over TLS (directly or through a trusted reverse proxy). */
export function isSecureRequest(req, { trustProxy = process.env.TRUST_PROXY === "1" } = {}) {
  if (req.socket?.encrypted) return true;
  if (trustProxy) return String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  return false;
}

/** Content-Security-Policy without 'unsafe-inline': every script and stylesheet is served from the same origin. */
export function contentSecurityPolicy({ secure = false } = {}) {
  const directives = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: https://images.unsplash.com",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'self'",
    "frame-ancestors 'self'",
    "form-action 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "manifest-src 'self'",
    "worker-src 'self'"
  ];
  if (secure) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

/** Applies the defensive headers that OWASP ZAP checks on every response (Punto 7). */
export function applySecurityHeaders(res, { secure = false } = {}) {
  res.setHeader("Content-Security-Policy", contentSecurityPolicy({ secure }));
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  if (secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
}

/** Cookie for the double-submit CSRF token. Readable by the page script on purpose (not HttpOnly). */
export function buildCsrfCookie(token, { secure = false } = {}) {
  return `${CSRF_COOKIE}=${token}; SameSite=Strict; Path=/; Max-Age=43200${secure ? "; Secure" : ""}`;
}

export function generateCsrfToken() {
  return randomBytes(32).toString("base64url");
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Double-submit CSRF validation for state-changing API calls made by a browser.
 * Browsers always send Origin or Sec-Fetch-Site on these requests; scripts and test clients
 * without a browser context cannot be abused through CSRF and are allowed through.
 */
export function validateCsrf(req, cookies) {
  const method = String(req.method || "GET").toUpperCase();
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return { ok: true };

  const fetchSite = String(req.headers["sec-fetch-site"] || "");
  const origin = req.headers.origin;
  const isBrowser = Boolean(fetchSite || origin);
  if (!isBrowser) return { ok: true };

  if (fetchSite === "cross-site") return { ok: false, reason: "Solicitud entre sitios bloqueada" };
  if (origin) {
    let originHost = "";
    try { originHost = new URL(origin).host; } catch { originHost = ""; }
    if (originHost !== req.headers.host) return { ok: false, reason: "Origen no permitido" };
  }
  if (!safeEqual(req.headers[CSRF_HEADER], cookies[CSRF_COOKIE])) {
    return { ok: false, reason: "Token CSRF ausente o inválido. Recarga la página." };
  }
  return { ok: true };
}

/**
 * Punto 8: credential envelope. The browser encrypts the password with RSA-OAEP (SHA-256) using the
 * server public key, bound to a one-time nonce. The server keeps the private key in memory only.
 */
export function createCredentialVault({ ttlMs = CREDENTIAL_CHALLENGE_TTL_MS } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyId = randomUUID();
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const challenges = new Map();

  function prune(now) {
    for (const [nonce, expiresAt] of challenges) {
      if (expiresAt <= now) challenges.delete(nonce);
    }
    while (challenges.size > MAX_PENDING_CHALLENGES) {
      challenges.delete(challenges.keys().next().value);
    }
  }

  function issueChallenge(now = Date.now()) {
    prune(now);
    const nonce = randomBytes(18).toString("base64url");
    const expiresAt = now + ttlMs;
    challenges.set(nonce, expiresAt);
    return { keyId, algorithm: "RSA-OAEP-256", publicKey: spki, nonce, expiresAt };
  }

  /** Decrypts an envelope { keyId, nonce, data }. Returns the plaintext secret or null if invalid, expired or replayed. */
  function openEnvelope(envelope, now = Date.now()) {
    if (!envelope || typeof envelope !== "object") return null;
    const { nonce, data } = envelope;
    if (envelope.keyId !== keyId || typeof nonce !== "string" || typeof data !== "string") return null;
    const expiresAt = challenges.get(nonce);
    challenges.delete(nonce); // one-time use: a captured envelope cannot be replayed
    if (!expiresAt || expiresAt <= now) return null;
    try {
      const plain = privateDecrypt(
        { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
        Buffer.from(data, "base64")
      ).toString("utf8");
      const payload = JSON.parse(plain);
      if (payload?.n !== nonce || typeof payload.p !== "string") return null;
      return payload.p;
    } catch {
      return null;
    }
  }

  return { keyId, publicKey: spki, issueChallenge, openEnvelope, pendingCount: () => challenges.size };
}
