// uscis-cron/roles/index.js
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { onCall, HttpsError } from "firebase-functions/v2/https";

if (!getApps().length) initializeApp();

export const setUserRole = onCall(
  { region: "us-central1" },
  async (req) => {
    // لازم يكون اللي بطلب Admin
    if (req.auth?.token?.role !== "admin") {
      throw new HttpsError("permission-denied", "Admins only.");
    }

    const uid  = String(req.data?.uid  || "").trim();
    const role = String(req.data?.role || "").trim();
    if (!uid || !role) {
      throw new HttpsError("invalid-argument", "uid and role are required");
    }

    await getAuth().setCustomUserClaims(uid, { role });
    return { ok: true, uid, role };
  }
);