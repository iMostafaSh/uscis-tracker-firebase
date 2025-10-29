// uscis-cron/index.js  (Production only)
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onRequest, onCall } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { CloudTasksClient } from "@google-cloud/tasks";

if (getApps().length === 0) initializeApp();
const db = getFirestore();

export { aiSummarizeCase } from "./aiSummarizeCase/index.js";
export { setUserRole } from "./roles/index.js";

// Secrets
const INTERNAL_KEY = defineSecret("INTERNAL_KEY"); // من Secret Manager

// USCIS (Production)
const USCIS_BASE = "https://api.uscis.gov/case-status";

// ---- Metrics (Firestore counters; simple, low-cost) ----
// runtime doc: cumulative counters and last-seen timestamps
const METRICS_RUNTIME_REF = db.collection("metrics").doc("runtime").collection("uscis").doc("stats");
// time-bucket docs for quick charts/aggregation (optional to use later)
const METRICS_MINUTE_COL = db.collection("metrics").doc("minute").collection("uscis");
const METRICS_DAILY_COL  = db.collection("metrics").doc("daily").collection("uscis");

function incMap(obj) {
  // convert {a:1,b:2} into {a: FieldValue.increment(1), b: FieldValue.increment(2)}
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) out[k] = FieldValue.increment(v);
  return out;
}
async function metrics_incRuntime(increments = {}, sets = {}) {
  try {
    await METRICS_RUNTIME_REF.set(
      { ...incMap(increments), ...sets, last_updated_at: FieldValue.serverTimestamp() },
      { merge: true }
    );
  } catch (e) {
    console.error("[metrics] runtime set failed:", e?.message || e);
  }
}
function tsParts(d = new Date()) {
  const yyyy = d.getUTCFullYear();
  const mm   = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd   = String(d.getUTCDate()).padStart(2, "0");
  const hh   = String(d.getUTCHours()).padStart(2, "0");
  const mi   = String(d.getUTCMinutes()).padStart(2, "0");
  return { yyyy, mm, dd, hh, mi };
}
async function metrics_incMinute(increments = {}) {
  try {
    const { yyyy, mm, dd, hh, mi } = tsParts();
    const id = `${yyyy}${mm}${dd}${hh}${mi}`; // UTC minute bucket
    await METRICS_MINUTE_COL.doc(id).set({ ...incMap(increments) }, { merge: true });
  } catch (e) {
    console.error("[metrics] minute set failed:", e?.message || e);
  }
}
async function metrics_incDaily(increments = {}) {
  try {
    const { yyyy, mm, dd } = tsParts();
    const id = `${yyyy}${mm}${dd}`; // UTC day bucket
    await METRICS_DAILY_COL.doc(id).set({ ...incMap(increments) }, { merge: true });
  } catch (e) {
    console.error("[metrics] daily set failed:", e?.message || e);
  }
}

// ---- Cloud Tasks (global rate limit) ----
const tasksClient   = new CloudTasksClient();
const TASKS_LOCATION = "us-central1";
const TASKS_QUEUE = "uscis-public-queue"; // ensure Cloud Tasks queue exists

function projectId() {
  return (
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCLOUD_PROJECT ||
    process.env.GCP_PROJECT ||
    process.env.FUNCTIONS_PROJECT_ID
  );
}
function projectNumber() {
  return (
    process.env.GOOGLE_CLOUD_PROJECT_NUMBER ||
    process.env.PROJECT_NUMBER ||
    ""
  );
}

const EFFECTIVE_TASKS_LOCATION = process.env.TASKS_LOCATION || TASKS_LOCATION;
const EFFECTIVE_TASKS_QUEUE = process.env.TASKS_QUEUE || TASKS_QUEUE;

function workerUrl() {
  return `https://${EFFECTIVE_TASKS_LOCATION}-${projectId()}.cloudfunctions.net/uscisCasesWorker`;
}

// ---- Runtime Kill-Switch (Firestore flag) ----
const RUNTIME_CONFIG_REF = db.collection("config").doc("runtime");
let _flagCache = { ts: 0, val: true }; // افتراضيًا شغّال

async function isUscisFetchEnabled() {
  const now = Date.now();
  if (now - _flagCache.ts < 60_000 && typeof _flagCache.val === "boolean") {
    return _flagCache.val;
  }
  try {
    const snap = await RUNTIME_CONFIG_REF.get();
    const v = !!snap.get("uscisFetchEnabled");
    _flagCache = { ts: now, val: v };
    return v;
  } catch (e) {
    console.error("[flag] read failed, defaulting to true:", e?.message || e);
    _flagCache = { ts: now, val: true };
    return true;
  }
}
class DisabledError extends Error {
  constructor() {
    super("uscis_fetch_disabled");
    this.code = "uscis_fetch_disabled";
    this.status = 503;
  }
}

// ---- HTTP fetch helpers ----
const FETCH_TIMEOUT_MS = 12_000;
const RETRIES = 2;

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("fetch_timeout")), ms)),
  ]);
}

// ---- CORS helper ----
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";
function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", CORS_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-API-KEY, x-api-key");
}

// 🔑 token من serviceTokens/production.token
async function getBearerToken() {
  const snap = await db.collection("serviceTokens").doc("production").get();
  const token = snap.get("token");
  if (!token || typeof token !== "string" || token.trim() === "") {
    throw new Error("Bearer token missing at serviceTokens/production.token");
  }
  return token;
}

async function fetchCase(receipt, bearer) {
  // 🔒 Kill-Switch
  if (!(await isUscisFetchEnabled())) throw new DisabledError();

  let lastErr;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const res = await withTimeout(
        fetch(`${USCIS_BASE}/${encodeURIComponent(receipt)}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${bearer}` },
        }),
        FETCH_TIMEOUT_MS
      );

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        if ([429, 500, 502, 503, 504].includes(res.status) && attempt < RETRIES) {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
          continue;
        }
        const err = new Error(`uscis_http_${res.status}`);
        err.status = res.status;
        err.body = body;
        throw err;
      }
      return await res.json();
    } catch (e) {
      lastErr = e;
      const msg = String(e?.message || e);
      if ((msg.includes("fetch_timeout") || msg.includes("network")) && attempt < RETRIES) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
      break;
    }
  }
  throw lastErr || new Error("uscis_unknown_error");
}

// ---- utils ----
function mapUpstreamToCaseDoc(upstream = {}, existing = {}) {
  const cs = upstream?.case_status || {};
  const submittedIso = parseModifiedDate(cs.submittedDate || "");
  const modifiedIso  = parseModifiedDate(cs.modifiedDate  || "");
  const submittedAt  = submittedIso ? new Date(submittedIso) : null;
  const modifiedAt   = modifiedIso  ? new Date(modifiedIso)  : null;

  const caseStatus = {
    receiptNumber: cs.receiptNumber || null,
    formType: cs.formType || null,
    currentCaseStatusTextEn: cs.current_case_status_text_en || null,
    currentCaseStatusDescEn: cs.current_case_status_desc_en || null,
    currentCaseStatusTextEs: cs.current_case_status_text_es || null,
    currentCaseStatusDescEs: cs.current_case_status_desc_es || null,
    histCaseStatus: Array.isArray(cs.hist_case_status)
      ? cs.hist_case_status.map((h) => ({
          date: h?.date || null,
          completedTextEn: h?.completed_text_en || null,
          completedTextEs: h?.completed_text_es || null,
        }))
      : [],
  };

  return {
    schemaVersion: 1,
    environment: "production",
    receiptNumber: cs.receiptNumber || existing.receiptNumber || null,

    isPinned: typeof existing.isPinned === "boolean" ? existing.isPinned : false,
    name: existing.name || null,

    date: submittedAt || existing.date || null,
    submittedAt: submittedAt || existing.submittedAt || null,
    modifiedAt: modifiedAt || existing.modifiedAt || null,

    type: cs.formType || existing.type || null,

    message: upstream?.message || existing.message || null,

    caseStatus,
  };
}
function parseModifiedDate(str) {
  const raw = (str || "").trim();
  const [date, time] = raw.split(" ");
  if (!date || !time) return null;
  const [mm, dd, yyyy] = date.split("-").map(Number);
  const [HH, MM, SS] = time.split(":").map(Number);
  const dt = new Date(Date.UTC(yyyy, (mm || 1) - 1, dd || 1, HH || 0, MM || 0, SS || 0));
  return isNaN(dt.getTime()) ? null : dt.toISOString();
}

function toUnixSeconds(v) {
  if (!v) return null;
  if (v instanceof Timestamp) return v.seconds ?? null;
  if (typeof v === "object" && typeof v._seconds === "number") return v._seconds;
  if (v instanceof Date) return Math.floor(v.getTime() / 1000);
  if (typeof v === "number") return v > 1e12 ? Math.floor(v / 1000) : v;
  return null;
}

function reply(res, code, success, message, data = null) {
  return res
    .status(code)
    .json({ status: { code, success, message }, data: data ?? undefined });
}
const badRequest  = (res, m, x={}) => reply(res, 400, false, m, x);
const notFound    = (res, m, x={}) => reply(res, 404, false, m, x);
const unavailable = (res, m, x={}) =>
  reply(res, 503, false, m, x);
const ok          = (res, d, m="success") =>
  reply(res, 200, true, m, d);

// ---- Auth helper ----
function assertAdmin(ctx) {
  const role = ctx?.auth?.token?.role;
  if (role !== "admin") throw new Error("permission-denied");
}

// ---- Notifications (all/topic/users) ----
export const admin_sendNotificationV2 = onCall(
  { region: "us-central1" },
  async (req) => {
    assertAdmin(req);

    const title = String(req.data?.title || "").trim();
    const body  = String(req.data?.body  || "").trim();
    const mode  = String(req.data?.mode  || "all");

    if (!title || !body) throw new Error("invalid-argument:title/body required");

    const notification = { title, body };
    const android = { priority: "high" };
    const apns = {
      headers: { "apns-priority": "10" },
      payload: { aps: { sound: "default" } },
    };

    let sent = 0,
      failed = 0;

    if (mode === "all") {
      await getMessaging().send(
        { topic: "all", notification, android, apns },
        /*dryRun=*/ false
      );
      return { sent: 1, failed: 0 };
    }

    if (mode === "topic") {
      const topic = String(req.data?.topic || "").trim();
      if (!topic) throw new Error("invalid-argument:topic required");

      await getMessaging().send(
        { topic, notification, android, apns },
        false
      );
      return { sent: 1, failed: 0 };
    }

    if (mode === "users") {
      const ids = Array.isArray(req.data?.userIds) ? req.data.userIds : [];
      if (!ids.length)
        throw new Error("invalid-argument:userIds required");

      const tokens = [];
      for (let i = 0; i < ids.length; i += 10) {
        const slice = ids.slice(i, i + 10);
        const snaps = await Promise.all(
          slice.map((id) => db.collection("users").doc(id).get())
        );
        for (const s of snaps) {
          const t = s.get("fcmToken");
          if (!t) continue;
          if (typeof t === "string") tokens.push(t);
          else if (Array.isArray(t)) tokens.push(...t.filter(Boolean));
        }
      }

      for (let i = 0; i < tokens.length; i += 500) {
        const batch = tokens.slice(i, i + 500);
        const resp = await getMessaging().sendEachForMulticast({
          tokens: batch,
          notification,
          android,
          apns,
        });
        sent += resp.successCount;
        failed += resp.failureCount;
      }
      return { sent, failed };
    }

    throw new Error("invalid-argument:unknown mode");
  }
);

// ---- NEW: sendTestPush (manual, debug, curl-friendly)
// Minimal auth for now: you must pass `?key=YOUR_SECRET` or header "x-api-key"
const TEST_PUSH_KEY = process.env.TEST_PUSH_KEY || ""; // احطها من console later

export const sendTestPush = onRequest(
  { region: "us-central1" },
  async (req, res) => {
    try {
      setCors(res);
      if (req.method === "OPTIONS") {
        return res.status(204).end();
      }
      if (req.method !== "POST") {
        return res.status(405).json({ error: "Use POST" });
      }

      // 🔒 بسيط: لازم secret
      const providedKey =
        req.query.key ||
        req.headers["x-api-key"] ||
        req.headers["X-API-KEY"];
      if (TEST_PUSH_KEY && providedKey !== TEST_PUSH_KEY) {
        return res.status(401).json({ ok: false, error: "unauthorized" });
      }

      // body
      let bodyJson = req.body;
      if (typeof bodyJson === "string") {
        try {
          bodyJson = JSON.parse(bodyJson);
        } catch (_) {
          bodyJson = {};
        }
      }
      const {
        token,   // FCM token (device)
        topic,   // OR topic name
        title,
        body,
        data     // optional extra data for deep links
      } = bodyJson || {};

      if ((!token && !topic) || !title || !body) {
        return res.status(400).json({
          ok: false,
          error: "Missing required fields. Need {token OR topic, title, body}",
        });
      }

      // default data to civics_question style so AppDelegate يفهمها
      const mergedData = {
        type: "civics_question",
        questionId: "100",
        ...(data || {}),
      };

      const msg = {
        notification: { title, body },
        data: Object.fromEntries(
          Object.entries(mergedData).map(([k, v]) => [k, String(v ?? "")])
        ),
        android: { priority: "high" },
        apns: {
          headers: { "apns-priority": "10" },
          payload: { aps: { sound: "default" } },
        },
      };

      if (token) {
        msg.token = token;
      } else {
        msg.topic = topic;
      }

      const respId = await getMessaging().send(msg, /*dryRun=*/ false);

      return res.status(200).json({
        ok: true,
        messageId: respId,
      });
    } catch (e) {
      console.error("sendTestPush error:", e?.message || e);
      return res.status(500).json({
        ok: false,
        error: e?.message || String(e),
      });
    }
  }
);

// ---- Optional per-user logging helpers (تُستخدم في الكرون) ----
async function logNotification(userId, payload) {
  try {
    const ref = db
      .collection("notifications")
      .doc(userId)
      .collection("items")
      .doc();
    await ref.set({
      ...payload,
      createdAt: FieldValue.serverTimestamp(),
      read: false,
    });
  } catch (e) {
    console.error(`[notif-log] failed for ${userId}: ${e?.message || e}`);
  }
}

async function sendPushToUser(userId, title, body, data = {}) {
  const userDoc = await db.collection("users").doc(userId).get();
  const token = userDoc.get("fcmToken");

  if (!token) {
    console.log(`[push] skip, no fcmToken for user ${userId}`);
  } else {
    try {
      await getMessaging().send({
        token,
        notification: { title, body },
        data: Object.fromEntries(
          Object.entries(data).map(([k, v]) => [k, String(v ?? "")])
        ),
        android: { priority: "high" },
        apns: {
          headers: { "apns-priority": "10" },
          payload: { aps: { sound: "default" } },
        },
      });
    } catch (e) {
      console.error(
        `[push] failed for ${userId}: ${e?.message || e}`
      );
    }
  }

  await logNotification(userId, { title, body, ...data });
}

// ---- Case scan (CRON) ----
async function processCaseDoc(doc) {
  const receipt = doc.id;
  const userRef = doc.ref.parent.parent;
  const userId = userRef?.id;
  if (!receipt || !userId) return { receipt, skipped: "invalid_path" };

  const lastActiveAt = doc.get("lastActiveAt");
  if (!lastActiveAt) return { receipt, skipped: "no_lastActiveAt" };

  let resp;
  try {
    resp = await fetchCase(receipt, await getBearerToken());
  } catch (e) {
    const code = e?.code || e?.message || "";
    if (code === "uscis_fetch_disabled") {
      return { receipt, skipped: "fetch_disabled" };
    }
    console.error(`[fetchCase] ${receipt}: ${e?.message || e}`);
    return { receipt, error: "fetch_failed" };
  }

  const cs = resp?.case_status;
  if (!cs) return { receipt, skipped: "no_case_status" };

  const currentText =
    cs.current_case_status_text_en || "Status Updated";
  const currentDesc =
    cs.current_case_status_desc_en ||
    "Your USCIS case has a new update.";
  const apiModifiedRaw =
    cs.modifiedDate || cs.submittedDate || "";
  const apiModifiedISO = parseModifiedDate(apiModifiedRaw);

  const lastNotified = doc.get("lastNotifiedModifiedDate");
  const isNew = !!apiModifiedISO && apiModifiedISO !== lastNotified;
  if (!isNew) return { receipt, skipped: "not_new" };

  await sendPushToUser(
    userId,
    `${receipt}: ${currentText}`,
    currentDesc.slice(0, 200),
    {
      receipt,
      status_text: currentText,
      status_modified_iso: apiModifiedISO || "",
    }
  );

  try {
    await doc.ref.set(
      {
        lastNotifiedModifiedDate: apiModifiedISO || null,
        lastSnapshot: {
          status_text_en: currentText || null,
          status_desc_en: currentDesc || null,
          modifiedDate_raw: apiModifiedRaw || null,
          modifiedDate_iso: apiModifiedISO || null,
          updatedAt: FieldValue.serverTimestamp(),
        },
      },
      { merge: true }
    );
  } catch (e) {
    console.error(
      `[firestore] update failed ${doc.ref.path}: ${e?.message || e}`
    );
    return { receipt, error: "firestore_update_failed" };
  }

  return { receipt, ok: true };
}

async function scanAll() {
  const summary = {
    startedAt: new Date().toISOString(),
    docs: 0,
    processed: 0,
    skipped: 0,
    errors: 0,
    notes: [],
    finishedAt: "",
  };

  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  let snap;
  try {
    snap = await db
      .collectionGroup("items")
      .where("lastActiveAt", ">=", cutoff)
      .get();
  } catch (e) {
    summary.errors++;
    summary.notes.push(`query_error: ${e?.message || e}`);
    summary.finishedAt = new Date().toISOString();
    return summary;
  }

  summary.docs = snap.size;
  for (const d of snap.docs) {
    try {
      const res = await processCaseDoc(d);
      if (res?.ok) summary.processed++;
      else if (res?.error) summary.errors++;
      else summary.skipped++;
    } catch (e) {
      summary.errors++;
      console.error(`[process] ${d.id}:`, e?.message || e);
    }
  }
  summary.finishedAt = new Date().toISOString();
  return summary;
}

// Schedule (daily 9am CT)
export const uscisCron = onSchedule(
  {
    schedule: "0 9 * * *",
    timeZone: "America/Chicago",
    region: "us-central1",
  },
  async () => {
    console.log("[cron] start");
    if (!(await isUscisFetchEnabled())) {
      console.log("[cron] skipped: uscisFetchEnabled=false");
      return;
    }
    const result = await scanAll();
    console.log("[cron] result", JSON.stringify(result));
    console.log("[cron] end");
  }
);

// Manual trigger for cron
export const uscisCronHttp = onRequest(
  { region: "us-central1" },
  async (_req, res) => ok(res, await scanAll(), "cron scan done")
);

// ---- Worker: يُستدعى من Cloud Tasks (global rate limit) ----
export const uscisCasesWorker = onRequest(
  { region: "us-central1", timeoutSeconds: 30, memory: "256MiB" },
  async (req, res) => {
    try {
      setCors(res);
      if (req.method === "OPTIONS") {
        return res.status(204).end();
      }
      if (req.method !== "POST") {
        return res
          .status(405)
          .json({ ok: false, error: "method_not_allowed" });
      }
      const _t0 = Date.now();

      if (!(await isUscisFetchEnabled()))
        throw new DisabledError();

      let rawBody = req.body;
      if (typeof rawBody === "string") {
        try {
          rawBody = JSON.parse(rawBody);
        } catch (_) {
          rawBody = {};
        }
      }
      const { uid, receipt } = rawBody || {};
      const u = String(uid || "").trim();
      const r = String(receipt || "")
        .replace(/\s+/g, "")
        .toUpperCase();

      if (!u || !/^[A-Za-z0-9_-]{3,}$/.test(u)) {
        await metrics_incRuntime(
          {
            invalid_uid: 1,
            total_processed: 1,
            processed_fail: 1,
          },
          { last_error_at: FieldValue.serverTimestamp() }
        );
        await metrics_incMinute({
          invalid_uid: 1,
          processed_fail: 1,
        });
        await metrics_incDaily({
          invalid_uid: 1,
          processed_fail: 1,
        });
        return res
          .status(200)
          .json({ ok: false, error: "invalid_uid" });
      }

      if (!/^[A-Z0-9]{10,18}$/.test(r)) {
        await metrics_incRuntime(
          {
            invalid_receipt: 1,
            total_processed: 1,
            processed_fail: 1,
          },
          { last_error_at: FieldValue.serverTimestamp() }
        );
        await metrics_incMinute({
          invalid_receipt: 1,
          processed_fail: 1,
        });
        await metrics_incDaily({
          invalid_receipt: 1,
          processed_fail: 1,
        });
        return res
          .status(200)
          .json({ ok: false, error: "invalid_receipt" });
      }

      const bearer = await getBearerToken();

      let upstream;
      try {
        const resp = await withTimeout(
          fetch(`${USCIS_BASE}/${encodeURIComponent(r)}`, {
            method: "GET",
            headers: { Authorization: `Bearer ${bearer}` },
          }),
          FETCH_TIMEOUT_MS
        );
        if (!resp.ok) {
          const body = await resp.text().catch(() => "");
          const err = new Error(`uscis_http_${resp.status}`);
          err.status = resp.status;
          err.body = body;
          throw err;
        }
        upstream = await resp.json();
      } catch (e) {
        console.error(
          "[worker] fetch error:",
          e?.status || "",
          e?.message || e
        );
        const status = Number(e?.status || 0);
        const incs = {
          total_processed: 1,
          processed_fail: 1,
        };
        if (status === 429) incs.upstream_429 = 1;
        else if (status >= 500) incs.upstream_5xx = 1;

        await metrics_incRuntime(incs, {
          last_error_at: FieldValue.serverTimestamp(),
          last_latency_ms: Date.now() - _t0,
        });
        await metrics_incMinute(incs);
        await metrics_incDaily(incs);

        return res
          .status(200)
          .json({
            ok: false,
            error: "upstream_error",
            status: status || 502,
          });
      }

      // كتابة Firestore
      const docRef = db
        .collection("cases")
        .doc(u)
        .collection("items")
        .doc(r);
      const prevSnap = await docRef.get();
      const existing = prevSnap.exists ? prevSnap.data() : {};
      const mapped = mapUpstreamToCaseDoc(upstream, existing);

      await docRef.set(
        {
          ...mapped,
          lastCheckedAt: FieldValue.serverTimestamp(),
          lastActiveAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      // metrics: success
      const latency = Date.now() - _t0;
      await metrics_incRuntime(
        { total_processed: 1, processed_ok: 1 },
        {
          last_success_at: FieldValue.serverTimestamp(),
          last_latency_ms: latency,
        }
      );
      await metrics_incMinute({ processed_ok: 1 });
      await metrics_incDaily({ processed_ok: 1 });

      return res
        .status(200)
        .json({ ok: true, receipt: r });
    } catch (e) {
      if (e?.code === "uscis_fetch_disabled") {
        await metrics_incRuntime(
          { fetch_disabled: 1 },
          { last_error_at: FieldValue.serverTimestamp() }
        );
        await metrics_incMinute({ fetch_disabled: 1 });
        await metrics_incDaily({ fetch_disabled: 1 });
        return res
          .status(200)
          .json({ ok: false, error: "fetch_disabled" });
      }

      console.error("[worker] error:", e?.message || e);
      await metrics_incRuntime(
        {
          worker_internal: 1,
          total_processed: 1,
          processed_fail: 1,
        },
        {
          last_error_at: FieldValue.serverTimestamp(),
          last_latency_ms: Date.now() - _t0,
        }
      );
      await metrics_incMinute({
        worker_internal: 1,
        processed_fail: 1,
      });
      await metrics_incDaily({
        worker_internal: 1,
        processed_fail: 1,
      });

      return res
        .status(200)
        .json({ ok: false, error: "worker_internal" });
    }
  }
);

// ---- Public API (api.statustracker.us) ----
export const api = onRequest(
  { region: "us-central1", secrets: [INTERNAL_KEY] },
  async (req, res) => {
    try {
      setCors(res);
      if (req.method === "OPTIONS") {
        return res.status(204).end();
      }

      const path = (req.path || "/").toLowerCase();

      // ========= /ping =========
      if (req.method === "GET" && (path === "/" || path === "/ping")) {
        return ok(res, { service: "api", ts: new Date().toISOString() }, "pong");
      }

      // ========= /accesstoken =========
      if (req.method === "GET" && path === "/accesstoken") {
        const expected = await INTERNAL_KEY.value();
        const provided = req.headers["x-api-key"];
        if (provided !== expected) return reply(res, 401, false, "unauthorized");

        const snap = await db.collection("serviceTokens").doc("production").get();
        if (!snap.exists) return notFound(res, "token document not found");

        const { token, updatedAt, expiresAt } = snap.data();
        return ok(
          res,
          {
            token: token ?? null,
            updatedAt: toUnixSeconds(updatedAt),
            expiresAt: toUnixSeconds(expiresAt),
          },
          "token fetched"
        );
      }

      // ========= /sendPush =========
      // unified push API used by both NotificationService.swift & admin/debug tools
      if (req.method === "POST" && path === "/sendpush") {
        let bodyJson = req.body;
        if (typeof bodyJson === "string") {
          try { bodyJson = JSON.parse(bodyJson); } catch (_) { bodyJson = {}; }
        }
        bodyJson = (typeof bodyJson === "object" && bodyJson) ? bodyJson : {};

        const uid   = String(bodyJson.uid || "").trim();
        const token = String(bodyJson.token || "").trim();
        const title = String(bodyJson.title || "").trim();
        const body  = String(bodyJson.body || "").trim();

        if ((!uid && !token) || !title || !body) {
          return res.status(400).json({ ok: false, error: "Missing uid/token/title/body" });
        }

        const extraData = (typeof bodyJson.data === "object" && bodyJson.data) ? bodyJson.data : {};
        const type = String(bodyJson.type || extraData.type || "generic");
        const requestID = String(bodyJson.requestID || extraData.requestID || "");
        const caseReceipt = String(bodyJson.caseReceipt || extraData.caseReceipt || "");
        const statusText = String(bodyJson.statusText || extraData.statusText || "");
        const statusModifiedISO = String(bodyJson.statusModifiedISO || extraData.statusModifiedISO || "");

        // Fetch user's tokens
        let tokens = [];
        if (uid) {
          const userDoc = await db.collection("users").doc(uid).get();
          if (userDoc.exists) {
            const raw = userDoc.get("fcmToken");
            if (typeof raw === "string" && raw.trim() !== "") tokens = [raw.trim()];
            else if (Array.isArray(raw)) tokens = raw.filter(t => typeof t === "string" && t.trim() !== "");
          }
        } else if (token) {
          tokens = [token];
        }

        if (tokens.length === 0) {
          console.log(`[sendPush] no tokens for uid=${uid || "n/a"}`);
          return res.status(404).json({ ok: false, error: "no_fcm_token" });
        }

        const mergedData = {
          type,
          requestID,
          caseReceipt,
          statusText,
          statusModifiedISO,
          ...extraData,
        };

        const msg = {
          notification: { title, body },
          data: Object.fromEntries(Object.entries(mergedData).map(([k, v]) => [k, String(v ?? "")])),
          android: { priority: "high" },
          apns: {
            headers: { "apns-priority": "10" },
            payload: { aps: { sound: "default" } },
          },
        };

        let sent = 0, failed = 0, failureReasons = [];

        try {
          const resp = await getMessaging().sendEachForMulticast({
            tokens,
            notification: msg.notification,
            data: msg.data,
            android: msg.android,
            apns: msg.apns,
          });
          sent   += resp.successCount;
          failed += resp.failureCount;
          if (resp.failureCount > 0) {
            failureReasons = (resp.responses || [])
              .filter(r => !r.success)
              .map(r => r.error?.message || "unknown_error");
          }
        } catch (e) {
          console.error("[sendPush] error:", e);
          failed = tokens.length;
          failureReasons.push(e?.message || String(e));
        }

        // Log to Firestore
        try {
          const ref = db.collection("notifications").doc(uid || "unknown").collection("items").doc();
          await ref.set({
            title,
            body,
            type,
            requestID,
            caseReceipt,
            statusText,
            statusModifiedISO,
            createdAt: FieldValue.serverTimestamp(),
            read: false,
            debugSentVia: "sendPush",
          });
        } catch (e) {
          console.error("[sendPush] Firestore log failed:", e);
        }

        return res.status(200).json({
          ok: true,
          uid,
          tokensTried: tokens.length,
          sent,
          failed,
          failureReasons,
        });
      }

      // ========= Kill-switch gate =========
      if (!(await isUscisFetchEnabled())) {
        return unavailable(
          res,
          "USCIS integrations are temporarily disabled by admin.",
          { reason: "uscis_fetch_disabled" }
        );
      }

      // ========= /case =========
      if (req.method === "GET" && (path === "/case" || path.startsWith("/case"))) {
        const receipt = (req.query.receipt || "").toString().trim();
        if (!receipt) return badRequest(res, "Missing receipt");
        try {
          const bearer = await getBearerToken();
          const data = await fetchCase(receipt, bearer);
          return ok(res, { receipt, case: data }, "case fetched");
        } catch (e) {
          const status = e?.status || 503;
          console.error("[/case] upstream error:", status, e?.message || e);
          return unavailable(
            res,
            "USCIS API is temporarily unavailable.",
            { upstreamStatus: status }
          );
        }
      }

      // ========= /cases =========
      if (
        (req.method === "POST" && path.startsWith("/cases")) ||
        (req.method === "GET"  && path.startsWith("/cases"))
      ) {
        try {
          const uid = String(
            req.query.uid || (req.body && req.body.uid) || ""
          ).trim();
          if (!uid) return badRequest(res, "uid required");

          let receipts = [];
          if (req.method === "POST") {
            let body = req.body;
            if (typeof body === "string") {
              try { body = JSON.parse(body); } catch (_) { body = {}; }
            }
            body = (typeof body === "object" && body) ? body : {};
            receipts = Array.isArray(body.receipts) ? body.receipts : [];
          } else {
            const raw = (req.query.receipts || "").toString();
            receipts = raw.split(",").map((s) => s.trim()).filter(Boolean);
          }

          const MAX = 30;
          const norm = (s) => s.replace(/\s+/g, "").toUpperCase();
          receipts = Array.from(new Set(receipts.map(norm))).slice(0, MAX);
          if (receipts.length === 0)
            return badRequest(res, "Missing receipts (array or comma-separated)");

          const looksValid = (r) => /^[A-Z0-9]{10,18}$/.test(r);
          const invalid = receipts.filter((r) => !looksValid(r));
          if (invalid.length) return badRequest(res, "invalid_receipts", { invalid });

          const parent = tasksClient.queuePath(
            projectId(),
            EFFECTIVE_TASKS_LOCATION,
            EFFECTIVE_TASKS_QUEUE
          );
          const url = workerUrl();

          const saEmail =
            process.env.TASKS_INVOKER_SA ||
            (projectNumber()
              ? `${projectNumber()}-compute@developer.gserviceaccount.com`
              : undefined);

          const results = [];
          console.log("[/cases] enqueue start", {
            uid,
            count: receipts.length,
            queue: EFFECTIVE_TASKS_QUEUE,
            dedupe: true,
          });

          for (const r of receipts) {
            const payload = { uid, receipt: r };
            const bodyB64 = Buffer.from(JSON.stringify(payload)).toString("base64");

            const rawTaskId = `case_${uid}_${r}`;
            const taskId = rawTaskId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 100);

            const task = {
              httpRequest: {
                httpMethod: "POST",
                url,
                headers: { "Content-Type": "application/json" },
                body: bodyB64,
                ...(saEmail ? { oidcToken: { serviceAccountEmail: saEmail } } : {}),
              },
            };

            try {
              await tasksClient.createTask({ parent, task, taskId });
              results.push({ receipt: r, queued: true });
            } catch (e) {
              if (
                e &&
                (e.code === 6 ||
                  String(e.message || "").toLowerCase().includes("already exists"))
              ) {
                results.push({ receipt: r, queued: false, duplicate: true });
              } else {
                console.error("[enqueue] failed:", r, e?.message || e);
                results.push({ receipt: r, queued: false, error: "enqueue_failed" });
              }
            }
          }

          console.log("[/cases] enqueue done", {
            uid,
            enqueued: results.filter((r) => r.queued).length,
            failed:   results.filter((r) => !r.queued).length,
          });

          return ok(res, { uid, count: results.length, results }, "enqueued");
        } catch (e) {
          console.error("[/cases] error:", e?.message || e);
          return reply(res, 500, false, "internal_error");
        }
      }

      // fallback
      return notFound(res, "Not found");
    } catch (e) {
      console.error("[api] error:", e?.message || e);
      return reply(res, 500, false, "internal_error");
    }
  }
);