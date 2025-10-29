// Runtime: Node.js 20 | firebase-functions v2
// Torch token refresh (PROD & DEV) + callable with per-env kill-switch

import { onSchedule } from "firebase-functions/v2/scheduler";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp, DocumentReference } from "firebase-admin/firestore";

initializeApp();
const db = getFirestore();

/** =====================[ Secrets ]===================== */
// Production
const USCIS_CLIENT_ID_PROD     = defineSecret("USCIS_CLIENT_ID_PROD");
const USCIS_CLIENT_SECRET_PROD = defineSecret("USCIS_CLIENT_SECRET_PROD");
// Development
const USCIS_CLIENT_ID_DEV      = defineSecret("USCIS_CLIENT_ID_DEV");
const USCIS_CLIENT_SECRET_DEV  = defineSecret("USCIS_CLIENT_SECRET_DEV");

/** =====================[ Consts ]===================== */
const TOKEN_URL_PROD = "https://api.uscis.gov/oauth/accesstoken";
const TOKEN_URL_DEV  = "https://api-int.uscis.gov/oauth/accesstoken";
const GRANT_TYPE = "client_credentials";

// حدّث قبل الانتهاء بدقيقة: فعليًا كل 28 دقيقة تقريبًا إذا الجدولة 29 دقيقة
const SAFETY_BUFFER_SEC   = 60;
const GRACE_AFTER_EXP_MS  = 2 * 60_000;

type Env = "production" | "development";

/** =====================[ Runtime Flags ]=====================
 * Firestore: config/runtime
 * - uscisFetchTokenEnabledProd: boolean
 * - uscisFetchTokenEnabledDev : boolean
 */
const RUNTIME_CONFIG_REF = db.collection("config").doc("runtime");
let _flagCache: Record<string, { ts: number; val: boolean }> = {};

async function isEnvEnabled(env: Env): Promise<boolean> {
  const field =
    env === "production" ? "uscisFetchTokenEnabledProd" : "uscisFetchTokenEnabledDev";
  const now = Date.now();
  const hit = _flagCache[field];
  if (hit && now - hit.ts < 60_000) return hit.val; // cache 60s
  try {
    const snap = await RUNTIME_CONFIG_REF.get();
    const v = !!snap.get(field);
    _flagCache[field] = { ts: now, val: v };
    return v;
  } catch (e) {
    console.error(`[flag] read failed for ${field}, defaulting to true:`, (e as any)?.message || e);
    _flagCache[field] = { ts: now, val: true };
    return true;
  }
}

/** =====================[ Per-env config ]===================== */
function tokenDoc(env: Env): DocumentReference {
  // Firestore docs:
  //   serviceTokens/production
  //   serviceTokens/development
  return db.doc(`serviceTokens/${env}`);
}
function lockDoc(env: Env): DocumentReference {
  return db.doc(`serviceTokens/${env}_lock`);
}
function tokenUrl(env: Env): string {
  return env === "production" ? TOKEN_URL_PROD : TOKEN_URL_DEV;
}
function clientIdSecret(env: Env) {
  return env === "production" ? USCIS_CLIENT_ID_PROD : USCIS_CLIENT_ID_DEV;
}
function clientSecretSecret(env: Env) {
  return env === "production" ? USCIS_CLIENT_SECRET_PROD : USCIS_CLIENT_SECRET_DEV;
}

/** =====================[ HTTP call ]===================== */
async function httpPostToken(url: string, clientId: string, clientSecret: string) {
  const params = new URLSearchParams({
    grant_type: GRANT_TYPE,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token request failed: ${res.status} ${res.statusText} — ${text}`);
  }

  const data = (await res.json()) as { access_token?: string; expires_in?: string | number; [k: string]: unknown };
  const token = data.access_token;
  if (!token) throw new Error("No access_token in response");

  const lifetimeSec =
    typeof data.expires_in === "string"
      ? parseInt(data.expires_in || "1800", 10)
      : (data.expires_in ?? 1800);

  const expiresAt = Date.now() + Math.max(0, lifetimeSec - SAFETY_BUFFER_SEC) * 1000;
  return { token, expiresAt, raw: data };
}

/** =====================[ Firestore helpers ]===================== */
async function writeToken(env: Env, token: string, expiresAt: number, raw?: unknown) {
  await tokenDoc(env).set(
    { token, expiresAt, updatedAt: FieldValue.serverTimestamp(), ...(raw ? { raw } : {}) },
    { merge: true }
  );
}
async function readToken(env: Env): Promise<{ token: string; expiresAt: number } | null> {
  const snap = await tokenDoc(env).get();
  if (!snap.exists) return null;
  const d = snap.data()!;
  return { token: d.token as string, expiresAt: d.expiresAt as number };
}

/** =====================[ Simple per-env lock ]===================== */
async function acquireLock(env: Env, maxLeaseMs = 45_000): Promise<boolean> {
  const LOCK = lockDoc(env);
  const now = Date.now();
  const leaseUntil = now + maxLeaseMs;
  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(LOCK);
    if (!snap.exists) {
      tx.set(LOCK, { leaseUntil });
      return true;
    }
    const data = snap.data() as { leaseUntil?: number };
    if (!data.leaseUntil || data.leaseUntil < now) {
      tx.update(LOCK, { leaseUntil });
      return true;
    }
    return false;
  });
}
async function releaseLock(env: Env) {
  await lockDoc(env).set({ leaseUntil: 0 }, { merge: true });
}

/** =====================[ Refresh core ]===================== */
async function refreshWithRetry(env: Env, retries = 2, delayMs = 1000) {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      const id  = clientIdSecret(env).value();
      const sec = clientSecretSecret(env).value();
      const url = tokenUrl(env);
      const { token, expiresAt, raw } = await httpPostToken(url, id, sec);
      await writeToken(env, token, expiresAt, raw);
      console.log(`[${env}] token refreshed. expiresAt: ${expiresAt}`);
      return { token, expiresAt };
    } catch (e) {
      lastErr = e;
      console.error(`[${env}] refresh attempt failed:`, e);
      if (i < retries) await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw lastErr;
}

/** =====================[ Scheduled jobs ]=====================
 * كل 29 دقيقة (App Engine style)
 * مع SAFETY_BUFFER_SEC=60s، الفنكشن بتحدّث قبل الانتهاء بدقيقة، يعني فعليًا ~28 دقيقة.
 */

// PROD
export const refreshTorchTokenProd = onSchedule(
  {
    schedule: "every 29 minutes",
    timeZone: "America/Chicago",
    region: "us-central1",
    memory: "128MiB",
    concurrency: 1,
    secrets: [USCIS_CLIENT_ID_PROD, USCIS_CLIENT_SECRET_PROD],
  },
  async () => {
    if (!(await isEnvEnabled("production"))) {
      console.log("[production] skipped: uscisFetchTokenEnabledProd=false");
      return;
    }
    const gotLock = await acquireLock("production");
    if (!gotLock) {
      console.log("[production] Skip: another refresh in progress.");
      return;
    }
    try {
      await refreshWithRetry("production");
    } catch (err) {
      console.error("[production] refreshTorchToken failed:", err);
    } finally {
      await releaseLock("production");
    }
  }
);

// DEV
export const refreshTorchTokenDev = onSchedule(
  {
    schedule: "every 29 minutes",
    timeZone: "America/Chicago",
    region: "us-central1",
    memory: "128MiB",
    concurrency: 1,
    secrets: [USCIS_CLIENT_ID_DEV, USCIS_CLIENT_SECRET_DEV],
  },
  async () => {
    if (!(await isEnvEnabled("development"))) {
      console.log("[development] skipped: uscisFetchTokenEnabledDev=false");
      return;
    }
    const gotLock = await acquireLock("development");
    if (!gotLock) {
      console.log("[development] Skip: another refresh in progress.");
      return;
    }
    try {
      await refreshWithRetry("development");
    } catch (err) {
      console.error("[development] refreshTorchToken failed:", err);
    } finally {
      await releaseLock("development");
    }
  }
);

/** =====================[ Callable ]=====================
 * usage: httpsCallable("getTorchToken")({ env: "production" | "development" })
 * default: production
 */
export const getTorchToken = onCall(
  {
    region: "us-central1",
    cors: true,
    secrets: [
      USCIS_CLIENT_ID_PROD, USCIS_CLIENT_SECRET_PROD,
      USCIS_CLIENT_ID_DEV,  USCIS_CLIENT_SECRET_DEV
    ],
  },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Sign in to request a token.");

    const env: Env =
      String(req.data?.env || "production").toLowerCase() === "development"
        ? "development"
        : "production";

    if (!(await isEnvEnabled(env))) {
      throw new HttpsError("unavailable", `Torch token for ${env} is disabled by admin.`);
    }

    const now = Date.now();
    let doc = await readToken(env);

    const stillValid = doc && (doc.expiresAt - now) > 60_000;
    const nearExpiry = doc && (doc.expiresAt - now) <= 60_000 && (doc.expiresAt + GRACE_AFTER_EXP_MS) > now;
    const expired    = !doc || (doc.expiresAt + GRACE_AFTER_EXP_MS) <= now;

    if (stillValid) return { env, token: doc!.token, expiresAt: doc!.expiresAt };

    const gotLock = await acquireLock(env);
    if (gotLock) {
      try {
        const fresh = await refreshWithRetry(env);
        doc = { token: fresh.token, expiresAt: fresh.expiresAt };
      } catch (e) {
        console.error(`[${env}] callable refresh failed:`, e);
      } finally {
        await releaseLock(env);
      }
    } else {
      await new Promise((r) => setTimeout(r, 800));
      doc = await readToken(env);
    }

    if (doc && (doc.expiresAt - now) > 0) return { env, token: doc.token, expiresAt: doc.expiresAt };
    if (expired) throw new HttpsError("unavailable", "Token temporarily unavailable; please retry.");
    if (nearExpiry && doc) return { env, token: doc.token, expiresAt: doc.expiresAt };

    throw new HttpsError("unavailable", "Token not available.");
  }
);