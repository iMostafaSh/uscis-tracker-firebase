// uscis-cron/scripts/makeAdmin.mjs
import { initializeApp, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const keyPath = path.join(__dirname, "..", "keys", "admin-key.json");

const serviceAccount = JSON.parse(fs.readFileSync(keyPath, "utf8"));

initializeApp({ credential: cert(serviceAccount) });

const ADMIN_EMAIL = "mostafahsh@icloud.com"; // <-- بدّل لإيميلك على Firebase Auth

try {
  const auth = getAuth();
  const user = await auth.getUserByEmail(ADMIN_EMAIL);
  await auth.setCustomUserClaims(user.uid, { role: "admin" });
  console.log("✅ Admin claim set for:", ADMIN_EMAIL);
  console.log("ℹ️ Sign out/in in the Admin panel to refresh your token.");
  process.exit(0);
} catch (e) {
  console.error("❌ Failed:", e?.message || e);
  process.exit(1);
}
