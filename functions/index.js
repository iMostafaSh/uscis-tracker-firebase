import { initializeApp } from "firebase-admin/app";
export { aiSummarizeCase } from "./aiSummarizeCase/index.js";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import fetch from "node-fetch";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onRequest } from "firebase-functions/v2/https";

initializeApp();
const db = getFirestore();

/**
 * Helpers
 */
const USCIS_BASE = "https://api-int.uscis.gov/case-status";
const DEMO_ID = "3164";

// Parse "09-05-2023 14:28:46" safely → ISO
function parseModifiedDate(str) {
  // صيغة الـ API: MM-DD-YYYY HH:mm:ss
  // بنحوّلها لـ Date دون تعقيد
  // تنبيه: ما في timezone بالمصدر، فبنستخدم UTC للمقارنة البسيطة
  const [date, time] = str.split(" ");
  if (!date || !time) return null;
  const [mm, dd, yyyy] = date.split("-").map(Number);
  const [HH, MM, SS] = time.split(":").map(Number);
  const dt = new Date(Date.UTC(yyyy, mm - 1, dd, HH, MM, SS || 0));
  return isNaN(dt.getTime()) ? null : dt.toISOString(); // نخزن ISO string
}

// استرجاع توكن Torch من Firestore
async function getTorchToken() {
  const snap = await db.collection("serviceTokens").doc("torch").get();
  const token = snap.get("token");
  if (!token) throw new Error("Torch token missing at serviceTokens/torch.token");
  return token;
}

// جلب حالة معاملة من USCIS
async function fetchCase(receipt, bearer) {
  const url = `${USCIS_BASE}/${encodeURIComponent(receipt)}`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${bearer}`,
      demo_id: DEMO_ID
    },
    timeout: 15000
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`USCIS ${res.status} for ${receipt}: ${txt}`);
  }
  return res.json();
}

// إرسال إشعار
async function sendPushToUser(userId, title, body, data = {}) {
  const userDoc = await db.collection("users").doc(userId).get();
  const token = userDoc.get("fcmToken"); // بناءً على مسارك الحالي
  if (!token) {
    console.log(`[push] no fcmToken for user ${userId}`);
    return { sent: false, reason: "missing token" };
  }

  const message = {
    token,
    notification: { title, body },
    data: Object.fromEntries(
      Object.entries(data).map(([k, v]) => [k, String(v ?? "")])
    ),
    android: { priority: "high" },
    apns: {
      headers: { "apns-priority": "10" },
      payload: { aps: { sound: "default" } }
    }
  };

  const resp = await getMessaging().send(message);
  console.log(`[push] sent to ${userId}: ${resp}`);
  return { sent: true, id: resp };
}

// معالجة case واحدة
async function processCaseDoc(doc, bearer) {
  const receipt = doc.id; // اسم الوثيقة هو receiptNumber (حسب كلامك)
  const userId = doc.get("user_id");
  if (!userId || !receipt) {
    console.log(`[skip] missing user_id/receipt on ${doc.id}`);
    return;
  }

  let json;
  try {
    json = await fetchCase(receipt, bearer);
  } catch (e) {
    console.error(`[fetchCase] ${receipt}:`, e.message);
    return;
  }

  const cs = json?.case_status;
  if (!cs) {
    console.log(`[skip] no case_status in response for ${receipt}`);
    return;
  }

  const currentText = cs.current_case_status_text_en || "";
  const currentDesc = cs.current_case_status_desc_en || "";
  const apiModifiedRaw = cs.modifiedDate || cs.submittedDate || ""; // fallback
  const apiModifiedISO = parseModifiedDate(apiModifiedRaw);

  const lastNotified = doc.get("lastNotifiedModifiedDate"); // ISO string saved سابقًا
  const isNew = apiModifiedISO && apiModifiedISO !== lastNotified;

  if (!isNew) {
    // ما في تحديث جديد (أرسلناه سابقًا)
    return;
  }

  // ابعث إشعار واحد
  const title = `${receipt}: ${currentText || "Status Updated"}`;
  const body = currentDesc?.slice(0, 200) || "Your USCIS case has a new update.";
  await sendPushToUser(userId, title, body, {
    receipt,
    status_text: currentText || "",
    status_modified_iso: apiModifiedISO || ""
  });

  // حدّث السجل
  await doc.ref.set(
    {
      lastNotifiedModifiedDate: apiModifiedISO || null,
      lastSnapshot: {
        status_text_en: currentText || null,
        status_desc_en: currentDesc || null,
        modifiedDate_raw: apiModifiedRaw || null,
        modifiedDate_iso: apiModifiedISO || null,
        updatedAt: FieldValue.serverTimestamp()
      }
    },
    { merge: true }
  );

  console.log(`[ok] ${receipt} -> notified for modifiedDate ${apiModifiedISO}`);
}

// لفّ على كل items (ببساطة)
async function scanAllItemsAndProcess() {
  const bearer = await getTorchToken();

  const itemsRef = db.collection("items");
  let last = null;
  const pageSize = 300; // للتجربة؛ زوّدها لاحقًا مع مراعاة الكوتا

  while (true) {
    let q = itemsRef.orderBy(FieldValue.documentId()).limit(pageSize);
    if (last) q = q.startAfter(last);

    const snap = await q.get();
    if (snap.empty) break;

    for (const doc of snap.docs) {
      // حافظ على بساطة التنفيذ: معالجة متسلسلة لتجنب ضرب الـ API بقوة
      // لاحقًا ممكن نعمل batching + rate limit
      // eslint-disable-next-line no-await-in-loop
      await processCaseDoc(doc, bearer);
    }

    last = snap.docs[snap.docs.length - 1].id;
    if (snap.size < pageSize) break;
  }
}

/**
 * Scheduled Cron (كل 15 دقيقة)
 * غيّر الـ schedule string من الـ Firebase Console لو بدك
 */
export const uscisCron = onSchedule(
  {
    schedule: "every 15 minutes",
    timeZone: "America/Chicago",
    region: "us-central1",
    timeoutSeconds: 540, // 9 دقائق
    memory: "512MiB"
  },
  async () => {
    console.log("[cron] start");
    await scanAllItemsAndProcess();
    console.log("[cron] done");
  }
);

/**
 * HTTP Trigger للتجربة اليدوية
 * GET https://<region>-<project>.cloudfunctions.net/uscisCronHttp
 */
export const uscisCronHttp = onRequest(
  { region: "us-central1", timeoutSeconds: 540, memory: "512MiB" },
  async (req, res) => {
    try {
      await scanAllItemsAndProcess();
      res.status(200).send("ok");
    } catch (e) {
      console.error(e);
      res.status(500).send(e.message || "error");
    }
  }
);
