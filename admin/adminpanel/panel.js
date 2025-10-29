// uscis-tracker/admin/adminpanel/panel.js
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, onAuthStateChanged, signOut, getIdTokenResult } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import {
  getFirestore, doc, getDoc, setDoc,
  collection, collectionGroup,
  getDocs, query, where,
  orderBy, limit, startAfter, startAt,
  getCountFromServer
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// ===== Firebase =====
const firebaseConfig = {
  apiKey: "AIzaSyCWSGlw9N7GWX3yvsFwjOnWv1CcISsJwts",
  authDomain: "case-tracker-e0caa.firebaseapp.com",
  projectId: "case-tracker-e0caa",
  storageBucket: "case-tracker-e0caa.firebasestorage.app",
  messagingSenderId: "97784199921",
  appId: "1:97784199921:web:b4086df777eed0d80b8750",
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const functions = getFunctions(app, "us-central1");
const db = getFirestore(app);

// ===== Helpers =====
const $id = (id) => document.getElementById(id);
const $all = (sel) => Array.from(document.querySelectorAll(sel));

function setTextSafe(id, text) {
  const el = $id(id);
  if (!el) { console.warn(`⚠️ element #${id} not found`); return; }
  el.textContent = text;
}
function showToast(msg, type = "info") {
  let box = $id("toast");
  if (!box) {
    box = document.createElement("div");
    box.id = "toast";
    box.style.cssText = "position:fixed;inset:auto 12px 12px auto;padding:10px 12px;border-radius:8px;background:#1f2937;color:#e5e7eb;font:14px/1.3 system-ui;z-index:9999;box-shadow:0 6px 24px rgba(0,0,0,.35)";
    document.body.appendChild(box);
  }
  box.style.background = type === "error" ? "#7f1d1d" : type === "ok" ? "#065f46" : "#1f2937";
  box.textContent = msg;
  setTimeout(() => { if (box && box.parentNode) box.parentNode.removeChild(box); }, 3500);
}

// ===== Dashboard stats =====
async function refreshDashboardStats() {
  try {
    const usersCol = collection(db, "users");
    const casesCg  = collectionGroup(db, "items");

    const now = Date.now();
    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const usersCountSnap = await getCountFromServer(usersCol);
    const totalUsers = usersCountSnap.data().count || 0;

    const casesCountSnap = await getCountFromServer(casesCg);
    const totalCases = casesCountSnap.data().count || 0;

    const activeCasesQ = query(casesCg, where("archived", "==", false));
    const activeCasesSnap = await getCountFromServer(activeCasesQ);
    const activeCases = activeCasesSnap.data().count || 0;

    const recentQ = query(casesCg, where("lastActiveAt", ">=", sevenDaysAgo));
    const recentSnap = await getCountFromServer(recentQ);
    const updates7d = recentSnap.data().count || 0;

    setTextSafe("statUsers", String(totalUsers));
    setTextSafe("statCases", String(totalCases));
    setTextSafe("statActiveCases", String(activeCases));
    setTextSafe("statUpdates7d", String(updates7d));
  } catch (e) {
    console.error("[dashboard] stats error:", e);
    showToast(e.message || e.code || "Failed to load dashboard stats", "error");
  }
}

// ===== Nav =====
function initNav() {
  const items = $all(".nav-item");
  if (!items.length) return;

  const active = document.querySelector(".nav-item.active") || items[0];
  items.forEach((btn) => {
    const viewId = `view-${btn.dataset.view}`;
    const viewEl = $id(viewId);
    if (!viewEl) return;
    const isActive = btn === active;
    viewEl.classList.toggle("active", isActive);
    viewEl.toggleAttribute("hidden", !isActive);
  });

  const nav = document.querySelector(".nav");
  if (!nav) return;
  nav.addEventListener("click", (e) => {
    const btn = e.target.closest(".nav-item");
    if (!btn || btn.hasAttribute("disabled")) return;
    activateView(btn.dataset.view, /*pushHistory*/true);
    // حمّل قائمة اختيار المستخدمين عند فتح تبويب الإشعارات لأول مرة
    if (btn.dataset.view === "notifications" && !window.__ntfLoadedOnce) {
      window.__ntfLoadedOnce = true;
      if (typeof loadPickPage === "function") loadPickPage("first");
    }
  });
}

// helper: تفعيل تبويب معيّن + التعامل مع العناوين/الرابط
function activateView(viewKey, pushHistory = false) {
  const btn = document.querySelector(`.nav-item[data-view="${viewKey}"]`);
  if (!btn) return;

  // شيل Active عن الكل
  $all(".nav-item").forEach((x) => {
    x.classList.remove("active");
    const v = $id(`view-${x.dataset.view}`);
    if (v) { v.classList.remove("active"); v.setAttribute("hidden", ""); }
  });

  // فعّل المطلوب
  btn.classList.add("active");
  const view = $id(`view-${viewKey}`);
  if (view) { view.classList.add("active"); view.removeAttribute("hidden"); }
  setTextSafe("viewTitle", btn.textContent.trim());

  // حدّث الرابط إن لزم
  if (pushHistory) {
    const path = `/adminpanel/${viewKey}`;
    window.history.pushState({ view: viewKey }, "", path);
  }
}

// Deep-link on back/forward
window.addEventListener("popstate", (ev) => {
  const view = ev.state?.view || (window.location.pathname.split("/").pop() || "dashboard");
  activateView(view, /*pushHistory*/false);
});

// ===== Actions (Logout, Notifications v2) =====
function initActions() {
  // Logout
  $id("logout")?.addEventListener("click", async () => {
    try { await signOut(auth); } catch (e) { console.error(e); }
    sessionStorage.setItem("redir_login_once", "1");
    window.location.replace("/");
  });

  // ===== Notifications v2 (all/topic/users) =====
  const modeRadios = () => Array.from(document.querySelectorAll('input[name="ntf_mode"]'));
  function currentMode(){ return (modeRadios().find(x => x.checked)?.value || "all"); }
  function syncAudienceUI(){
    const m = currentMode();
    $id("ntfTopicWrap")?.classList.toggle("hide", m !== "topic");
    $id("ntfUsersWrap")?.classList.toggle("hide", m !== "users");
  }
  modeRadios().forEach(r => r.addEventListener("change", syncAudienceUI));
  syncAudienceUI();

  // topic helpers
  $id("ntfTopicUse")?.addEventListener("click", () => {
    const p = $id("ntfTopicPreset")?.value?.trim();
    if (p) $id("ntfTopicCustom").value = p;
  });

  // Users picker
  const PICK_PAGE = 20;
  let pickCursorLast = null;
  let pickStack = [];
  const picked = new Map(); // uid -> {name,email}

  function renderPicked(){
    const ul = $id("pickChosen");
    if (!ul) return;
    ul.innerHTML = "";
    for (const [uid, info] of picked.entries()){
      const li = document.createElement("li");
      li.innerHTML = `<span>${info.name || info.email || uid}</span>
                      <button class="btn" data-del="${uid}" type="button">Remove</button>`;
      ul.appendChild(li);
    }
    ul.querySelectorAll("button[data-del]").forEach(btn=>{
      btn.addEventListener("click", ()=>{
        picked.delete(btn.dataset.del);
        renderPicked();
      });
    });
  }
  $id("pickClear")?.addEventListener("click", ()=>{ picked.clear(); renderPicked(); });

  async function loadPickPage(direction="first"){
    try{
      let qBase = collection(db, "users");
      let qy = query(qBase, orderBy("joinedAt","desc"), limit(PICK_PAGE));
      if (direction==="next" && pickCursorLast){
        qy = query(qBase, orderBy("joinedAt","desc"), startAfter(pickCursorLast), limit(PICK_PAGE));
      } else if (direction==="prev"){
        const prev = pickStack.pop();
        if (prev) qy = query(qBase, orderBy("joinedAt","desc"), startAt(prev), limit(PICK_PAGE));
      }
      const snap = await getDocs(qy);
      const docs = snap.docs;
      if (direction==="next" && pickCursorLast) pickStack.push(pickCursorLast);
      pickCursorLast = docs[docs.length-1] || null;

      const kw = ($id("pickSearch")?.value || "").toLowerCase();
      const rows = kw
        ? docs.filter(d=>{
            const v=d.data();
            return (v.name||"").toLowerCase().includes(kw)
                || (v.email||"").toLowerCase().includes(kw)
                || (v.phone||"").toLowerCase().includes(kw);
          })
        : docs;

      const tbody = $id("pickTbody"); if (!tbody) return;
      tbody.innerHTML="";
      for(const d of rows){
        const v = d.data(); const uid = d.id;
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td><input type="checkbox" data-uid="${uid}" ${picked.has(uid)?"checked":""}></td>
          <td>${v.name||"—"}</td>
          <td>${v.email||"—"}</td>
          <td>${v.phone||"—"}</td>`;
        tbody.appendChild(tr);
      }
      tbody.querySelectorAll('input[type="checkbox"][data-uid]').forEach(ch=>{
        ch.addEventListener("change", ()=>{
          const uid = ch.dataset.uid;
          const v = docs.find(d=>d.id===uid)?.data() || {};
          if (ch.checked) picked.set(uid, {name:v.name, email:v.email});
          else picked.delete(uid);
          renderPicked();
        });
      });

      $id("pickPrev").disabled = pickStack.length===0;
      $id("pickNext").disabled = (docs.length < PICK_PAGE);
      $id("pickInfo").textContent = `Loaded ${rows.length} / page ${PICK_PAGE}`;
    }catch(e){
      console.error(e);
      showToast(e.message || e.code || "Failed to load users", "error");
    }
  }
  // كشفها على window عشان نستدعيها بعد التبويب
  window.loadPickPage = loadPickPage;
  $id("pickNext")?.addEventListener("click", ()=>loadPickPage("next"));
  $id("pickPrev")?.addEventListener("click", ()=>loadPickPage("prev"));
  $id("pickReload")?.addEventListener("click", ()=>{ pickStack=[]; pickCursorLast=null; loadPickPage("first"); });

  // SEND
  $id("ntfSend")?.addEventListener("click", async ()=>{
    const title = $id("ntfTitle")?.value?.trim();
    const body  = $id("ntfBody")?.value?.trim();
    if (!title || !body) { showToast("Title and Body are required", "error"); return; }

    const mode = currentMode();
    const payload = { title, body, mode };

    if (mode === "topic"){
      const topic = ($id("ntfTopicCustom")?.value || "").trim();
      if (!topic){ showToast("Choose or type a topic", "error"); return; }
      payload.topic = topic;
    } else if (mode === "users"){
      const ids = Array.from(picked.keys());
      if (!ids.length){ showToast("Select at least one user", "error"); return; }
      payload.userIds = ids;
    }

    $id("ntfMsg").textContent = "";
    try{
      const call = httpsCallable(functions, "admin_sendNotificationV2");
      const res  = await call(payload);
      $id("ntfMsg").textContent = `Sent: ${res.data?.sent || 0}, failed: ${res.data?.failed || 0}`;
      showToast("Notification queued", "ok");
    }catch(e){
      console.error(e);
      $id("ntfMsg").textContent = e.message || e.code;
      showToast(e.message || e.code || "Send failed", "error");
    }
  });
}

// ===== Utils (App Config + Users) =====
function fmtDate(v) {
  if (!v) return "—";
  try {
    if (typeof v === "number") return new Date(v * 1000).toLocaleString();
    if (typeof v === "string") return v;
    if (v.seconds) return new Date(v.seconds * 1000).toLocaleString();
  } catch(_) {}
  return String(v);
}
function pretty(obj) { return JSON.stringify(obj, null, 2); }

const APP_CONFIG_PATH = { col: "app_config", id: "ios_production" };
const locales = ["en","ar","es-419","fr","it"];
function getEl(id){ return document.getElementById(id); }
function val(id){ return (getEl(id)?.value ?? "").trim(); }
function setVal(id, v){ const el = getEl(id); if (el) el.value = (v ?? ""); }

function makeBlockedRow(version = "") {
  const wrap = document.createElement("div");
  wrap.className = "row";
  const inp = document.createElement("input");
  inp.type = "text";
  inp.placeholder = "e.g. 1.0.1";
  inp.value = version;
  const del = document.createElement("button");
  del.className = "btn";
  del.type = "button";
  del.textContent = "Remove";
  del.addEventListener("click", () => wrap.remove());
  wrap.appendChild(inp);
  wrap.appendChild(del);
  return wrap;
}
function readBlockedVersions() {
  const rows = Array.from(document.querySelectorAll("#blockedList .row input"));
  return rows.map(i => i.value.trim()).filter(Boolean);
}
function setBlockedVersions(arr = []) {
  const host = getEl("blockedList");
  host.innerHTML = "";
  (arr.length ? arr : [""]).forEach(v => host.appendChild(makeBlockedRow(v)));
}
async function loadAppConfigForm() {
  try {
    const ref = doc(db, APP_CONFIG_PATH.col, APP_CONFIG_PATH.id);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      setVal("cfgMinVersion","1.0.0");
      setVal("cfgStoreUrl","");
      setBlockedVersions([]);
      setVal("title_en","Update Required");
      setVal("msg_en","We've added important improvements and new features. Please update to continue using the app.");
      locales.forEach(l=>{ if(l!=="en"){ setVal(`title_${l.replace("-","")}`,""); setVal(`msg_${l.replace("-","")}`,""); }});
      showToast("Config document not found. Defaults loaded.", "info");
      return;
    }
    const data = snap.data() || {};
    setVal("cfgMinVersion", data.min_supported_version || "");
    setVal("cfgStoreUrl", data.store_url || "");
    setBlockedVersions(Array.isArray(data.blocked_versions) ? data.blocked_versions : []);
    const fut = data.force_update_title || {};
    setVal("title_en",    fut["en"]     || "");
    setVal("title_ar",    fut["ar"]     || "");
    setVal("title_es419", fut["es-419"] || "");
    setVal("title_fr",    fut["fr"]     || "");
    setVal("title_it",    fut["it"]     || "");
    const fum = data.force_update_message || {};
    setVal("msg_en",    fum["en"]     || "");
    setVal("msg_ar",    fum["ar"]     || "");
    setVal("msg_es419", fum["es-419"] || "");
    setVal("msg_fr",    fum["fr"]     || "");
    setVal("msg_it",    fum["it"]     || "");
    getEl("appConfigMsg").textContent = "";
  } catch(e) {
    console.error(e);
    getEl("appConfigMsg").textContent = e.message || e.code;
    showToast("Failed to load config", "error");
  }
}
function buildLocalizedObject(prefix) {
  const obj = {};
  const pairs = [
    ["en",    getEl(`${prefix}_en`)?.value?.trim()],
    ["ar",    getEl(`${prefix}_ar`)?.value?.trim()],
    ["es-419",getEl(`${prefix}_es419`)?.value?.trim()],
    ["fr",    getEl(`${prefix}_fr`)?.value?.trim()],
    ["it",    getEl(`${prefix}_it`)?.value?.trim()],
  ];
  for (const [k,v] of pairs) if (v) obj[k] = v;
  return obj;
}
async function saveAppConfigForm() {
  try {
    const payload = {
      min_supported_version: val("cfgMinVersion") || null,
      store_url: val("cfgStoreUrl") || null,
      blocked_versions: readBlockedVersions(),
      force_update_title: buildLocalizedObject("title"),
      force_update_message: buildLocalizedObject("msg"),
      updated_at: Math.floor(Date.now()/1000)
    };
    if (!payload.min_supported_version) delete payload.min_supported_version;
    if (!payload.store_url) delete payload.store_url;
    const ref = doc(db, APP_CONFIG_PATH.col, APP_CONFIG_PATH.id);
    await setDoc(ref, payload, { merge: true });
    getEl("appConfigMsg").textContent = "Saved!";
    showToast("App config saved", "ok");
  } catch(e) {
    console.error(e);
    getEl("appConfigMsg").textContent = e.message || e.code;
    showToast("Save failed", "error");
  }
}
function bindAppConfigUI_Form() {
  $id("btnAddBlocked")?.addEventListener("click", () => {
    $id("blockedList").appendChild(makeBlockedRow(""));
  });
  $id("btnAppConfigReload")?.addEventListener("click", loadAppConfigForm);
  $id("btnAppConfigSave")?.addEventListener("click", saveAppConfigForm);
}

// ===== Users listing =====
const USERS_PAGE_SIZE = 25;
let usersLastDoc = null;
let usersFirstDoc = null;
let usersStack = [];
let usersTotalShown = 0;

function renderUsers(rows) {
  const tbody = $id("usersTable")?.querySelector("tbody");
  if (!tbody) return;
  tbody.innerHTML = "";
  for (const u of rows) {
    const d = u.data();
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${d.name || "—"}</td>
      <td>${d.email || "—"}</td>
      <td>${d.platform || "—"}</td>
      <td>${d.language || "—"}</td>
      <td>${fmtDate(d.joinedAt)}</td>
      <td>${Array.isArray(d.providerIds) ? d.providerIds.join(", ") : "—"}</td>
    `;
    tbody.appendChild(tr);
  }
  $id("usersCount").textContent = `Showing ${rows.length} of page size ${USERS_PAGE_SIZE}`;
}

async function loadUsersPage(direction = "first", keyword = "") {
  try {
    let qBase = collection(db, "users");
    let qy = query(qBase, orderBy("joinedAt", "desc"), limit(USERS_PAGE_SIZE));
    if (direction === "next" && usersLastDoc) {
      qy = query(qBase, orderBy("joinedAt", "desc"), startAfter(usersLastDoc), limit(USERS_PAGE_SIZE));
    } else if (direction === "prev") {
      const prevCursor = usersStack.pop();
      if (prevCursor) {
        qy = query(qBase, orderBy("joinedAt", "desc"), startAt(prevCursor), limit(USERS_PAGE_SIZE));
      }
    }
    const snap = await getDocs(qy);
    const docs = snap.docs;

    if (direction === "next" && usersLastDoc) usersStack.push(usersLastDoc);
    usersFirstDoc = docs[0] || null;
    usersLastDoc  = docs[docs.length - 1] || null;

    let rows = docs;
    if (keyword) {
      const k = keyword.toLowerCase();
      rows = docs.filter(d => {
        const v = d.data();
        return (v.name||"").toLowerCase().includes(k)
            || (v.email||"").toLowerCase().includes(k)
            || (v.phone||"").toLowerCase().includes(k);
      });
    }
    renderUsers(rows);
    $id("btnUsersPrev").disabled = usersStack.length === 0;
    $id("btnUsersNext").disabled = docs.length < USERS_PAGE_SIZE;
  } catch(e) {
    console.error(e);
    showToast(e.message || e.code || "Failed to load users", "error");
  }
}
function bindUsersUI() {
  $id("btnUsersNext")?.addEventListener("click", () => loadUsersPage("next", $id("userSearch").value.trim()));
  $id("btnUsersPrev")?.addEventListener("click", () => loadUsersPage("prev", $id("userSearch").value.trim()));
  $id("btnUserSearch")?.addEventListener("click", () => {
    usersStack = []; usersLastDoc = null; usersFirstDoc = null; usersTotalShown = 0;
    loadUsersPage("first", $id("userSearch").value.trim());
  });
  $id("btnUserReset")?.addEventListener("click", () => {
    $id("userSearch").value = "";
    usersStack = []; usersLastDoc = null; usersFirstDoc = null; usersTotalShown = 0;
    loadUsersPage("first");
  });
}

// ===== Cases listing (collectionGroup: cases/*/items) =====
const CASES_PAGE_SIZE = 25;
let casesLastDoc = null;
let casesStack = [];
let casesCurrentOrder = { field: "lastActiveAt", dir: "desc" };
let casesCurrentFilters = { archived: "any", pinned: "any", updated: "any", q: "" };

function short(s, n=10) { s = String(s||""); return s.length>n ? s.slice(0,n)+"…" : s; }
function tdSafe(v){ return (v===true?"✔":v===false?"—":(v??"—")); }
function parseSort(value){
  const [f,d] = value.split("_");
  if (f === "lastActive") return { field: "lastActiveAt", dir: d==="asc"?"asc":"desc" };
  if (f === "date")       return { field: "date",        dir: d==="asc"?"asc":"desc" };
  return { field: "lastActiveAt", dir: "desc" };
}
function matchUpdatedFlag(docData, want){
  if (want === "any") return true;
  const has = !!(docData?.lastSnapshot?.modifiedDate_iso || docData?.lastNotifiedModifiedDate);
  return want === "yes" ? has : !has;
}
function matchSearch(docData, q){
  if (!q) return true;
  const s = q.toLowerCase();
  const pool = [
    docData?.receiptNumber, docData?.name, docData?.type,
    docData?.lastSnapshot?.status_text_en, docData?.lastSnapshot?.status_desc_en
  ].map(x => String(x||"").toLowerCase()).join(" | ");
  return pool.includes(s);
}
function renderCases(rows){
  const tbody = $id("casesTable").querySelector("tbody");
  tbody.innerHTML = "";
  for (const d of rows) {
    const data = d.data();
    const userId = d.ref.parent.parent?.parent?.id || d.ref.parent.parent?.id || "—";
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td title="${data.receiptNumber||""}">${short(data.receiptNumber, 12)}</td>
      <td>${tdSafe(data.name)}</td>
      <td>${tdSafe(data.type)}</td>
      <td title="${data?.lastSnapshot?.status_desc_en||""}">${tdSafe(data?.lastSnapshot?.status_text_en)}</td>
      <td title="${userId}">${short(userId, 8)}</td>
      <td>${fmtDate(data.date)}</td>
      <td>${fmtDate(data.lastActiveAt)}</td>
      <td>${tdSafe(data?.lastSnapshot?.modifiedDate_iso || "—")}</td>
      <td>${tdSafe(data?.lastNotifiedModifiedDate || "—")}</td>
      <td>${data.isPinned ? "✔" : "—"}</td>
      <td>${data.archived ? "✔" : "—"}</td>
    `;
    tbody.appendChild(tr);
  }
  $id("casesCount").textContent = `Showing ${rows.length} of page size ${CASES_PAGE_SIZE}`;
}
async function loadCasesPage(direction = "first") {
  try {
    const base = collectionGroup(db, "items");
    const ord = casesCurrentOrder;

    let qRef = query(base, orderBy(ord.field, ord.dir), limit(CASES_PAGE_SIZE));

    if (casesCurrentFilters.archived !== "any") {
      qRef = query(qRef, where("archived", "==", casesCurrentFilters.archived === "true"));
    }
    if (casesCurrentFilters.pinned !== "any") {
      qRef = query(qRef, where("isPinned", "==", casesCurrentFilters.pinned === "true"));
    }

    if (direction === "next" && casesLastDoc) {
      qRef = query(qRef, startAfter(casesLastDoc));
    } else if (direction === "prev") {
      const prev = casesStack.pop();
      if (prev) qRef = query(base, orderBy(ord.field, ord.dir), startAfter(prev), limit(CASES_PAGE_SIZE));
    }

    let snap = await getDocs(qRef);
    let docs = snap.docs;

    if (docs.length === 0 && ord.field === "date") {
      let altRef = query(collectionGroup(db, "items"), orderBy("lastActiveAt", ord.dir), limit(CASES_PAGE_SIZE));
      snap = await getDocs(altRef);
      docs = snap.docs;
    }

    if (direction === "next" && casesLastDoc) casesStack.push(casesLastDoc);
    casesLastDoc = docs[docs.length - 1] || null;

    const filtered = docs.filter(d =>
      matchUpdatedFlag(d.data(), casesCurrentFilters.updated) &&
      matchSearch(d.data(), casesCurrentFilters.q)
    );

    renderCases(filtered);

    $id("btnCasesPrev").disabled = casesStack.length === 0;
    $id("btnCasesNext").disabled = docs.length < CASES_PAGE_SIZE;
  } catch (e) {
    console.error(e);
    showToast(e.message || e.code || "Failed to load cases", "error");
  }
}
function debounce(fn, ms=350){ let t; return (...a)=>{ clearTimeout(t); t=setTimeout(()=>fn(...a), ms); }; }
function bindCasesUI(){
  const sSort = $id("caseSort");
  const sArchived = $id("caseArchived");
  const sPinned = $id("casePinned");
  const sUpdated = $id("caseUpdated");
  const sQ = $id("caseSearch");

  const apply = () => {
    casesCurrentOrder = parseSort(sSort?.value || "lastActive_desc");
    casesCurrentFilters = {
      archived: sArchived?.value || "any",
      pinned:   sPinned?.value   || "any",
      updated:  sUpdated?.value  || "any",
      q: (sQ?.value || "").trim().toLowerCase()
    };
    casesStack = []; casesLastDoc = null;
    loadCasesPage("first");
  };

  $id("caseApply")?.addEventListener("click", apply);
  $id("caseReset")?.addEventListener("click", () => {
    if (sSort) sSort.value = "lastActive_desc";
    if (sArchived) sArchived.value = "any";
    if (sPinned) sPinned.value = "any";
    if (sUpdated) sUpdated.value = "any";
    if (sQ) sQ.value = "";
    casesCurrentOrder = { field: "lastActiveAt", dir: "desc" };
    casesCurrentFilters = { archived:"any", pinned:"any", updated:"any", q:"" };
    casesStack = []; casesLastDoc = null;
    loadCasesPage("first");
  });

  sSort?.addEventListener("change", apply);
  sArchived?.addEventListener("change", apply);
  sPinned?.addEventListener("change", apply);
  sUpdated?.addEventListener("change", apply);
  sQ?.addEventListener("input", debounce(apply, 400));

  $id("btnCasesNext")?.addEventListener("click", () => loadCasesPage("next"));
  $id("btnCasesPrev")?.addEventListener("click", () => loadCasesPage("prev"));

  if (sSort) sSort.value = "lastActive_desc";
}

// ===== Main Guard =====
document.addEventListener("DOMContentLoaded", () => {
  onAuthStateChanged(auth, async (u) => {
    if (!u) {
      if (!sessionStorage.getItem("redir_login_once")) {
        sessionStorage.setItem("redir_login_once", "1");
        window.location.replace("/");
      }
      return;
    }
    try {
      await u.getIdToken(true);
      const t = await getIdTokenResult(u, true);
      if (t.claims.role !== "admin") {
        await signOut(auth).catch(()=>{});
        if (!sessionStorage.getItem("redir_login_once")) {
          sessionStorage.setItem("redir_login_once", "1");
          window.location.replace("/");
        }
        return;
      }

      // Admin ready
      sessionStorage.removeItem("redir_login_once");
      setTextSafe("userEmail", u.email || "admin");
      setTextSafe("viewTitle", document.querySelector(".nav-item.active")?.textContent?.trim() || "Dashboard");

      // ترتيب صحيح: فعّل الناف أولاً
      initNav();

      // Deep link أول تحميل
      const initialView = (window.location.pathname.split("/").pop() || "dashboard");
      activateView(initialView, /*pushHistory*/false);

      // Init باقي الميزات
      initActions();

      // Dashboard
      await refreshDashboardStats();
      // setInterval(refreshDashboardStats, 60_000); // لو بدك تحديث دوري

      // Forms + Lists
      bindAppConfigUI_Form();
      loadAppConfigForm();
      bindUsersUI();
      bindCasesUI();
      loadUsersPage("first");
      loadCasesPage("first");

      showToast("Admin ready", "ok");
    } catch (e) {
      console.error("Auth guard error:", e);
      showToast(`Auth error: ${e.message || e.code}`, "error");
    }
  });
});