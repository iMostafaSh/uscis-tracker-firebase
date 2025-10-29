// uscis-cron/admin/admin.js
console.log("✅ admin.js loaded (v2)");

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, getIdTokenResult,
  setPersistence, browserLocalPersistence
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";

const UI = {
  yearEl: document.getElementById("year"),
  form: document.getElementById("loginForm"),
  email: document.getElementById("email"),
  pass: document.getElementById("pass"),
  loginBtn: document.getElementById("login"),
  msg: document.getElementById("authMsg"),
};
if (UI.yearEl) UI.yearEl.textContent = new Date().getFullYear();

function showMsg(text, isError = false) {
  if (!UI.msg) return;
  UI.msg.textContent = text;
  UI.msg.style.color = isError ? "#ffd5d5" : "#a7f3d0";
}

function setLoading(v) {
  if (!UI.loginBtn) return;
  UI.loginBtn.classList.toggle("loading", v);
  UI.loginBtn.disabled = v;
}

function validateInputs() {
  const email = UI.email?.value?.trim() || "";
  const pass = UI.pass?.value || "";
  if (!email || !pass) {
    showMsg("Please enter email and password.", true);
    return null;
  }
  return { email, pass };
}

async function waitForAdminClaim(user, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await user.getIdToken(true);
    const t = await getIdTokenResult(user, true);
    if (t.claims.role === "admin") return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// ---- Firebase Web App config (apiKey مُصحّح) ----
const firebaseConfig = {
  apiKey: "AIzaSyCWSGlw9N7GWX3yvsFwjOnWv1CcISsJwts",
  authDomain: "case-tracker-e0caa.firebaseapp.com",
  projectId: "case-tracker-e0caa",
  storageBucket: "case-tracker-e0caa.firebasestorage.app",
  messagingSenderId: "97784199921",
  appId: "1:97784199921:web:b4086df777eed0d80b8750",
};

// ---- Init + Guards ----
let auth;
try {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  await setPersistence(auth, browserLocalPersistence);
  showMsg("Initializing…");
} catch (e) {
  console.error("🔥 Firebase init error:", e);
  showMsg(`Init error: ${e.message || e.code}`, true);
  throw e; // أوقف لو في مشكلة تهيئة
}

// Bind submit (Enter) + click redundantly
async function doLogin() {
  showMsg("");
  const creds = validateInputs();
  if (!creds) return;
  setLoading(true);
  try {
    const { user } = await signInWithEmailAndPassword(auth, creds.email, creds.pass);
    showMsg("Signing in…");
    const ok = await waitForAdminClaim(user, 6000);
    if (ok) {
      sessionStorage.setItem("redir_panel_once", "1");
      showMsg("Redirecting…");
      window.location.replace("/adminpanel");
    } else {
      showMsg("Not authorized (admin only).", true);
    }
  } catch (e) {
    console.error("🔥 Login error:", e);
    showMsg(e.message || e.code || "Login failed", true);
  } finally {
    setLoading(false);
  }
}

if (UI.form) {
  UI.form.addEventListener("submit", (e) => { e.preventDefault(); doLogin(); });
}
if (UI.loginBtn) {
  UI.loginBtn.addEventListener("click", (e) => { e.preventDefault(); doLogin(); });
}

// لو المستخدم داخل مسبقًا
onAuthStateChanged(auth, async (u) => {
  if (!u) {
    console.log("ℹ️ No user yet.");
    return;
  }
  try {
    showMsg("Checking access…");
    const ok = await waitForAdminClaim(u, 4000);
    if (ok && !sessionStorage.getItem("redir_panel_once")) {
      sessionStorage.setItem("redir_panel_once", "1");
      window.location.replace("/adminpanel");
    } else if (!ok) {
      showMsg("This account doesn’t have admin access.", true);
    }
  } catch (e) {
    console.error("🔥 onAuthStateChanged error:", e);
    showMsg(e.message || e.code || "Auth error", true);
  }
});
