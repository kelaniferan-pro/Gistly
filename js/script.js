// ======================================================
// Gistly - script.js
// ======================================================

// ---------- Saving data ----------
// With the server running ("node server.js") everything is saved on the server, so every
// phone and computer sees the same accounts, chats and reports.
// Without it, the site falls back to THIS browser's own storage (data stays on this device).
let serverMode = false;
const memory = {};           // backup if localStorage is blocked
const cache = {};            // server mode: what the app sees (as text)
const synced = {};           // server mode: the last copy we know the server has
const dirty = new Set();     // server mode: keys waiting to be sent
const inflight = new Set();  // server mode: keys being sent right now
const forced = new Set();    // server mode: keys being deleted
let serverVersion = 0;
let flushing = false;

// ----- Merging: if two people change the same data at the same moment, keep BOTH changes -----
const J = x => JSON.stringify(x);
const isObj = x => x && typeof x === "object" && !Array.isArray(x);
function itemKey(x) {
  if (!isObj(x)) return J(x);
  if (x.id !== undefined) return "id:" + x.id;
  if (x.phone !== undefined) return "phone:" + x.phone;
  if (x.votes !== undefined) return "answer:" + x.text; // poll answers
  return J(x);
}
function mergeLists(base, ours, theirs) {
  const b = new Map(base.map(x => [itemKey(x), x]));
  const o = new Map(ours.map(x => [itemKey(x), x]));
  const t = new Map(theirs.map(x => [itemKey(x), x]));
  const out = [];
  t.forEach((item, k) => {
    if (b.has(k) && !o.has(k) && J(item) === J(b.get(k))) return; // we removed it, they left it alone
    if (b.has(k) && o.has(k)) out.push(merge3(b.get(k), o.get(k), item));
    else out.push(item);
  });
  o.forEach((item, k) => { if (!t.has(k) && !b.has(k)) out.push(item); }); // things we added
  if (out.every(x => isObj(x) && typeof x.t === "number")) out.sort((x, y) => x.t - y.t);
  return out;
}
function merge3(base, ours, theirs) {
  if (J(ours) === J(base)) return theirs;
  if (J(theirs) === J(base)) return ours;
  if (J(ours) === J(theirs)) return ours;
  if (base == null) base = Array.isArray(ours) ? [] : isObj(ours) ? {} : base;
  if (Array.isArray(base) && Array.isArray(ours) && Array.isArray(theirs)) return mergeLists(base, ours, theirs);
  if (isObj(base) && isObj(ours) && isObj(theirs)) {
    const out = {};
    new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]).forEach(k => {
      if (k in base && !(k in ours)) { if (J(theirs[k]) !== J(base[k])) out[k] = theirs[k]; return; }
      if (k in base && !(k in theirs)) { if (J(ours[k]) !== J(base[k])) out[k] = ours[k]; return; }
      const merged = merge3(base[k], ours[k], theirs[k]);
      if (merged !== undefined) out[k] = merged;
    });
    return out;
  }
  return ours;
}

// ----- Talking to the server -----
async function pushKey(key) {
  inflight.add(key);
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      const ours = cache[key] === undefined ? null : JSON.parse(cache[key]);
      const base = synced[key] || { v: 0, value: null };
      let res;
      try {
        res = await fetch("/api/key/" + encodeURIComponent(key), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: J({ value: ours, base: base.v, force: forced.has(key) })
        });
      } catch (e) { dirty.add(key); setConnected(false); return; }

      if (res.ok) {
        const r = await res.json();
        synced[key] = { v: r.v, value: ours };
        forced.delete(key);
        return;
      }
      if (res.status === 409) { // someone else saved first: merge both changes and try again
        const cur = await res.json();
        synced[key] = { v: cur.v, value: cur.value };
        cache[key] = J(merge3(base.value, ours, cur.value));
        continue;
      }
      dirty.add(key);
      return;
    }
  } finally { inflight.delete(key); }
}

async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    while (dirty.size) {
      const key = dirty.values().next().value;
      dirty.delete(key);
      await pushKey(key);
      if (!connectedNow) break;
    }
  } finally { flushing = false; }
}

let connectedNow = true;
async function poll() {
  try {
    const res = await fetch("/api/changes?since=" + serverVersion, { cache: "no-store" });
    const data = await res.json();
    const changed = [];
    Object.entries(data.keys).forEach(([key, e]) => {
      if (dirty.has(key) || inflight.has(key)) return;        // we are sending our own change: it will merge
      if (synced[key] && synced[key].v === e.v) return;       // our own save coming back
      synced[key] = { v: e.v, value: e.value };
      cache[key] = J(e.value);
      changed.push(key);
    });
    serverVersion = data.version;
    setConnected(true);
    if (dirty.size) flush();
    if (changed.length) {
      // tell the rest of the app that data changed (same signal other tabs used to send)
      if (changed.includes("chatbot_presence")) window.dispatchEvent(new StorageEvent("storage", { key: "chatbot_presence" }));
      const others = changed.filter(k => k !== "chatbot_presence");
      if (others.length) window.dispatchEvent(new StorageEvent("storage", { key: others[0] }));
    }
  } catch (e) { setConnected(false); }
}

const syncNow = async () => { if (serverMode) await poll(); };

// Shows "connected" or "offline" on the login screen and in the admin area
function setConnected(ok) {
  connectedNow = ok;
  const text = !serverMode
    ? "Offline mode: accounts and chats stay on this device only. Start the server (node server.js) so every device and the admin see the same data."
    : ok ? "● Connected to the server. Everyone shares the same data." : "● Connection lost. Trying to reconnect…";
  const cls = "conn " + (serverMode && ok ? "ok" : "bad");
  ["conn-note", "adm-conn"].forEach(id => {
    const el = document.getElementById(id);
    if (el) { el.textContent = text; el.className = cls; }
  });
}

const store = {
  get(key, fallback) {
    if (serverMode) {
      const raw = cache[key];
      return raw === undefined || raw === "null" ? fallback : JSON.parse(raw);
    }
    try {
      const value = localStorage.getItem(key);
      return value ? JSON.parse(value) : fallback;
    } catch (e) {
      return key in memory ? memory[key] : fallback;
    }
  },
  remove(key) {
    if (serverMode) { cache[key] = "null"; forced.add(key); dirty.add(key); setTimeout(flush, 0); return; }
    try { localStorage.removeItem(key); } catch (e) {}
    delete memory[key];
  },
  // Returns true if saved, false if this browser's storage is full
  set(key, value) {
    if (serverMode) { cache[key] = J(value); dirty.add(key); setTimeout(flush, 0); return true; }
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { memory[key] = value; return false; }
  },
  // Called once when the page opens: connect to the server if there is one
  async init() {
    if (!/^https?:$/.test(location.protocol)) return setConnected(false);
    try {
      const res = await fetch("/api/changes?since=0", { cache: "no-store" });
      const data = await res.json();
      if (typeof data.version !== "number") throw new Error("not our server");
      Object.entries(data.keys).forEach(([key, e]) => { synced[key] = { v: e.v, value: e.value }; cache[key] = J(e.value); });
      serverVersion = data.version;
      serverMode = true;
      setConnected(true);
      setInterval(poll, 1000);
    } catch (e) {
      serverMode = false;
      setConnected(false);
    }
  }
};

// Who is logged in is saved per tab, so each tab can be a different account.
const session = {
  get() { try { return sessionStorage.getItem("chatbot_session"); } catch (e) { return null; } },
  set(phone) {
    try {
      if (phone) sessionStorage.setItem("chatbot_session", phone);
      else sessionStorage.removeItem("chatbot_session");
    } catch (e) {}
  }
};

// Scrambles the password (demo only). A real site must do this on a server.
async function hash(text) {
  try {
    const buffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buffer)).map(b => b.toString(16).padStart(2, "0")).join("");
  } catch (e) {
    return text;
  }
}

// ---------- Admin password ----------
// Only a fingerprint (SHA-256 hash) of the admin password is kept here, never the password itself.
const ADMIN_HASH = "5dc813418c0be485766758a190f9847f0b819b7b2c3a861eb9f6ad5e4df2063a";
const adminSession = {
  get() { try { return sessionStorage.getItem("chatbot_admin") === "1"; } catch (e) { return false; } },
  set(on) {
    try {
      if (on) sessionStorage.setItem("chatbot_admin", "1");
      else sessionStorage.removeItem("chatbot_admin");
    } catch (e) {}
  }
};

const sessionGet = key => { try { return sessionStorage.getItem(key); } catch (e) { return null; } };
const sessionSet = (key, value) => { try { sessionStorage.setItem(key, value); } catch (e) {} };

// ---------- Page elements and state ----------
const $ = id => document.getElementById(id);
const msgBox = $("auth-msg");
const list = $("messages");
const input = $("text");
const BOT_ICON = '<svg viewBox="0 0 24 24" width="22" height="22"><path fill="currentColor" d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4V6a2 2 0 0 1 2-2z"/></svg>';
const DAY = 24 * 60 * 60 * 1000; // statuses disappear after 24 hours

let me = null;        // phone number of the logged-in person
let adminMode = false; // true while the admin area is open
let loginAt = 0;       // when this tab logged in (admins can end sessions started before a time)
let active = "bot";   // open chat: "bot", a phone number, or "ch:<channel id>"
let lastFrom = null;
let botTyping = false;
let botPending = 0;
let pending = null;   // where the photo being picked is going
let pendingImg = "";
let viewer = null;    // { items, i } while the full-screen viewer is open

// ---------- Country codes ----------
const countries = [
  ["Australia", "+61"], ["Brazil", "+55"], ["Canada", "+1"], ["France", "+33"],
  ["Germany", "+49"], ["Ghana", "+233"], ["India", "+91"], ["Kenya", "+254"],
  ["Nigeria", "+234"], ["South Africa", "+27"], ["United Kingdom", "+44"], ["United States", "+1"]
];
["login-code", "signup-code", "new-code", "admin-code"].forEach(id => {
  countries.forEach(([name, code]) => {
    $(id).add(new Option(name + " (" + code + ")", code, false, name === "United States"));
  });
});

// Turns "+234" and "0803 123 4567" into "+2348031234567". Returns "" if invalid.
function makePhone(code, number) {
  const digits = number.replace(/\D/g, "").replace(/^0+/, "");
  if (digits.length < 6 || digits.length > 14) return "";
  return code + digits;
}

const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const timeText = t => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function showMsg(el, text, ok) {
  el.textContent = text;
  el.className = "msg" + (ok ? " ok" : "");
  el.hidden = false;
}

// ---------- Login and Create profile ----------
function showTab(which) {
  $("login-form").hidden = which !== "login";
  $("signup-form").hidden = which !== "signup";
  $("admin-form").hidden = which !== "admin";
  ["login", "signup", "admin"].forEach(t => $("tab-" + t).setAttribute("aria-selected", t === which));
  msgBox.hidden = true;
}
const showError = text => showMsg(msgBox, text, false);

$("tab-login").onclick = () => showTab("login");
$("tab-signup").onclick = () => showTab("signup");
$("tab-admin").onclick = () => showTab("admin");

$("signup-btn").onclick = async () => {
  const name = $("signup-name").value.trim();
  const phone = makePhone($("signup-code").value, $("signup-phone").value);
  const pass = $("signup-password").value;

  if (!name || !$("signup-phone").value.trim() || !pass) return showError("Fill in your name, phone number, and password.");
  if (!phone) return showError("Enter a valid phone number.");
  if (pass.length < 6) return showError("Use a password with at least 6 characters.");

  await syncNow(); // check against the very latest accounts
  const all = store.get("chatbot_users", []);
  if (all.some(u => u.phone === phone)) return showError("Account already exists. Log in instead.");

  all.push({ name, phone, pass: await hash(pass), joined: Date.now() });
  store.set("chatbot_users", all);
  openApp(phone, name);
};

$("login-btn").onclick = async () => {
  const phone = makePhone($("login-code").value, $("login-phone").value);
  const pass = $("login-password").value;

  if (!$("login-phone").value.trim() || !pass) return showError("Enter your phone number and password.");
  if (!phone) return showError("Enter a valid phone number.");

  await syncNow();
  const user = store.get("chatbot_users", []).find(u => u.phone === phone);
  if (!user) return showError("No account found with that number. Create a profile first.");
  if (user.pass !== await hash(pass)) return showError("Wrong password. Try again.");
  openApp(user.phone, user.name);
};

$("logout-btn").onclick = () => endSession("");

// ---------- Admin login and the admin area ----------
$("adminpw-btn").onclick = async () => {
  const password = $("adminpw-input").value.trim();
  if (!password) return showError("Enter the admin password.");
  if (!(window.crypto && crypto.subtle)) return showError("Admin login needs a secure page (https or localhost).");
  if (await hash(password) !== ADMIN_HASH) return showError("Wrong admin password.");
  $("adminpw-input").value = "";
  openAdmin();
};

function openAdmin() {
  adminMode = true;
  adminSession.set(true);
  me = null;
  closeAll();
  $("auth").hidden = true;
  $("app").hidden = true;
  $("admin-app").hidden = false;
  setAdminTab("users");
  renderAdmin();
  syncNow().then(renderAdmin); // fetch the latest users and reports right away
}

$("adm-logout").onclick = () => {
  adminMode = false;
  adminSession.set(false);
  $("admin-app").hidden = true;
  $("auth").hidden = false;
  msgBox.hidden = true;
  showTab("login");
};

function setAdminTab(tab) {
  ["users", "reports", "ai", "overview"].forEach(t => {
    $("adm-" + t).hidden = t !== tab;
    $("adm-nav-" + t).setAttribute("aria-selected", t === tab);
  });
  if (tab === "ai" && !aiLog().children.length) aiSay("bot", "Hello admin! I’m Gistly AI. I can look up users, log people out and handle reports. Type “help” to see everything I can do.");
}
$("adm-nav-users").onclick = () => setAdminTab("users");
$("adm-nav-reports").onclick = () => setAdminTab("reports");
$("adm-nav-ai").onclick = () => setAdminTab("ai");
$("adm-nav-overview").onclick = () => setAdminTab("overview");
$("adm-search").addEventListener("input", () => renderAdmin());

function renderAdmin() {
  const all = store.get("chatbot_users", []).slice().sort((a, b) => (b.joined || 0) - (a.joined || 0));
  const q = $("adm-search").value.trim().toLowerCase();
  const shown = all.filter(u => (u.name + " " + u.phone).toLowerCase().includes(q));
  const online = onlinePhones();
  $("adm-count").textContent = all.length + (all.length === 1 ? " user" : " users");

  const body = $("adm-rows");
  body.innerHTML = "";
  if (!shown.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 6;
    cell.className = "empty-cell";
    cell.textContent = all.length ? "No users match your search." : "No one has created a profile yet.";
    row.appendChild(cell);
    body.appendChild(row);
  }
  const addCell = (row, value) => { const cell = document.createElement("td"); cell.textContent = value; row.appendChild(cell); return cell; };
  shown.forEach((u, i) => {
    const row = document.createElement("tr");
    const isOn = online.includes(u.phone);
    addCell(row, i + 1);
    addCell(row, u.name);
    addCell(row, u.phone);

    const status = addCell(row, isOn ? "Online" : "Offline");
    const dot = document.createElement("span");
    dot.className = "dot-status" + (isOn ? " on" : "");
    status.prepend(dot);

    addCell(row, u.joined ? new Date(u.joined).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" }) : "—");

    const action = addCell(row, "");
    const btn = document.createElement("button");
    btn.className = "ghost small";
    btn.textContent = "Log out & remove";
    btn.title = "End " + u.name + "’s session and remove their account";
    btn.onclick = () => {
      if (!confirm("Log out " + u.name + " and remove them from the website completely? This deletes their account, chats and posts.")) return;
      removeUsers([u.phone]);
      renderAdmin();
    };
    action.appendChild(btn);
    body.appendChild(row);
  });

  // Overview numbers
  const pairs = Object.values(store.get("chatbot_msgs", {}));
  const gr = store.get("chatbot_groups", []);
  const ch = store.get("chatbot_channels", []);
  const messages = pairs.reduce((n, m) => n + m.length, 0)
    + gr.reduce((n, g) => n + g.messages.length, 0)
    + ch.reduce((n, c) => n + c.posts.length, 0);
  const stats = [
    [all.length, "Users"],
    [all.filter(u => online.includes(u.phone)).length, "Online now"],
    [reports().filter(r => r.status === "open").length, "Open reports"],
    [pairs.length, "Chats between people"],
    [gr.length, "Groups"],
    [ch.length, "Channels"],
    [messages, "Messages sent"],
    [allStatusEver(), "Active statuses"]
  ];
  const box = $("adm-stats");
  box.innerHTML = "";
  stats.forEach(([value, label]) => {
    const card = document.createElement("div");
    card.className = "stat";
    const big = document.createElement("b");
    big.textContent = value;
    const small = document.createElement("span");
    small.textContent = label;
    card.append(big, small);
    box.appendChild(card);
  });

  renderAdminReports();
}
const allStatusEver = () => store.get("chatbot_status", []).filter(s => Date.now() - s.t < DAY).length;

// ---------- Online status and forced log out ----------
const PRESENCE_MS = 25000; // someone counts as online if they pinged in the last 25 seconds

const onlinePhones = () => {
  const seen = store.get("chatbot_presence", {});
  return Object.keys(seen).filter(p => Date.now() - seen[p] < PRESENCE_MS);
};

function clearPresence(phone) {
  const seen = store.get("chatbot_presence", {});
  if (phone in seen) { delete seen[phone]; store.set("chatbot_presence", seen); }
}

// Every logged-in tab pings every 10 seconds so admins can see who is online
function heartbeat() {
  if (!me || checkKicked()) return;
  const seen = store.get("chatbot_presence", {});
  seen[me] = Date.now();
  store.set("chatbot_presence", seen);
}

// Admin action: log people out AND remove them from the website completely
function removeUsers(phones) {
  const gone = new Set(phones);
  const kicked = store.get("chatbot_kicked", {});
  const seen = store.get("chatbot_presence", {});

  // Their accounts and personal data
  const remaining = store.get("chatbot_users", []).filter(u => !gone.has(u.phone));
  store.set("chatbot_users", remaining);
  phones.forEach(p => {
    kicked[p] = Date.now();
    delete seen[p];
    ["chat_", "contacts_", "names_", "reads_", "hidden_"].forEach(prefix => store.remove(prefix + p));
  });
  store.set("chatbot_kicked", kicked);
  store.set("chatbot_presence", seen);

  // One-to-one chats
  const msgs = store.get("chatbot_msgs", {});
  Object.keys(msgs).forEach(key => { if (key.split("|").some(p => gone.has(p))) delete msgs[key]; });
  store.set("chatbot_msgs", msgs);

  // Groups: leave them, and their messages go too
  const keptGroups = store.get("chatbot_groups", []).map(g => {
    g.members = g.members.filter(p => !gone.has(p));
    g.messages = g.messages.filter(m => !gone.has(m.from));
    if (gone.has(g.owner) && g.members.length) g.owner = g.members[0];
    return g;
  }).filter(g => g.members.length > 0);
  store.set("chatbot_groups", keptGroups);

  // Channels: remove them as followers/admins, delete their posts and votes
  const keptChannels = store.get("chatbot_channels", []).map(c => {
    c.followers = c.followers.filter(p => !gone.has(p));
    c.admins = c.admins.filter(p => !gone.has(p));
    c.posts = c.posts.filter(p => !gone.has(p.from));
    c.posts.forEach(p => {
      if (p.poll) p.poll.options.forEach(o => { o.votes = o.votes.filter(v => !gone.has(v)); });
    });
    if (gone.has(c.owner)) {
      if (!c.admins.length) return null; // nobody left to run it, so the channel goes too
      c.owner = c.admins.shift();
    }
    return c;
  }).filter(Boolean);
  store.set("chatbot_channels", keptChannels);

  // Their statuses
  store.set("chatbot_status", store.get("chatbot_status", []).filter(s => !gone.has(s.from)));

  // Remove them from everyone else's contacts, saved names and privacy lists
  remaining.forEach(u => {
    store.set("contacts_" + u.phone, store.get("contacts_" + u.phone, []).filter(p => !gone.has(p)));
    store.set("hidden_" + u.phone, store.get("hidden_" + u.phone, []).filter(p => !gone.has(p)));
    const names = store.get("names_" + u.phone, {});
    const reads = store.get("reads_" + u.phone, {});
    phones.forEach(p => { delete names[p]; delete reads[p]; });
    store.set("names_" + u.phone, names);
    store.set("reads_" + u.phone, reads);
  });
}

// If an admin logged me out after I logged in, end my session
function checkKicked() {
  if (!me) return false;
  const removed = !store.get("chatbot_users", []).some(u => u.phone === me);
  if (removed || (store.get("chatbot_kicked", {})[me] || 0) > loginAt) {
    endSession("An admin logged you out and removed your account from the website.");
    return true;
  }
  return false;
}

function endSession(notice) {
  if (me) clearPresence(me);
  session.set(null);
  me = null;
  closeAll();
  $("app").hidden = true;
  $("auth").hidden = false;
  showTab("login");
  if (notice) showError(notice);
}

setInterval(() => { heartbeat(); if (adminMode) renderAdmin(); }, 10000);

$("adm-kick-all").onclick = () => {
  const everyone = store.get("chatbot_users", []).map(u => u.phone);
  if (!everyone.length) return;
  if (!confirm("Log out all " + everyone.length + " accounts and remove them from the website completely? This deletes every account, chat and post.")) return;
  removeUsers(everyone);
  renderAdmin();
};

// ---------- Reports ----------
const reports = () => store.get("chatbot_reports", []);
const reporter = r => r.fromName || profileName(r.from); // name saved with the report, even if the account is gone

const openReport = () => {
  $("rp-type").selectedIndex = 0;
  $("rp-about").value = "";
  $("rp-text").value = "";
  $("rp-msg").hidden = true;
  $("report-modal").hidden = false;
  $("rp-text").focus();
};

$("report-btn").onclick = openReport;
$("report-btn-chats").onclick = openReport;

$("rp-send").onclick = () => {
  const text = $("rp-text").value.trim();
  if (!text) return showMsg($("rp-msg"), "Type your message first.", false);
  const arr = reports();
  arr.push({ id: genId(), from: me, fromName: profileName(me), type: $("rp-type").value, about: $("rp-about").value.trim(), text, t: Date.now(), status: "open" });
  if (!store.set("chatbot_reports", arr)) return showMsg($("rp-msg"), "This browser’s storage is full.", false);
  $("rp-about").value = "";
  $("rp-text").value = "";
  showMsg($("rp-msg"), "Sent. An admin will review it. Thank you!", true);
  setTimeout(() => { $("report-modal").hidden = true; }, 1400);
};

function toggleReport(id) {
  const arr = reports();
  const r = arr.find(x => x.id === id);
  if (!r) return;
  r.status = r.status === "open" ? "resolved" : "open";
  store.set("chatbot_reports", arr);
  renderAdmin();
}

function renderAdminReports() {
  const all = reports();
  const open = all.filter(r => r.status === "open").length;
  $("adm-report-badge").hidden = !open;
  $("adm-report-badge").textContent = open;
  $("adm-report-count").textContent = open + " open · " + all.length + " total";

  const filter = $("adm-report-filter").value;
  const shown = all.map((r, i) => ({ r, n: i + 1 })).filter(x => filter === "all" || x.r.status === filter).reverse();
  const box = $("adm-report-list");
  box.innerHTML = "";
  if (!shown.length) {
    const none = document.createElement("div");
    none.className = "empty";
    none.textContent = all.length ? "No " + filter + " reports." : "No reports yet.";
    box.appendChild(none);
  }
  shown.forEach(({ r, n }) => {
    const card = document.createElement("div");
    card.className = "rep";

    const top = document.createElement("div");
    top.className = "rep-top";
    const num = document.createElement("strong");
    num.textContent = "Report #" + n;
    const type = document.createElement("span");
    type.className = "pill";
    type.textContent = r.type;
    const state = document.createElement("span");
    state.className = "pill " + r.status;
    state.textContent = r.status === "open" ? "Open" : "Resolved";
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = new Date(r.t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    top.append(num, type, state, when);

    const from = document.createElement("div");
    from.className = "meta-line";
    from.textContent = "From: " + reporter(r) + " (" + r.from + ")" + (r.about ? " · About: " + r.about : "");
    const text = document.createElement("p");
    text.textContent = r.text;

    const btn = document.createElement("button");
    btn.className = "ghost small";
    btn.textContent = r.status === "open" ? "Mark as resolved" : "Reopen";
    btn.onclick = () => toggleReport(r.id);

    card.append(top, from, text, btn);
    box.appendChild(card);
  });
}
$("adm-report-filter").addEventListener("change", renderAdminReports);

// ---------- Gistly AI: the admins' built-in assistant ----------
// It understands plain English commands and carries them out on the website.
let aiPending = null; // an action waiting for the admin to say "yes"
const aiLog = () => $("adm-ai-log");

function aiSay(side, text) {
  const row = document.createElement("div");
  row.className = "row " + side;
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  row.appendChild(bubble);
  aiLog().appendChild(row);
  aiLog().scrollTop = aiLog().scrollHeight;
}

const fmtUser = u => u.name + " (" + u.phone + ")";

// Finds users by name or phone number
function findUsers(query) {
  const q = query.toLowerCase().trim();
  const digits = query.replace(/\D/g, "");
  if (!q) return [];
  return store.get("chatbot_users", []).filter(u =>
    u.name.toLowerCase().includes(q) || (digits.length >= 4 && u.phone.replace(/\D/g, "").includes(digits))
  );
}

// Takes "please log out Ada from the website" and returns "ada"
function aiTarget(t) {
  return t.replace(/\b(please|can you|could you|log|logout|out|sign|kick|remove|delete|ban|user|account|the|from|web|website|site|find|search|look|up|for|who|is|show|me|about|named|called|tell)\b/g, " ")
    .replace(/[?!.,]/g, " ").replace(/\s+/g, " ").trim();
}

const AI_HELP = [
  "Here is what I can do:",
  "• users: list everyone",
  "• how many users",
  "• find <name or number>",
  "• who is online",
  "• log out <name or number>: ends their session and removes them from the website",
  "• log out everyone: removes every account",
  "• show reports or feedback / summarize reports",
  "• resolve report <number> / resolve all reports",
  "• overview"
].join("\n");

function aiHandle(raw) {
  const t = raw.trim().toLowerCase();
  const users = store.get("chatbot_users", []);
  const online = users.filter(u => onlinePhones().includes(u.phone));

  // An action is waiting for a yes
  if (aiPending) {
    const action = aiPending;
    aiPending = null;
    if (/^(yes|y|yeah|yep|confirm|ok|okay|sure|do it)\b/.test(t)) return action();
    return "Okay, I cancelled that.";
  }

  if (/^(hi|hello|hey)\b/.test(t)) return "Hello! Tell me what to do, or type “help”.";
  if (/\b(help|what can you do|commands)\b/.test(t)) return AI_HELP;

  // Log people out and remove them from the website
  if (/\b(log ?out|sign ?out|kick|remove|delete|ban)\b/.test(t) && !/report|feedback/.test(t)) {
    if (/\b(everyone|everybody|all|every)\b/.test(t)) {
      if (!users.length) return "There are no users yet.";
      aiPending = () => {
        removeUsers(users.map(u => u.phone));
        renderAdmin();
        return "Done. I logged out and removed all " + users.length + " accounts.";
      };
      return "This will log out and remove all " + users.length + " accounts completely (" + online.length + " online right now). Their accounts, chats and posts will be deleted. Reply “yes” to confirm.";
    }
    const target = aiTarget(t);
    if (!target) return "Who should I log out? Give me a name or phone number, for example “log out Ada”.";
    const found = findUsers(target);
    if (!found.length) return "I couldn’t find a user matching “" + target + "”.";
    if (found.length > 1) return "More than one user matches:\n" + found.map(fmtUser).join("\n") + "\nTell me which one (use the phone number).";
    const person = found[0];
    aiPending = () => {
      removeUsers([person.phone]);
      renderAdmin();
      return "Done. " + fmtUser(person) + " was logged out and removed from the website.";
    };
    return "This will log out " + fmtUser(person) + " and remove them from the website completely (account, chats and posts). Reply “yes” to confirm.";
  }

  // Resolve reports
  if (/\b(resolve|close|dismiss)\b/.test(t) && /report|feedback/.test(t)) {
    const arr = reports();
    if (/\ball\b/.test(t)) {
      const open = arr.filter(r => r.status === "open");
      if (!open.length) return "There are no open reports.";
      open.forEach(r => { r.status = "resolved"; });
      store.set("chatbot_reports", arr);
      renderAdmin();
      return "Marked " + open.length + (open.length === 1 ? " report" : " reports") + " as resolved.";
    }
    const num = t.match(/\d+/);
    if (!num) return "Which report? Say “resolve report 2” or “resolve all reports”.";
    const r = arr[Number(num[0]) - 1];
    if (!r) return "I can’t find report #" + num[0] + ".";
    r.status = "resolved";
    store.set("chatbot_reports", arr);
    renderAdmin();
    return "Report #" + num[0] + " is resolved.";
  }

  // Show or summarize reports and feedback
  if (/report|feedback/.test(t)) {
    const arr = reports();
    const open = arr.filter(r => r.status === "open");
    if (/summar|how many|count|breakdown/.test(t)) {
      if (!open.length) return "There are no open reports (" + arr.length + " total).";
      const byType = {};
      open.forEach(r => { byType[r.type] = (byType[r.type] || 0) + 1; });
      return open.length + (open.length === 1 ? " open report" : " open reports") + " (" + arr.length + " total):\n" + Object.entries(byType).map(([k, v]) => "• " + k + ": " + v).join("\n");
    }
    const wantAll = /\ball\b/.test(t);
    const list = arr.map((r, i) => ({ r, n: i + 1 })).filter(x => wantAll || x.r.status === "open");
    if (!list.length) return wantAll ? "There are no reports yet." : "There are no open reports.";
    const lines = list.slice(-8).reverse().map(x =>
      "#" + x.n + " · " + x.r.type + " · " + reporter(x.r) + ": " + x.r.text.slice(0, 80) + (x.r.text.length > 80 ? "…" : ""));
    return list.length + (wantAll ? (list.length === 1 ? " report" : " reports") : (list.length === 1 ? " open report" : " open reports")) + ":\n" + lines.join("\n") +
      (list.length > 8 ? "\n…and " + (list.length - 8) + " more. Open the Reports tab to see them all." : "");
  }

  if (/\bonline\b|active now/.test(t)) {
    return online.length ? online.length + " online:\n" + online.map(fmtUser).join("\n") : "No one is online right now.";
  }

  if (/how many (users|people|accounts)|number of users|user count/.test(t)) {
    return "There are " + users.length + " users (" + online.length + " online now).";
  }

  if (/overview|stats|statistics|summary|how is the (web|site)/.test(t)) {
    const openReports = reports().filter(r => r.status === "open").length;
    return "Users: " + users.length + "\nOnline now: " + online.length + "\nOpen reports: " + openReports +
      "\nGroups: " + store.get("chatbot_groups", []).length + "\nChannels: " + store.get("chatbot_channels", []).length;
  }

  if (/\b(find|search|look ?up|who is|tell me about)\b/.test(t)) {
    const target = aiTarget(t);
    if (!target) return "Who should I look for? Give me a name or phone number.";
    const found = findUsers(target);
    return found.length ? found.length + " found:\n" + found.map(u => fmtUser(u) + (onlinePhones().includes(u.phone) ? " · online" : "")).join("\n") : "I couldn’t find a user matching “" + target + "”.";
  }

  if (/\busers\b|\bpeople\b|\beveryone\b/.test(t)) {
    if (!users.length) return "No one has created a profile yet.";
    return users.length + " users:\n" + users.slice(0, 20).map(fmtUser).join("\n") + (users.length > 20 ? "\n…and " + (users.length - 20) + " more." : "");
  }

  return "I didn’t understand that. Type “help” to see what I can do.";
}

function aiSend(text) {
  const message = text.trim();
  if (!message) return;
  aiSay("user", message);
  aiSay("bot", aiHandle(message));
}
$("adm-ai-send").onclick = () => { aiSend($("adm-ai-input").value); $("adm-ai-input").value = ""; };
$("adm-ai-input").addEventListener("keydown", e => { if (e.key === "Enter") $("adm-ai-send").click(); });
["Show reports", "Who is online?", "Overview", "Log out everyone", "Help"].forEach(label => {
  const chip = document.createElement("button");
  chip.textContent = label;
  chip.onclick = () => aiSend(label);
  $("adm-ai-chips").appendChild(chip);
});

// ---------- Reading data ----------
const users = () => store.get("chatbot_users", []);
// Names: the name YOU gave a contact is what you see. Without one you see the phone number.
const profileName = phone => { const u = users().find(x => x.phone === phone); return u ? u.name : phone; };
const savedNames = () => store.get("names_" + me, {});
const nameOf = phone => {
  if (phone === me) return profileName(phone);
  const saved = savedNames()[phone];
  if (saved) return saved;
  // contacts added before names existed keep their profile name
  return store.get("contacts_" + me, []).includes(phone) ? profileName(phone) : phone;
};
// For senders inside groups and channels who may not be saved: "~Profile name"
const publicName = phone => (phone === me ? profileName(phone) : savedNames()[phone] || "~" + profileName(phone));
const withNumber = phone => {
  const n = nameOf(phone);
  if (n !== phone) return n + " (" + phone + ")";
  return profileName(phone) === phone ? phone : "~" + profileName(phone) + " (" + phone + ")";
};
const pairKey = (a, b) => [a, b].sort().join("|");   // one key per pair of people
const allMsgs = () => store.get("chatbot_msgs", {});
const msgsWith = other => allMsgs()[pairKey(me, other)] || [];
const readsOf = phone => store.get("reads_" + phone, {}); // when each person last read each chat
const botHistory = () => store.get("chat_" + me, []);
const isOpen = () => matchMedia("(min-width: 800px)").matches || $("app").classList.contains("show-chat");
const isChannel = id => id.startsWith("ch:");
const channels = () => store.get("chatbot_channels", []);
const channelOf = id => channels().find(c => "ch:" + c.id === id);
const canPost = c => c.owner === me || c.admins.includes(me);
const MAX_GROUP = 20; // most people in a group, including you
const isGroup = id => id.startsWith("gr:");
const groups = () => store.get("chatbot_groups", []);
const groupOf = id => groups().find(g => "gr:" + g.id === id);

// Everyone a person added, plus anyone who has texted them
function contactsOf(phone) {
  const found = new Set(store.get("contacts_" + phone, []));
  Object.keys(allMsgs()).forEach(key => {
    const [a, b] = key.split("|");
    if (a === phone) found.add(b);
    if (b === phone) found.add(a);
  });
  found.delete(phone); // your "message yourself" chat is not a contact
  return [...found];
}
const contactList = () => contactsOf(me);

function title(id) {
  if (id === "bot") return "Chatbot";
  if (id === me) return "You";
  if (isChannel(id)) { const c = channelOf(id); return c ? c.name : "Channel"; }
  if (isGroup(id)) { const g = groupOf(id); return g ? g.name : "Group"; }
  return nameOf(id);
}

// A chat as a simple list. side "user" = right, "bot" = left
function thread(id) {
  if (id === "bot") {
    return botHistory().map(m => ({
      side: m.from, from: m.from, text: m.text, t: m.t,
      ticks: m.from === "user", read: !(m.from === "user" && m.t === botPending)
    }));
  }
  if (isChannel(id)) {
    const c = channelOf(id);
    return c ? c.posts.map(p => ({
      side: p.from === me ? "user" : "bot", from: p.from, text: p.text, img: p.img, t: p.t,
      poll: p.poll, pid: p.id, who: p.from === me ? "" : publicName(p.from), ticks: false
    })) : [];
  }
  if (isGroup(id)) {
    const g = groupOf(id);
    // A message gets blue ticks when every other member has read it
    return g ? g.messages.map(m => ({
      side: m.from === me ? "user" : "bot", from: m.from, text: m.text, img: m.img, t: m.t,
      who: m.from === me ? "" : publicName(m.from), ticks: m.from === me,
      read: g.members.filter(p => p !== m.from).every(p => (readsOf(p)[id] || 0) >= m.t)
    })) : [];
  }
  const theirRead = readsOf(id)[me] || 0;
  return msgsWith(id).map(m => ({
    side: m.from === me ? "user" : "bot", from: m.from, text: m.text, img: m.img, t: m.t,
    ticks: m.from === me, read: id === me || m.t <= theirRead
  }));
}

function unread(id) {
  const lastRead = readsOf(me)[id] || 0;
  const msgs = isGroup(id) ? (groupOf(id) || { messages: [] }).messages : msgsWith(id);
  return msgs.filter(m => m.from !== me && m.t > lastRead).length;
}

// Marks the open chat as read (this turns the sender's ticks blue)
function markRead() {
  if (!me || active === "bot" || isChannel(active) || !isOpen()) return;
  let incoming;
  if (isGroup(active)) {
    const g = groupOf(active);
    if (!g || !g.members.includes(me)) return;
    incoming = g.messages.filter(m => m.from !== me);
  } else {
    incoming = msgsWith(active).filter(m => m.from !== me);
  }
  if (!incoming.length) return;
  const latest = incoming[incoming.length - 1].t;
  const reads = readsOf(me);
  if ((reads[active] || 0) < latest) {
    reads[active] = latest;
    store.set("reads_" + me, reads);
  }
}

// ---------- Drawing: avatars, chat list, conversation ----------
function setAvatar(el, id) {
  el.className = "avatar" + (id === "bot" ? " bot" : isChannel(id) ? " chan" : isGroup(id) ? " grp" : "");
  if (id === "bot") el.innerHTML = BOT_ICON;
  else el.textContent = (id === me ? nameOf(me) : title(id)).charAt(0).toUpperCase();
}

function renderList() {
  const q = $("search").value.trim().toLowerCase();
  const botLast = botHistory().slice(-1)[0];
  const items = [{ id: "bot", name: "Chatbot", last: botLast, prefix: botLast && botLast.from === "user" ? "You: " : "", unread: 0 }];

  // Message yourself
  const selfMsgs = msgsWith(me);
  items.push({ id: me, name: "You (Message yourself)", last: selfMsgs[selfMsgs.length - 1], prefix: "", unread: 0, empty: "Message yourself" });

  contactList().forEach(p => {
    const m = msgsWith(p);
    const last = m[m.length - 1];
    items.push({ id: p, name: nameOf(p), last, prefix: last && last.from === me ? "You: " : "", unread: unread(p) });
  });

  groups().filter(g => g.members.includes(me)).forEach(g => {
    const last = g.messages[g.messages.length - 1];
    items.push({
      id: "gr:" + g.id, name: g.name, last, t: g.t, unread: unread("gr:" + g.id), empty: "Group created",
      prefix: last ? (last.from === me ? "You: " : publicName(last.from) + ": ") : ""
    });
  });

  const stamp = i => (i.last ? i.last.t : i.t || 0);
  items.sort((a, b) => stamp(b) - stamp(a));

  const ul = $("chat-list");
  ul.innerHTML = "";
  items.filter(i => (i.name + " " + i.id).toLowerCase().includes(q)).forEach(i => {
    const li = document.createElement("li");
    li.className = "chat-item" + (i.id === active ? " active" : "");
    li.tabIndex = 0;
    li.innerHTML =
      '<div></div><div class="grow">' +
      '<div class="top"><span class="name"></span><span class="time-s"></span></div>' +
      '<div class="top"><span class="preview"></span></div></div>';
    setAvatar(li.firstChild, i.id);
    li.querySelector(".name").textContent = i.name;
    li.querySelector(".time-s").textContent = i.last ? timeText(i.last.t) : "";
    li.querySelector(".preview").textContent = i.last
      ? i.prefix + (i.last.text || "📷 Photo")
      : i.empty || "Tap to start chatting";
    if (i.unread > 0) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = i.unread;
      li.querySelectorAll(".top")[1].appendChild(badge);
    }
    li.onclick = () => openChatWith(i.id);
    li.onkeydown = e => { if (e.key === "Enter") openChatWith(i.id); };
    ul.appendChild(li);
  });
}

function renderConversation() {
  // If I left the group that was open, go back to the bot chat
  if (isGroup(active)) {
    const g0 = groupOf(active);
    if (!g0 || !g0.members.includes(me)) active = "bot";
  }
  if (active !== "bot" && active !== me && !isChannel(active) && !isGroup(active) && !users().some(u => u.phone === active)) active = "bot";
  if (isChannel(active) && !channelOf(active)) active = "bot";
  const c = isChannel(active) ? channelOf(active) : null;
  const g = isGroup(active) ? groupOf(active) : null;
  $("chat-name").textContent = title(active);
  setAvatar($("chat-avatar"), active);

  let status;
  if (active === "bot") status = botTyping ? "typing…" : "online";
  else if (c) {
    const n = c.followers.length;
    status = n + (n === 1 ? " follower" : " followers") + (c.owner === me ? " · Owner" : c.admins.includes(me) ? " · Admin" : "");
  } else if (g) status = g.members.map(p => (p === me ? "You" : publicName(p))).join(", ");
  else if (active === me) status = "Message yourself";
  else status = active;
  $("status").textContent = status;

  const readOnly = !!c && !canPost(c);
  $("admin-btn").hidden = !(c || g);
  $("contact-btn").hidden = !(!c && !g && active !== "bot" && active !== me);
  $("composer").hidden = readOnly;
  $("channel-note").hidden = !readOnly;
  $("attach-btn").hidden = active === "bot";
  $("poll-btn").hidden = !(c && canPost(c));

  list.innerHTML = '<div class="chip">Today</div>';
  lastFrom = null;
  thread(active).forEach(m => addBubble(m));
}

// Draws one bubble (text and/or photo)
function addBubble(m) {
  const row = document.createElement("div");
  row.className = "row " + m.side;

  const bubble = document.createElement("div");
  bubble.className = "bubble" + (lastFrom !== m.side ? " tail" : "") + (m.img ? " has-img" : "") + (m.poll ? " has-poll" : "");
  lastFrom = m.side;

  if (m.who) {
    const who = document.createElement("div");
    who.className = "who";
    who.textContent = m.who;
    bubble.appendChild(who);
  }
  if (m.poll) bubble.appendChild(buildPoll(m));
  if (m.img) {
    const pic = new Image();
    pic.className = "msg-img";
    pic.alt = "Photo";
    pic.src = m.img;
    pic.onload = () => { list.scrollTop = list.scrollHeight; };
    pic.onclick = () => openViewer([{ img: m.img, caption: m.text, from: m.from, t: m.t }], 0);
    bubble.appendChild(pic);
  }
  if (m.text) {
    const words = document.createElement("span");
    words.textContent = m.text;
    bubble.appendChild(words);
  }

  const meta = document.createElement("span");
  meta.className = "meta";
  meta.textContent = timeText(m.t);
  if (m.ticks) {
    const ticks = document.createElement("span");
    ticks.className = "ticks" + (m.read ? " read" : "");
    ticks.textContent = "✓✓";
    meta.appendChild(ticks);
  }
  bubble.appendChild(meta);

  row.appendChild(bubble);
  list.appendChild(row);
  list.scrollTop = list.scrollHeight;
}

function render() {
  if (!me) return;
  markRead();
  renderList();
  renderConversation();
  renderUpdates();
}

function openChatWith(id) {
  active = id;
  $("app").classList.add("show-chat"); // on phones, switch to the conversation
  render();
  if (!$("composer").hidden) input.focus();
}

function openApp(phone, name, resumed) {
  me = phone;
  session.set(phone);
  loginAt = resumed ? Number(sessionGet("chatbot_login_at")) || 0 : Date.now();
  sessionSet("chatbot_login_at", String(loginAt));
  if (checkKicked()) return;
  heartbeat();
  active = "bot";
  closeAll();
  $("auth").hidden = true;
  $("app").hidden = false;
  $("app").classList.remove("show-chat"); // on phones, start at the chat list
  $("new-chat").hidden = true;
  setSideTab("chats");
  $("my-avatar").textContent = name.charAt(0).toUpperCase();
  $("my-name").textContent = name;
  $("my-phone").textContent = phone;

  if (!botHistory().length) {
    pushBot(phone, { from: "bot", text: "Hi " + name + "! Send me a message to get started.", t: Date.now() });
  }
  render();
}

// ---------- Sending messages ----------
const replies = [
  "This is a placeholder reply. Real answers are coming soon.",
  "Thanks for your message. I’m still learning how to respond.",
  "Interesting! Tell me more.",
  "I’m a demo bot for now, but I’m listening.",
  "Got it. A smarter reply will go here later."
];

function pushBot(phone, message) {
  const key = "chat_" + phone;
  const history = store.get(key, []);
  history.push(message);
  store.set(key, history);
}

function sendMessage(other, text, img) {
  const all = allMsgs();
  const key = pairKey(me, other);
  (all[key] = all[key] || []).push({ from: me, text, img: img || "", t: Date.now() });
  return store.set("chatbot_msgs", all);
}

function postToChannel(id, text, img) {
  const arr = channels();
  const c = arr.find(x => "ch:" + x.id === id);
  if (!c || !canPost(c)) return false;
  c.posts.push({ from: me, text, img: img || "", t: Date.now() });
  return store.set("chatbot_channels", arr);
}

function send() {
  const text = input.value.trim();
  if (!text || !me) return;
  input.value = "";
  const phone = me;

  if (active === "bot") {
    const mine = { from: "user", text, t: Date.now() };
    pushBot(phone, mine);
    botPending = mine.t;
    botTyping = true;
    render();
    // After a short pause the bot replies (replace this for a real bot)
    setTimeout(() => {
      botPending = 0;
      botTyping = false;
      pushBot(phone, { from: "bot", text: replies[Math.floor(Math.random() * replies.length)], t: Date.now() });
      if (me === phone) render();
    }, 1100);
    return;
  }

  if (isChannel(active)) postToChannel(active, text, "");
  else if (isGroup(active)) sendToGroup(active, text, "");
  else sendMessage(active, text, "");
  render();
}

$("send-btn").onclick = send;
input.addEventListener("keydown", e => { if (e.key === "Enter") send(); });

// ---------- Photos: take or choose, shrink, preview, send ----------
// Photos are shrunk first so they fit in the browser's small storage.
function compress(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, 720 / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.65));
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function pickPhoto(target) {
  pending = target;
  $("source-sheet").hidden = false;
}

$("attach-btn").onclick = () => pickPhoto({ type: isChannel(active) ? "channel" : "chat", id: active });
$("add-status-btn").onclick = e => { e.stopPropagation(); pickPhoto({ type: "status" }); };
$("src-camera").onclick = () => { $("source-sheet").hidden = true; $("cam-input").click(); };
$("src-gallery").onclick = () => { $("source-sheet").hidden = true; $("file-input").click(); };

["cam-input", "file-input"].forEach(id => {
  $(id).addEventListener("change", async e => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file || !pending) return;
    try { pendingImg = await compress(file); }
    catch (err) { return alert("Could not read that photo."); }
    $("photo-preview").src = pendingImg;
    $("photo-caption").value = "";
    $("photo-send").textContent = pending.type === "status" ? "Post status" : "Send";
    $("photo-modal").hidden = false;
  });
});

$("photo-send").onclick = () => {
  const caption = $("photo-caption").value.trim();
  let ok;
  if (pending.type === "status") ok = addStatus(pendingImg, caption);
  else if (pending.type === "channel") ok = postToChannel(pending.id, caption, pendingImg);
  else if (isGroup(pending.id)) ok = sendToGroup(pending.id, caption, pendingImg);
  else ok = sendMessage(pending.id, caption, pendingImg);
  if (!ok) return alert("This browser’s storage is full, so the photo could not be sent.");
  $("photo-modal").hidden = true;
  pendingImg = "";
  render();
};
$("photo-caption").addEventListener("keydown", e => { if (e.key === "Enter") $("photo-send").click(); });

// ---------- Status ----------
const allStatus = () => store.get("chatbot_status", []).filter(s => Date.now() - s.t < DAY);

function addStatus(img, caption) {
  const arr = allStatus();
  arr.push({ id: genId(), from: me, img, caption, t: Date.now() });
  return store.set("chatbot_status", arr);
}

// Statuses I'm allowed to see: posted by someone who has my number
// in their contacts, and who hasn't hidden their status from me.
function visibleStatus() {
  const groups = {};
  allStatus().forEach(s => {
    if (s.from === me) return;
    if (!contactsOf(s.from).includes(me)) return;
    if (store.get("hidden_" + s.from, []).includes(me)) return;
    (groups[s.from] = groups[s.from] || []).push(s);
  });
  return Object.entries(groups)
    .map(([from, items]) => ({ from, items }))
    .sort((a, b) => b.items[b.items.length - 1].t - a.items[a.items.length - 1].t);
}

// ---------- Channels ----------
$("new-channel-btn").onclick = () => {
  $("ch-name").value = "";
  $("ch-desc").value = "";
  $("ch-msg").hidden = true;
  $("channel-modal").hidden = false;
  $("ch-name").focus();
};

$("ch-create").onclick = () => {
  const name = $("ch-name").value.trim();
  if (!name) return showMsg($("ch-msg"), "Give your channel a name.", false);
  const arr = channels();
  const c = { id: genId(), name, desc: $("ch-desc").value.trim(), owner: me, admins: [], followers: [me], posts: [], t: Date.now() };
  arr.push(c);
  store.set("chatbot_channels", arr);
  $("channel-modal").hidden = true;
  openChatWith("ch:" + c.id);
};

function follow(id) {
  const arr = channels();
  const c = arr.find(x => x.id === id);
  if (c && !c.followers.includes(me)) { c.followers.push(me); store.set("chatbot_channels", arr); }
  openChatWith("ch:" + id);
}

// Owner adds admins (admins can post in the channel)
function renderAdmins() {
  const c = channelOf(active);
  const ul = $("admin-list");
  ul.innerHTML = "";
  if (!c) return;
  [c.owner, ...c.admins].forEach(p => {
    const li = document.createElement("li");
    li.textContent = withNumber(p) + " · " + (p === c.owner ? "Owner" : "Admin");
    ul.appendChild(li);
  });
}

// Channel info pop-up. Everyone can read it; only the owner sees the edit boxes.
$("admin-btn").onclick = () => {
  if (isGroup(active)) return openGroupInfo();
  const c = isChannel(active) ? channelOf(active) : null;
  if (!c) return;
  const owner = c.owner === me;
  $("info-name").textContent = c.name;
  $("info-desc").textContent = c.desc || "No description";
  $("info-name-input").value = c.name;
  $("info-desc-input").value = c.desc;
  $("info-view").hidden = owner;
  $("info-edit").hidden = !owner;
  $("admin-add-box").hidden = !owner;
  $("info-note").hidden = owner;
  $("info-msg").hidden = true;
  $("admin-msg").hidden = true;
  $("admin-phone").value = "";
  renderAdmins();
  $("admin-modal").hidden = false;
};

// Only the owner can change the name (admins cannot)
$("info-save").onclick = () => {
  const out = $("info-msg");
  const arr = channels();
  const c = arr.find(x => "ch:" + x.id === active);
  if (!c || c.owner !== me) return showMsg(out, "Only the channel owner can change the name.", false);
  const name = $("info-name-input").value.trim();
  if (!name) return showMsg(out, "The channel needs a name.", false);
  c.name = name;
  c.desc = $("info-desc-input").value.trim();
  store.set("chatbot_channels", arr);
  showMsg(out, "Saved.", true);
  render();
};

$("admin-add").onclick = () => {
  const out = $("admin-msg");
  const phone = makePhone($("admin-code").value, $("admin-phone").value);
  const arr = channels();
  const c = arr.find(x => "ch:" + x.id === active);

  if (!c || c.owner !== me) return showMsg(out, "Only the channel owner can add admins.", false);
  if (!phone) return showMsg(out, "Enter a valid phone number.", false);
  if (phone === c.owner) return showMsg(out, "That’s you. You’re already the owner.", false);
  if (c.admins.includes(phone)) return showMsg(out, "That person is already an admin.", false);
  if (!users().some(u => u.phone === phone)) return showMsg(out, "No Gistly account with that number.", false);

  c.admins.push(phone);
  if (!c.followers.includes(phone)) c.followers.push(phone);
  store.set("chatbot_channels", arr);
  $("admin-phone").value = "";
  showMsg(out, publicName(phone) + " is now an admin.", true);
  renderAdmins();
  render();
};

// ---------- Polls (pin button: owner and admins create, everyone votes once) ----------
const MAX_ANSWERS = 20;
const pollRows = () => [...$("poll-options").querySelectorAll("input")];

function refreshPoll() {
  const rows = pollRows();
  rows.forEach((input, i) => {
    input.placeholder = "Answer " + (i + 1);
    input.parentNode.querySelector("button").hidden = rows.length <= 2; // keep at least 2 answers
  });
  const full = rows.length >= MAX_ANSWERS;
  $("poll-count").textContent = rows.length + "/" + MAX_ANSWERS;
  $("poll-add").disabled = full;
  $("poll-add").textContent = full ? "Limit reached (20 answers)" : "+ Add answer";
}

function addPollRow() {
  if (pollRows().length >= MAX_ANSWERS) return;
  const row = document.createElement("div");
  row.className = "poll-opt";
  const field = document.createElement("input");
  field.type = "text";
  field.maxLength = 60;
  field.autocomplete = "off";
  const remove = document.createElement("button");
  remove.className = "icon-btn";
  remove.setAttribute("aria-label", "Remove answer");
  remove.textContent = "✕";
  remove.onclick = () => { if (pollRows().length > 2) { row.remove(); refreshPoll(); } };
  row.append(field, remove);
  $("poll-options").appendChild(row);
  refreshPoll();
}

$("poll-btn").onclick = () => {
  if (!isChannel(active)) return;
  $("poll-question").value = "";
  $("poll-options").innerHTML = "";
  $("poll-msg").hidden = true;
  addPollRow();
  addPollRow();
  $("poll-modal").hidden = false;
  $("poll-question").focus();
};
$("poll-add").onclick = addPollRow;

$("poll-ok").onclick = () => {
  const out = $("poll-msg");
  const question = $("poll-question").value.trim();
  const answers = pollRows().map(i => i.value.trim()).filter(Boolean);

  if (!question) return showMsg(out, "Type your question.", false);
  if (answers.length < 2) return showMsg(out, "Add at least 2 answers.", false);
  if (answers.length > MAX_ANSWERS) return showMsg(out, "A poll can have 20 answers at most.", false);
  if (new Set(answers.map(a => a.toLowerCase())).size !== answers.length) return showMsg(out, "Each answer must be different.", false);

  const arr = channels();
  const c = arr.find(x => "ch:" + x.id === active);
  if (!c || !canPost(c)) return showMsg(out, "Only the owner and admins can create polls.", false);

  c.posts.push({
    id: genId(), from: me, text: "", img: "", t: Date.now(),
    poll: { question, options: answers.map(text => ({ text, votes: [] })) }
  });
  if (!store.set("chatbot_channels", arr)) return showMsg(out, "This browser’s storage is full.", false);
  $("poll-modal").hidden = true;
  render();
};

// One vote per person: after voting, the buttons lock
function votePoll(pid, index) {
  const arr = channels();
  const c = arr.find(x => "ch:" + x.id === active);
  if (!c || !c.followers.includes(me)) return;
  const post = c.posts.find(p => p.id === pid);
  if (!post || !post.poll) return;
  if (post.poll.options.some(o => o.votes.includes(me))) return;
  post.poll.options[index].votes.push(me);
  store.set("chatbot_channels", arr);
  render();
}

function buildPoll(m) {
  const box = document.createElement("div");
  box.className = "poll";
  const question = document.createElement("div");
  question.className = "poll-q";
  question.textContent = m.poll.question;
  box.appendChild(question);

  const total = m.poll.options.reduce((sum, o) => sum + o.votes.length, 0);
  const voted = m.poll.options.some(o => o.votes.includes(me));

  m.poll.options.forEach((o, i) => {
    const mine = o.votes.includes(me);
    const btn = document.createElement("button");
    btn.className = "poll-choice" + (mine ? " mine" : "");
    btn.disabled = voted;
    const bar = document.createElement("span");
    bar.className = "poll-bar";
    bar.style.width = (total ? Math.round(o.votes.length / total * 100) : 0) + "%";
    const text = document.createElement("span");
    text.className = "poll-text";
    text.textContent = (mine ? "✓ " : "") + o.text;
    const num = document.createElement("span");
    num.className = "poll-num";
    num.textContent = o.votes.length;
    btn.append(bar, text, num);
    btn.onclick = () => votePoll(m.pid, i);
    box.appendChild(btn);
  });

  const foot = document.createElement("div");
  foot.className = "poll-foot";
  foot.textContent = total + (total === 1 ? " vote" : " votes") + (voted ? " · You voted" : " · Tap one answer to vote");
  box.appendChild(foot);
  return box;
}

// ---------- Groups (people from your chats only, 20 max including you) ----------
function sendToGroup(id, text, img) {
  const arr = groups();
  const g = arr.find(x => "gr:" + x.id === id);
  if (!g || !g.members.includes(me)) return false;
  g.messages.push({ from: me, text, img: img || "", t: Date.now() });
  return store.set("chatbot_groups", arr);
}

// A list of tick-boxes. "room" = how many more people can still be picked.
function buildPicker(box, people, room, onChange) {
  box.innerHTML = "";
  if (!people.length) {
    box.innerHTML = '<div class="empty">No one to add. Add people to your chats first with the + button.</div>';
    onChange(0);
    return;
  }
  const update = () => {
    const boxes = [...box.querySelectorAll("input")];
    const n = boxes.filter(i => i.checked).length;
    boxes.forEach(i => { i.disabled = !i.checked && n >= room; }); // stop at the limit
    onChange(n);
  };
  people.forEach(p => {
    const label = document.createElement("label");
    label.className = "check";
    const tick = document.createElement("input");
    tick.type = "checkbox";
    tick.value = p;
    tick.onchange = update;
    const text = document.createElement("span");
    text.textContent = withNumber(p);
    label.append(tick, text);
    box.appendChild(label);
  });
  update();
}

const countText = n => n + "/" + MAX_GROUP + (n >= MAX_GROUP ? " · limit reached" : "");

$("group-btn").onclick = () => {
  $("gc-name").value = "";
  $("gc-msg").hidden = true;
  buildPicker($("gc-list"), contactList(), MAX_GROUP - 1, n => { $("gc-count").textContent = countText(n + 1); });
  $("group-create").hidden = false;
  $("gc-name").focus();
};

$("gc-create").onclick = () => {
  const out = $("gc-msg");
  const name = $("gc-name").value.trim();
  const mine = contactList();
  const picked = [...document.querySelectorAll("#gc-list input:checked")].map(i => i.value).filter(p => mine.includes(p));

  if (!name) return showMsg(out, "Give the group a name.", false);
  if (!picked.length) return showMsg(out, "Pick at least one person from your chats.", false);
  if (picked.length + 1 > MAX_GROUP) return showMsg(out, "A group can have 20 people at most.", false);

  const arr = groups();
  const g = { id: genId(), name, owner: me, members: [me, ...picked], messages: [], t: Date.now() };
  arr.push(g);
  store.set("chatbot_groups", arr);
  $("group-create").hidden = true;
  openChatWith("gr:" + g.id);
};

function openGroupInfo() {
  const g = groupOf(active);
  if (!g) return;
  $("gi-title").textContent = g.name;
  $("gi-count").textContent = g.members.length + "/" + MAX_GROUP + " people";
  $("gi-msg").hidden = true;

  const ul = $("gi-members");
  ul.innerHTML = "";
  g.members.forEach(p => {
    const li = document.createElement("li");
    li.textContent = (p === me ? "You" : withNumber(p)) + (p === g.owner ? " · Creator" : "");
    ul.appendChild(li);
  });

  const creator = g.owner === me;
  $("gi-add-box").hidden = !creator;
  if (creator) {
    const people = contactList().filter(p => !g.members.includes(p));
    buildPicker($("gi-add-list"), people, MAX_GROUP - g.members.length, n => {
      $("gi-add-count").textContent = countText(g.members.length + n);
    });
  }
  $("group-modal").hidden = false;
}

$("gi-add-btn").onclick = () => {
  const out = $("gi-msg");
  const arr = groups();
  const g = arr.find(x => "gr:" + x.id === active);
  if (!g || g.owner !== me) return showMsg(out, "Only the group creator can add people.", false);
  const picked = [...document.querySelectorAll("#gi-add-list input:checked")].map(i => i.value)
    .filter(p => contactList().includes(p) && !g.members.includes(p));

  if (!picked.length) return showMsg(out, "Pick at least one person.", false);
  if (g.members.length + picked.length > MAX_GROUP) return showMsg(out, "A group can have 20 people at most.", false);

  g.members.push(...picked);
  store.set("chatbot_groups", arr);
  render();
  openGroupInfo();
  showMsg($("gi-msg"), picked.length + (picked.length === 1 ? " person added." : " people added."), true);
};

$("gi-leave").onclick = () => {
  if (!confirm("Leave this group?")) return;
  const arr = groups();
  const i = arr.findIndex(x => "gr:" + x.id === active);
  if (i < 0) return;
  const g = arr[i];
  g.members = g.members.filter(p => p !== me);
  if (!g.members.length) arr.splice(i, 1);
  else if (g.owner === me) g.owner = g.members[0]; // someone else becomes the creator
  store.set("chatbot_groups", arr);
  $("group-modal").hidden = true;
  active = "bot";
  $("app").classList.remove("show-chat");
  render();
};

// ---------- The Updates page ----------
function makeRow(avatarId, name, sub, onClick, extra) {
  const row = document.createElement("div");
  row.className = "u-row";
  row.tabIndex = 0;
  row.innerHTML = '<div></div><div class="grow"><div class="name"></div><div class="preview"></div></div>';
  setAvatar(row.firstChild, avatarId);
  row.querySelector(".name").textContent = name;
  row.querySelector(".preview").textContent = sub;
  if (extra) row.appendChild(extra);
  row.onclick = onClick;
  row.onkeydown = e => { if (e.key === "Enter") onClick(); };
  return row;
}

function renderUpdates() {
  // My status
  const mine = allStatus().filter(s => s.from === me);
  setAvatar($("my-status-avatar"), me);
  $("my-status-avatar").classList.toggle("ring", mine.length > 0);
  $("my-status-text").textContent = mine.length
    ? mine.length + (mine.length === 1 ? " update" : " updates") + " · " + timeText(mine[mine.length - 1].t)
    : "Tap the camera to add a status update";

  // Statuses from my contacts
  const box = $("status-list");
  box.innerHTML = "";
  const groups = visibleStatus();
  if (!groups.length) box.innerHTML = '<div class="empty">No recent updates from your contacts.</div>';
  groups.forEach(g => {
    const last = g.items[g.items.length - 1];
    const row = makeRow(g.from, publicName(g.from), timeText(last.t), () => openViewer(g.items, 0));
    row.firstChild.classList.add("ring");
    box.appendChild(row);
  });

  // Channels
  const all = channels();
  const lastT = c => (c.posts.length ? c.posts[c.posts.length - 1].t : c.t);
  const q = $("channel-search").value.trim().toLowerCase();
  const match = c => (c.name + " " + c.desc).toLowerCase().includes(q);
  const followed = all.filter(c => c.followers.includes(me) && match(c)).sort((a, b) => lastT(b) - lastT(a));
  const others = all.filter(c => !c.followers.includes(me) && match(c));

  const mineBox = $("my-channels");
  mineBox.innerHTML = followed.length || q ? "" : '<div class="empty">You don’t follow any channels yet. Press + to create one.</div>';
  followed.forEach(c => {
    const last = c.posts[c.posts.length - 1];
    const sub = last ? (last.poll ? "📊 " + last.poll.question : last.text || "📷 Photo") : (c.desc || "No posts yet");
    mineBox.appendChild(makeRow("ch:" + c.id, c.name, sub, () => openChatWith("ch:" + c.id)));
  });

  const findBox = $("find-channels");
  findBox.innerHTML = others.length ? "" :
    '<div class="empty">' + (q ? "No channels match your search." : "No other channels to find right now.") + '</div>';
  others.forEach(c => {
    const btn = document.createElement("button");
    btn.className = "follow-btn";
    btn.textContent = "Follow";
    const n = c.followers.length;
    const sub = n + (n === 1 ? " follower" : " followers") + (c.desc ? " · " + c.desc : "");
    findBox.appendChild(makeRow("ch:" + c.id, c.name, sub, () => follow(c.id), btn));
  });
}

$("my-status-row").onclick = () => {
  const mine = allStatus().filter(s => s.from === me);
  if (mine.length) openViewer(mine, 0);
  else pickPhoto({ type: "status" });
};

// ---------- Settings: block people from seeing my status ----------
$("settings-btn").onclick = () => {
  const hidden = store.get("hidden_" + me, []);
  const box = $("hide-list");
  box.innerHTML = "";
  const people = contactList();
  if (!people.length) box.innerHTML = '<div class="empty">You have no contacts yet. Add people with the + button in Chats.</div>';
  people.forEach(p => {
    const label = document.createElement("label");
    label.className = "check";
    const box1 = document.createElement("input");
    box1.type = "checkbox";
    box1.value = p;
    box1.checked = hidden.includes(p);
    const text = document.createElement("span");
    text.textContent = withNumber(p);
    label.append(box1, text);
    box.appendChild(label);
  });
  $("settings-modal").hidden = false;
};

$("settings-save").onclick = () => {
  const blocked = [...document.querySelectorAll("#hide-list input:checked")].map(i => i.value);
  store.set("hidden_" + me, blocked);
  $("settings-modal").hidden = true;
  render();
};

// ---------- Full-screen viewer ----------
function openViewer(items, i) {
  viewer = { items, i };
  showSlide();
  $("viewer").hidden = false;
}

function showSlide() {
  const s = viewer.items[viewer.i];
  const who = s.from === me ? "You" : s.from === "bot" ? "Chatbot" : publicName(s.from);
  $("v-img").src = s.img;
  $("v-caption").textContent = s.caption || "";
  $("v-caption").hidden = !s.caption;
  $("v-name").textContent = who;
  $("v-time").textContent = timeText(s.t);
  $("v-avatar").className = "avatar";
  $("v-avatar").textContent = who.charAt(0).toUpperCase();
  $("v-count").textContent = viewer.items.length > 1 ? (viewer.i + 1) + " / " + viewer.items.length : "";
}

const closeViewer = () => { $("viewer").hidden = true; viewer = null; };
$("v-close").onclick = closeViewer;
$("v-next").onclick = () => {
  if (viewer.i < viewer.items.length - 1) { viewer.i++; showSlide(); }
  else closeViewer();
};
$("v-prev").onclick = () => { if (viewer.i > 0) { viewer.i--; showSlide(); } };

// ---------- Pop-ups, tabs and other buttons ----------
function closeAll() {
  document.querySelectorAll(".modal").forEach(m => { m.hidden = true; });
  if (!$("viewer").hidden) closeViewer();
}
document.querySelectorAll(".modal").forEach(m =>
  m.addEventListener("click", e => { if (e.target === m) m.hidden = true; })
);
document.querySelectorAll("[data-close]").forEach(b =>
  b.addEventListener("click", () => { b.closest(".modal").hidden = true; })
);
document.addEventListener("keydown", e => {
  if (e.key === "Escape") closeAll();
  if (viewer && e.key === "ArrowRight") $("v-next").click();
  if (viewer && e.key === "ArrowLeft") $("v-prev").click();
});

function setSideTab(tab) {
  $("chats-pane").hidden = tab !== "chats";
  $("updates-pane").hidden = tab !== "updates";
  $("nav-chats").setAttribute("aria-selected", tab === "chats");
  $("nav-updates").setAttribute("aria-selected", tab === "updates");
}
$("nav-chats").onclick = () => setSideTab("chats");
$("nav-updates").onclick = () => setSideTab("updates");

// The + button in Chats: add a person by phone number
$("plus-btn").onclick = () => {
  const panel = $("new-chat");
  panel.hidden = !panel.hidden;
  $("new-msg").hidden = true;
  if (!panel.hidden) $("new-phone").focus();
};

$("new-btn").onclick = async () => {
  const fail = text => showMsg($("new-msg"), text, false);
  const name = $("new-name").value.trim();
  const phone = makePhone($("new-code").value, $("new-phone").value);

  if (!phone) return fail("Enter a valid phone number.");
  if (phone === me) { $("new-phone").value = ""; $("new-chat").hidden = true; return openChatWith(me); }
  await syncNow();
  if (!name) return fail("Enter a name for this contact. It is what you will see for them.");
  if (!users().some(u => u.phone === phone)) return fail("No Gistly account with that number. Ask them to create a profile first.");

  const key = "contacts_" + me;
  const contacts = store.get(key, []);
  if (!contacts.includes(phone)) { contacts.push(phone); store.set(key, contacts); }

  const names = savedNames();
  names[phone] = name;
  store.set("names_" + me, names);

  $("new-name").value = "";
  $("new-phone").value = "";
  $("new-chat").hidden = true;
  openChatWith(phone);
};

// Pencil button in a chat: save or rename the person
$("contact-btn").onclick = () => {
  $("cm-phone").textContent = active;
  $("cm-name").value = savedNames()[active] || (nameOf(active) === active ? "" : nameOf(active));
  $("cm-msg").hidden = true;
  $("contact-modal").hidden = false;
  $("cm-name").focus();
};
$("cm-save").onclick = () => {
  const name = $("cm-name").value.trim();
  if (!name) return showMsg($("cm-msg"), "Enter a name for this contact.", false);
  const names = savedNames();
  names[active] = name;
  store.set("names_" + me, names);
  $("contact-modal").hidden = true;
  render();
};
$("cm-name").addEventListener("keydown", e => { if (e.key === "Enter") $("cm-save").click(); });
["new-name", "new-phone"].forEach(id => $(id).addEventListener("keydown", e => { if (e.key === "Enter") $("new-btn").click(); }));

$("back-btn").onclick = () => { $("app").classList.remove("show-chat"); renderList(); };
$("search").addEventListener("input", renderList);
$("channel-search").addEventListener("input", renderUpdates);

// When another tab changes the shared data (message, read receipt, status), redraw
window.addEventListener("storage", e => {
  if (e.key === "chatbot_presence") { if (adminMode) renderAdmin(); return; }
  if (me && checkKicked()) return;
  if (me) render();
  if (adminMode) renderAdmin();
});

// Pressing Enter in the login or sign-up form submits it
document.querySelectorAll("#auth input").forEach(el =>
  el.addEventListener("keydown", e => {
    if (e.key !== "Enter") return;
    const button = !$("admin-form").hidden ? $("adminpw-btn") : $("login-form").hidden ? $("signup-btn") : $("login-btn");
    button.click();
  })
);

// ---------- Start: connect to the server, then stay logged in after a refresh ----------
store.init().then(() => {
  const savedUser = users().find(u => u.phone === session.get());
  if (adminSession.get()) openAdmin();
  else if (savedUser) openApp(savedUser.phone, savedUser.name, true);
  else if (me === null && !adminMode) showTab("login");
});