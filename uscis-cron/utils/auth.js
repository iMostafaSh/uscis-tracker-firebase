// uscis-cron/utils/auth.js
import { HttpsError } from "firebase-functions/v2/https";

export function assertAdmin(ctx) {
  if (!ctx.auth) throw new HttpsError("unauthenticated", "Login required.");
  const role = (ctx.auth.token && ctx.auth.token.role) || null;
  if (role !== "admin") throw new HttpsError("permission-denied", "Admins only.");
}
