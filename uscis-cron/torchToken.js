// uscis-cron/torchToken.js
// Runtime: Node.js 20  (ESM)
// firebase-functions v2

import { onSchedule } from "firebase-functions/v2/scheduler";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";

initializeApp();
const db = getFirestore();

// ===== Secrets (Production) =====
const USCIS_CLIENT_ID = defineSecret("USCIS_CLIENT_ID_PROD");
const USCIS_CLIENT_SECRET = defineSecret("USCIS_CLIENT_SECRET_PROD");

// ===== Consts =====
const USCIS_TOKEN_URL = "https://api.uscis.gov/oauth/accesstoken"; // Production URL
const GRANT_TYPE = "client_credentials";

const TOKEN_DOC = db.doc("serviceTokens/torch");
const LOCK_DOC  = db.doc("serviceTokens/torch_lock");

const SAFETY_BUFFER_SEC = 60;           // حدّث قبل الانتهاء بدقيقة
const GRACE_AFTER_EXP_MS = 2 * 60_000;  // سماح دقيقتين بعد الانتهاء

async function httpPostToken(clientId, clientSecret) {
  // ⚠️ لا ترسل demo_id نهائياً — هذا يبقيك على الساندبوكس
  const params = new URLSearchParams({
    grant_type: GRANT_TYPE,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const res = await fetch(USCIS_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Token request failed: ${res.status} ${res.statusText} — ${text}`);
  }

  const data = await res.json();
  const token = data?.access_token;
  if (!token) throw new Error("No access_token in response");

  const lifetimeSec = typeof data?.expires_in === "string"
    ? parseInt(data.expires_in || "1800", 10)
    : (data?.expires_in ?? 1800);

  const expiresAt = Date.now() + Math.max(0, lifetimeSec - SAFETY_BUFFER_SEC) * 1000;
  return { token, expiresAt, raw: data };
}

async function writeToken(token, expiresAt, raw) {
  const payload = {
    token,
    expiresAt,                      // epoch ms
    updatedAt: FieldValue.serverTimestamp(),
    raw,                            // مفيد للتشخيص
  };
  await TOKEN_DOC.set(payload, { merge: true });
}

async function readToken() {
  const snap = await TOKEN_DOC.get();
  return snap.exists ? snap.data() : null;
}

// قفل مبسّط لمنع حالات السباق
async function acquireLock(maxLeaseMs = 45_000) {
  const now = Date.now();
  const leaseUntil = now + maxLeaseMs;
  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(LOCK_DOC);
    if (!snap.exists) {
      tx.set(LOCK_DOC, { leaseUntil });
      return true;
    }
    const data = snap.data() || {};
    if (!data.leaseUntil || data.leaseUntil < now) {
      tx.update(LOCK_DOC, { leaseUntil });
      return true;
    }
    return false;
  });
}
async function releaseLock() {
  await LOCK_DOC.set({ leaseUntil: 0 }, { merge: true });
}

async function refreshWithRetry(clientId, clientSecret, retries = 2, delayMs = 900) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const { token, expiresAt, raw } = await httpPostToken(clientId, clientSecret);
      await writeToken(token, expiresAt, raw);
      console.log("[torchToken] refreshed, exp:", new Date(expiresAt).toISOString());
      return { token, expiresAt };
    } catch (e) {
      lastErr = e;
      console.error("[torchToken] refresh attempt failed:", e?.message || e);
      if (i < retries) await new Promise(r => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw lastErr;
}

// ========== Scheduled (كل 25 دقيقة) ==========
export const refreshTorchToken = onSchedule(
  {
    schedule: "every 25 minutes",
    timeZone: "America/Chicago",
    region: "us-central1",
    memory: "128MiB",
    concurrency: 1,
    secrets: [USCIS_CLIENT_ID, USCIS_CLIENT_SECRET],
  },
  async () => {
    const gotLock = await acquireLock();
    if (!gotLock) {
      console.log("[torchToken] skip: another refresh in progress.");
      return;
    }
    try {
      const clientId = USCIS_CLIENT_ID.value();
      const clientSecret = USCIS_CLIENT_SECRET.value();
      await refreshWithRetry(clientId, clientSecret);
    } catch (err) {
      // لا نرمي الخطأ للخارج كي لا يفشل الـ Scheduler
      console.error("[torchToken] scheduled refresh failed:", err?.message || err);
    } finally {
      await releaseLock();
    }
  }
);

// ========== Callable ==========
export const getTorchToken = onCall(
  {
    region: "us-central1",
    cors: true,
    // enforceAppCheck: true, // فعّلها لاحقاً
    secrets: [USCIS_CLIENT_ID, USCIS_CLIENT_SECRET],
  },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Sign in to request a token.");

    const now = Date.now();
    let doc = await readToken();

    const stillValid = doc && (doc.expiresAt - now) > 60_000;
    const nearExpiry = doc && (doc.expiresAt - now) <= 60_000 && (doc.expiresAt + GRACE_AFTER_EXP_MS) > now;
    const expired = !doc || (doc.expiresAt + GRACE_AFTER_EXP_MS) <= now;

    if (stillValid) return { token: doc.token, expiresAt: doc.expiresAt };

    // جرّب نحدّث بشكل متسابق آمن
    const gotLock = await acquireLock();
    if (gotLock) {
      try {
        const clientId = USCIS_CLIENT_ID.value();
        const clientSecret = USCIS_CLIENT_SECRET.value();
        const fresh = await refreshWithRetry(clientId, clientSecret);
        doc = { token: fresh.token, expiresAt: fresh.expiresAt, updatedAt: Timestamp.now() };
      } catch (e) {
        console.error("[torchToken] callable refresh failed:", e?.message || e);
      } finally {
        await releaseLock();
      }
    } else {
      // انتظر شوي وخذ آخر قيمة
      await new Promise((r) => setTimeout(r, 800));
      doc = await readToken();
    }

    if (doc && (doc.expiresAt - now) > 0) {
      return { token: doc.token, expiresAt: doc.expiresAt };
    }

    if (expired) throw new HttpsError("unavailable", "Token temporarily unavailable; please retry.");
    if (nearExpiry && doc) return { token: doc.token, expiresAt: doc.expiresAt };

    throw new HttpsError("unavailable", "Token not available.");
  }
);