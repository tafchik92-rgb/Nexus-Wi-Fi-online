/* ============================================================
   NEXUS//POS — core: storage, data model, auth, shared helpers
   Loaded before admin.js / agent.js / app.js.
   ============================================================ */
"use strict";

/* ------------------------------------------------------------
   Constants
   ------------------------------------------------------------ */
// The two legacy keys are read-only now: this app stores everything in
// Firestore. They survive so a till that traded in the old device-only
// version can still push its history up (Admin → CLOUD → PUSH LOCAL DATA).
const DB_KEY = "nexuspos.v2";
const LEGACY_KEY = "nexuspos.v1";
// Only the chosen site scope lives here — identity comes from Firebase Auth.
const SCOPE_KEY = "nexuspos.scope";

const VTYPES = {
  V5:  { label: "$5 PASS",      price: 5,  chip: "chip-v5",  prefix: "W5" },
  V10: { label: "$10 PASS",     price: 10, chip: "chip-v10", prefix: "W10" },
  REC: { label: "RECON BUNDLE", price: 0,  chip: "chip-rec", prefix: "RC" },
};
const TYPE_ORDER = ["V5", "V10", "REC"];

const PAY_METHODS = {
  cash:   "CASH",
  mobile: "MOBILE MONEY",
  bank:   "BANK TRANSFER",
};

const EXPENSE_CATEGORIES = {
  salaries:  { label: "AGENT SALARIES",    short: "SALARIES",  chip: "chip-v5",     recurringDefault: true },
  data_plan: { label: "MONTHLY DATA PLAN", short: "DATA PLAN", chip: "chip-v10",    recurringDefault: true },
  licenses:  { label: "LICENSES",          short: "LICENSES",  chip: "chip-rec",    recurringDefault: true },
  hardware:  { label: "HARDWARE",          short: "HARDWARE",  chip: "chip-credit", recurringDefault: false },
  other:     { label: "OTHER EXPENSES",    short: "OTHER",     chip: "chip-off",    recurringDefault: false },
};
const EXPENSE_CATEGORY_ORDER = ["salaries", "data_plan", "licenses", "hardware", "other"];

// Main organisation owner — always holds full authority and cannot be demoted,
// suspended, deleted, or stripped of privileges by anyone else.
const OWNER_CODE = "ADM-01";

const ADMIN_PRIVILEGES = [
  { key: "manage_team",     label: "MANAGE TEAM & ROLES",   desc: "Add/edit agents, reset agent PINs, suspend staff" },
  { key: "manage_vouchers", label: "VOUCHER STOCK",         desc: "Upload, generate, import, and purge voucher codes" },
  { key: "manage_sites",    label: "MANAGE SITES",          desc: "Open, rename, close, and delete sites" },
  { key: "manage_credit",   label: "CREDIT & MERGE",        desc: "Oversee credit accounts and merge/unmerge clients" },
  { key: "reverse_sales",   label: "REVERSE & VOID",        desc: "Reverse sales and void cash hand-overs" },
  { key: "view_reports",    label: "REPORTS & EXPORTS",     desc: "View monthly P&L reports and export CSV ledgers" },
  { key: "manage_cashouts", label: "RECEIVE CASH-OUTS",     desc: "Record and reconcile agent cash hand-overs" },
  { key: "manage_expenses", label: "EXPENSES LEDGER",       desc: "Log, repeat monthly, and void operational expenses" },
  { key: "manage_cloud",    label: "CLOUD & SYSTEM",        desc: "Switch Firebase project, push local data, run repairs" },
];

const AGENT_PRIVILEGES = [
  { key: "sell_credit",    label: "ISSUE ON CREDIT",        desc: "Sell vouchers on customer credit at the terminal" },
  { key: "settle_credit",  label: "COLLECT SETTLEMENTS",    desc: "Record payments against customer credit balances" },
  { key: "merge_clients",  label: "MERGE CLIENTS",          desc: "Merge duplicate customer profiles at assigned sites" },
  { key: "record_cashout", label: "RECORD CASH-OUTS",       desc: "Log cash hand-overs in the Month-End view" },
  { key: "close_month",    label: "CLOSE MONTH",            desc: "Submit month-end closing snapshots" },
];

const ALL_ADMIN_PRIV_KEYS = ADMIN_PRIVILEGES.map((p) => p.key);
const ALL_AGENT_PRIV_KEYS = AGENT_PRIVILEGES.map((p) => p.key);

const ADMIN_SUBTAB_PRIV = {
  dash:     null,
  team:     "manage_team",
  vouchers: "manage_vouchers",
  sites:    "manage_sites",
  credit:   "manage_credit",
  reports:  "view_reports",
  cash:     "manage_cashouts",
  expenses: "manage_expenses",
  cloud:    "manage_cloud",
};

/* ------------------------------------------------------------
   Tiny helpers
   ------------------------------------------------------------ */
const $  = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

const uid = () => Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);

const money = (n) => {
  const v = Number(n) || 0;
  return (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 2 });
};
const moneyCompact = (n) =>
  "$" + new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(Number(n) || 0);

const dayKey = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
};
const monthKey = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`;
};
const fmtDateTime = (iso) => {
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-US", { month: "short", day: "2-digit" }).toUpperCase();
  const time = d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${day} · ${time}`;
};
const fmtDate = (iso) =>
  new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "2-digit" }).toUpperCase();
const fmtMonth = (period) => {
  const [y, m] = String(period).split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" }).toUpperCase();
};

/* ------------------------------------------------------------
   Storage — falls back to memory where localStorage is blocked
   ------------------------------------------------------------ */
const storage = (() => {
  try {
    const probe = "__nexuspos.probe";
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
    return localStorage;
  } catch (_) {
    const mem = new Map();
    return {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => { mem.set(k, String(v)); },
      removeItem: (k) => { mem.delete(k); },
    };
  }
})();

/* ------------------------------------------------------------
   Data model
   ------------------------------------------------------------ */
const emptyDb = () => ({
  v: 2,
  sites: [], users: [], vouchers: [], accounts: [], sales: [], payments: [], closings: [],
  reversals: [], cashouts: [], expenses: [],
});

// `db` is a read-through mirror of Firestore, kept live by Backend.startSync.
// Nothing here is the source of truth — every view reads it, every write goes
// to the server and comes back through the same snapshot listeners.
let db = emptyDb();
let _rev = 0;

const bumpRev = () => { _rev++; };
const cloudMode = () => typeof Backend !== "undefined" && Backend.ready;

// Every mutation routes through touch/drop, which write the individual
// document. There is no local store to fall back to: a till that cannot
// reach the server cannot sell, and says so rather than diverging.
function touch(collection, obj) {
  if (cloudMode()) Backend.put(collection, obj);
}
function drop(collection, id) {
  if (cloudMode()) Backend.drop(collection, id);
}
// Ids come from Firestore so they are unique across every till.
function newId() {
  return cloudMode() ? Backend.newId() : uid();
}

// Kept as the single "the store changed" signal the render layer waits on;
// persistence itself belongs to Firestore.
function save() {
  _rev++;
}

function normalizeDb(d) {
  const out = Object.assign(emptyDb(), d);
  for (const key of ["sites", "users", "vouchers", "accounts", "sales", "payments", "closings", "reversals", "cashouts", "expenses"]) {
    if (!Array.isArray(out[key])) out[key] = [];
  }
  return out;
}

// v1 (single site, agents without logins) → v2
function migrateV1(old) {
  const d = emptyDb();
  const now = new Date().toISOString();
  const site = { id: uid(), name: "Main Shop", code: "S-01", status: "active", createdAt: now };
  d.sites.push(site);
  const idMap = new Map();
  for (const a of old.agents || []) {
    const u = {
      id: uid(), name: a.name, code: a.code, role: "agent",
      salt: "", pinHash: "", siteIds: [site.id],
      status: a.status === "inactive" ? "inactive" : "active",
      createdAt: a.createdAt || now,
    };
    idMap.set(a.id, u.id);
    d.users.push(u);
  }
  d.vouchers = (old.vouchers || []).map((v) => Object.assign({}, v, { siteId: site.id }));
  d.sales = (old.sales || []).map((s) => Object.assign({}, s, {
    siteId: site.id,
    agentId: idMap.get(s.agentId) || s.agentId,
    accountId: null,
  }));
  return d;
}

/* ------------------------------------------------------------
   Auth — a real boundary, enforced off this device.

   PINs are verified by the signIn Cloud Function and never reach the
   browser. It returns a custom token carrying the staff member's role
   and site scope as claims, and the Firestore security rules read the
   claims — so nothing typed into devtools here widens anyone's access.
   ------------------------------------------------------------ */
let session = null;   // { userId, siteId } — userId is the Firebase Auth uid

// Only the site scope is worth remembering on the device: it is a view
// preference, not a credential. Identity is restored from Firebase Auth.
const saveSession = () => {
  try {
    storage.setItem(SCOPE_KEY, JSON.stringify({ siteId: (session && session.siteId) || "" }));
  } catch (_) { /* private mode — the scope just resets on reload */ }
};
const savedScope = () => {
  try {
    const raw = storage.getItem(SCOPE_KEY);
    return raw ? (JSON.parse(raw).siteId || "") : "";
  } catch (_) { return ""; }
};
const clearSession = () => { session = null; storage.removeItem(SCOPE_KEY); };

const currentUser = () => (session ? userById(session.userId) : null);
const isOwnerUser = (u) => !!u && String(u.code || "").toUpperCase() === OWNER_CODE;
const isOwner = () => isOwnerUser(currentUser());
const isAdmin = () => { const u = currentUser(); return !!u && u.role === "admin"; };

const privilegesForRole = (role) => (role === "admin" ? ADMIN_PRIVILEGES : AGENT_PRIVILEGES);
const defaultPrivilegesForRole = (role) => (role === "admin" ? ALL_ADMIN_PRIV_KEYS.slice() : ALL_AGENT_PRIV_KEYS.slice());

function effectivePrivileges(u) {
  if (!u) return [];
  if (isOwnerUser(u)) return ALL_ADMIN_PRIV_KEYS.slice();
  const allowed = new Set(u.role === "admin" ? ALL_ADMIN_PRIV_KEYS : ALL_AGENT_PRIV_KEYS);
  if (Array.isArray(u.privileges)) {
    return u.privileges.filter((k) => allowed.has(k));
  }
  return defaultPrivilegesForRole(u.role);
}

function hasPrivilege(key, u = currentUser()) {
  if (!u) return false;
  if (!key) return true;
  if (isOwnerUser(u)) return true;
  return effectivePrivileges(u).includes(key);
}

function canEditStaff(target, actor = currentUser()) {
  if (!actor || !target || actor.role !== "admin") return false;
  if (isOwnerUser(actor)) return true;
  if (isOwnerUser(target) || target.role === "admin") return false;
  return hasPrivilege("manage_team", actor);
}

function canManageStaffSecurity(target, actor = currentUser()) {
  if (!actor || !target || actor.role !== "admin") return false;
  if (isOwnerUser(target)) return false; // ADM-01 can never be suspended, deleted, or have PIN reset by others
  if (isOwnerUser(actor)) return true;
  if (target.role === "admin") return false;
  return hasPrivilege("manage_team", actor);
}

function privilegeSummary(u) {
  if (!u) return "—";
  if (isOwnerUser(u)) return "FULL OWNER ACCESS";
  const all = u.role === "admin" ? ALL_ADMIN_PRIV_KEYS : ALL_AGENT_PRIV_KEYS;
  const eff = effectivePrivileges(u);
  if (eff.length === all.length) return u.role === "admin" ? `FULL ADMIN (${all.length}/${all.length})` : `STANDARD (${all.length}/${all.length})`;
  if (eff.length === 0) return u.role === "admin" ? "DASHBOARD ONLY" : "CASH SALES ONLY";
  if (u.role === "agent" && !eff.includes("sell_credit")) return `CASH ONLY · ${eff.length}/${all.length}`;
  return `${eff.length}/${all.length} PRIVILEGES`;
}

// Site the session is acting on. Admins may scope to "" (all sites).
const currentSiteId = () => (session ? session.siteId || "" : "");

/* ------------------------------------------------------------
   Queries
   ------------------------------------------------------------ */
const siteById = (id) => db.sites.find((s) => s.id === id) || null;
const siteName = (id) => (siteById(id) || {}).name || "—";
const userById = (id) => db.users.find((u) => u.id === id) || null;
const activeSites = () => db.sites.filter((s) => s.status === "active");
const agentUsers = () => db.users.filter((u) => u.role === "agent");

const sitesForUser = (u) => {
  if (!u) return [];
  if (u.role === "admin") return db.sites.slice();
  return db.sites.filter((s) => (u.siteIds || []).includes(s.id));
};

const inSite = (rec, siteId) => !siteId || rec.siteId === siteId;

const stockOf = (type, siteId) =>
  db.vouchers.filter((v) => v.type === type && v.status === "available" && inSite(v, siteId)).length;
const soldOf = (type, siteId) =>
  db.vouchers.filter((v) => v.type === type && v.status === "sold" && inSite(v, siteId)).length;

// Everything the ledger shows, reversed sales included — they are struck
// through rather than hidden, because a missing row is not an explanation.
const salesInScope = (siteId) => db.sales.filter((s) => inSite(s, siteId));

/* --- credit ------------------------------------------------- */

// saleId → amount already paid (rebuilt only when the store changes)
let _paidCache = { rev: -1, map: new Map() };
function paidMap() {
  if (_paidCache.rev !== _rev) {
    const m = new Map();
    for (const p of db.payments) {
      for (const a of p.allocations || []) m.set(a.saleId, (m.get(a.saleId) || 0) + a.amount);
    }
    _paidCache = { rev: _rev, map: m };
  }
  return _paidCache.map;
}

/* --- reversals ------------------------------------------------
   A sale is never edited or deleted. Cancelling one appends a reversal
   pointing at it, so the ledger keeps both the original and the
   correction. Everything that counts money therefore has to ask whether
   a sale still stands — a reversed sale is history, not takings. */
let _reversedCache = { rev: -1, map: new Map() };
function reversalMap() {
  if (_reversedCache.rev !== _rev) {
    const m = new Map();
    for (const r of db.reversals) if (!m.has(r.saleId)) m.set(r.saleId, r);
    _reversedCache = { rev: _rev, map: m };
  }
  return _reversedCache.map;
}
const reversalOf = (saleId) => reversalMap().get(saleId) || null;
const isReversed = (sale) => reversalMap().has(sale.id || sale);

// Every sale that still counts, in scope.
const liveSales = (siteId) => db.sales.filter((s) => inSite(s, siteId) && !isReversed(s));

// A reversed sale owes nothing: the charge itself was undone.
const saleOutstanding = (sale) =>
  sale.pay === "credit" && !isReversed(sale)
    ? Math.max(0, sale.price - (paidMap().get(sale.id) || 0))
    : 0;

const accountById = (id) => db.accounts.find((a) => a.id === id) || null;

// Returns the Set of accountIds belonging to an account (including any merged profiles)
function accountEffectiveIds(accountId) {
  const ids = new Set([accountId]);
  const acc = accountById(accountId);
  if (acc && Array.isArray(acc.mergedAccountIds)) {
    for (const mId of acc.mergedAccountIds) if (mId) ids.add(mId);
  }
  for (const a of db.accounts) {
    if (a.mergedIntoId === accountId) ids.add(a.id);
  }
  return ids;
}

const accountOpenSales = (accountId) => {
  const ids = accountEffectiveIds(accountId);
  return db.sales
    .filter((s) => ids.has(s.accountId) && s.pay === "credit" && !isReversed(s) && saleOutstanding(s) > 0)
    .sort((a, b) => a.soldAt.localeCompare(b.soldAt));
};

const accountBalance = (accountId) =>
  accountOpenSales(accountId).reduce((sum, s) => sum + saleOutstanding(s), 0);

const accountPayments = (accountId) => {
  const ids = accountEffectiveIds(accountId);
  return db.payments
    .filter((p) => ids.has(p.accountId))
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
};

const accountsInScope = (siteId) => db.accounts.filter((a) =>
  inSite(a, siteId) && !(a.mergedIntoId && a.mergedIntoId !== a.id && db.accounts.some((x) => x.id === a.mergedIntoId))
);

const openAccounts = (siteId) => accountsInScope(siteId)
  .map((a) => ({ account: a, balance: accountBalance(a.id) }))
  .filter((x) => x.balance > 0)
  .sort((x, y) => y.balance - x.balance);

const totalOutstanding = (siteId) =>
  accountsInScope(siteId).reduce((sum, a) => sum + accountBalance(a.id), 0);

const accountKey = (name, phone) =>
  `${String(name).trim().toLowerCase()}|${String(phone || "").replace(/\D/g, "")}`;

/* --- Client Deduplication, Similarity & Merging ----------------- */

function levenshteinDistance(s1, s2) {
  const m = s1.length, n = s2.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const d = [];
  for (let i = 0; i <= m; i++) d[i] = [i];
  for (let j = 0; j <= n; j++) d[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + cost
      );
    }
  }
  return d[m][n];
}

function stringSimilarity(strA, strB) {
  const a = String(strA || "").trim().toLowerCase().replace(/[^\w\s]/g, "");
  const b = String(strB || "").trim().toLowerCase().replace(/[^\w\s]/g, "");
  if (!a || !b) return 0;
  if (a === b) return 1;

  // Token set overlap
  const tokensA = new Set(a.split(/\s+/).filter(Boolean));
  const tokensB = new Set(b.split(/\s+/).filter(Boolean));
  let common = 0;
  for (const t of tokensA) if (tokensB.has(t)) common++;
  const tokenScore = (2 * common) / (tokensA.size + tokensB.size);

  // Levenshtein edit distance
  const maxLen = Math.max(a.length, b.length);
  const levDist = levenshteinDistance(a, b);
  const levScore = Math.max(0, 1 - levDist / maxLen);

  return Math.max(tokenScore, levScore);
}

function findSimilarAccounts(name, phone, siteId, excludeId = null) {
  const queryName = String(name || "").trim();
  const rawPhone = String(phone || "").replace(/\D/g, "");
  if (!queryName && !rawPhone) return [];

  const candidates = accountsInScope(siteId).filter((a) => !excludeId || a.id !== excludeId);
  const matches = [];

  for (const acc of candidates) {
    const accPhone = String(acc.phone || "").replace(/\D/g, "");
    let isPhoneMatch = false;
    if (rawPhone && accPhone) {
      if (rawPhone === accPhone || (rawPhone.length >= 6 && accPhone.endsWith(rawPhone)) || (accPhone.length >= 6 && rawPhone.endsWith(accPhone))) {
        isPhoneMatch = true;
      }
    }

    const sim = stringSimilarity(queryName, acc.name);
    const levDist = levenshteinDistance(
      queryName.toLowerCase().replace(/[^\w]/g, ""),
      acc.name.toLowerCase().replace(/[^\w]/g, "")
    );

    // Consider similar if phone matches, or similarity >= 0.75, or edit distance <= 2 for strings >= 4 chars
    const isSimilar = isPhoneMatch || sim >= 0.75 || (queryName.length >= 4 && levDist <= 2);

    if (isSimilar) {
      matches.push({
        account: acc,
        score: isPhoneMatch ? 0.99 : sim,
        reason: isPhoneMatch ? "Phone match" : sim >= 0.95 ? "Exact/near-identical name" : `Similar name (~${Math.round(sim * 100)}%)`,
        balance: accountBalance(acc.id),
      });
    }
  }

  return matches.sort((a, b) => b.score - a.score);
}

function getMergedProfiles(accountId) {
  const acc = accountById(accountId);
  if (!acc) return [];
  const byId = new Map();
  if (Array.isArray(acc.mergedProfiles)) {
    for (const p of acc.mergedProfiles) if (p && p.id) byId.set(p.id, p);
  }
  if (Array.isArray(acc.mergedAccountIds)) {
    for (const mId of acc.mergedAccountIds) {
      if (mId && !byId.has(mId)) {
        const sub = accountById(mId);
        if (sub) byId.set(mId, { id: sub.id, name: sub.name, phone: sub.phone || "", siteId: sub.siteId, createdAt: sub.createdAt });
      }
    }
  }
  for (const a of db.accounts) {
    if (a.mergedIntoId === accountId && !byId.has(a.id)) {
      byId.set(a.id, { id: a.id, name: a.name, phone: a.phone || "", siteId: a.siteId, createdAt: a.createdAt });
    }
  }
  return [...byId.values()];
}

function mergeAccounts(canonicalId, duplicateId) {
  if (!canonicalId || !duplicateId || canonicalId === duplicateId) {
    throw new Error("Invalid accounts to merge");
  }
  const canonical = accountById(canonicalId);
  const duplicate = accountById(duplicateId);
  if (!canonical || !duplicate) {
    throw new Error("Account not found");
  }

  const dupIds = accountEffectiveIds(duplicateId);
  const salesMoved = db.sales.filter((s) => dupIds.has(s.accountId)).length;
  const paymentsMoved = db.payments.filter((p) => dupIds.has(p.accountId)).length;

  const mergedAt = new Date().toISOString();
  const prevMergedIds = Array.isArray(canonical.mergedAccountIds) ? canonical.mergedAccountIds : [];
  const dupMergedIds = Array.isArray(duplicate.mergedAccountIds) ? duplicate.mergedAccountIds : [];
  canonical.mergedAccountIds = [...new Set([...prevMergedIds, duplicateId, ...dupMergedIds])];

  const prevProfiles = Array.isArray(canonical.mergedProfiles) ? canonical.mergedProfiles.filter((p) => p && p.id !== duplicate.id) : [];
  const dupSubProfiles = Array.isArray(duplicate.mergedProfiles) ? duplicate.mergedProfiles : [];
  canonical.mergedProfiles = [
    ...prevProfiles,
    {
      id: duplicate.id,
      name: duplicate.name,
      phone: duplicate.phone || "",
      siteId: duplicate.siteId,
      createdAt: duplicate.createdAt || mergedAt,
      mergedAt,
    },
    ...dupSubProfiles.filter((p) => p && !prevProfiles.some((x) => x.id === p.id)),
  ];

  // If canonical is missing a phone but duplicate had one, carry it over and remember where it came from
  if (!canonical.phone && duplicate.phone) {
    canonical.phone = duplicate.phone;
    canonical.copiedPhoneFrom = duplicate.id;
  }

  duplicate.mergedIntoId = canonicalId;
  duplicate.mergedAt = mergedAt;

  touch("accounts", duplicate);
  touch("accounts", canonical);

  // Invalidate cached balances
  _paidCache = { rev: -1, map: new Map() };
  save();

  return { canonical, duplicate, salesMoved, paymentsMoved };
}

function unmergeAccount(canonicalId, duplicateId = null) {
  const canonical = accountById(canonicalId);
  if (!canonical) throw new Error("Account not found");

  const profiles = getMergedProfiles(canonicalId);
  const targets = duplicateId
    ? profiles.filter((p) => p.id === duplicateId)
    : profiles;

  if (targets.length === 0 && duplicateId) {
    const sub = accountById(duplicateId);
    if (sub) targets.push({ id: sub.id, name: sub.name, phone: sub.phone || "", siteId: sub.siteId, createdAt: sub.createdAt });
  }
  if (targets.length === 0) {
    throw new Error("No merged client profiles found on this account");
  }

  const targetIds = new Set(targets.map((t) => t.id));
  canonical.mergedAccountIds = (canonical.mergedAccountIds || []).filter((id) => !targetIds.has(id));
  canonical.mergedProfiles = (canonical.mergedProfiles || []).filter((p) => p && !targetIds.has(p.id));

  if (canonical.copiedPhoneFrom && targetIds.has(canonical.copiedPhoneFrom)) {
    canonical.phone = "";
    delete canonical.copiedPhoneFrom;
  }
  touch("accounts", canonical);

  const restoredAccounts = [];
  for (const prof of targets) {
    let dup = accountById(prof.id);
    if (dup) {
      delete dup.mergedIntoId;
      delete dup.mergedAt;
      if (!dup.name && prof.name) dup.name = prof.name;
      if (!dup.phone && prof.phone) dup.phone = prof.phone;
      touch("accounts", dup);
    } else {
      dup = {
        id: prof.id,
        name: prof.name,
        phone: prof.phone || "",
        siteId: prof.siteId || canonical.siteId,
        createdAt: prof.createdAt || new Date().toISOString(),
      };
      db.accounts.push(dup);
      touch("accounts", dup);
    }
    restoredAccounts.push(dup);

    // If any in-memory sales or payments were reassigned to canonicalId with originalAccountId metadata, restore them
    for (const s of db.sales) {
      if (s.originalAccountId === dup.id || (s.accountId === canonicalId && s.customer && s.customer.toLowerCase() === dup.name.toLowerCase() && canonical.name.toLowerCase() !== dup.name.toLowerCase())) {
        s.accountId = dup.id;
        s.customer = dup.name;
        if (dup.phone) s.phone = dup.phone;
      }
    }
  }

  _paidCache = { rev: -1, map: new Map() };
  save();

  return { canonical, restoredAccounts };
}

// Reconstructs any client accounts that were deleted during an earlier destructive merge
// while their immutable sales/payments remained in Firestore, and ensures Mai Onita
// and any client merged with Mai Onita are separated and restored to their original states.
let _reconcileRunning = false;
function reconcileClientAccounts() {
  if (_reconcileRunning) return [];
  if (!db.sales.length && !db.accounts.length) return [];
  _reconcileRunning = true;
  const restoredList = [];

  try {
    const existingIds = new Set(db.accounts.map((a) => a.id));
    const orphanIds = new Set();

    for (const s of db.sales) {
      if (s.accountId && !existingIds.has(s.accountId)) orphanIds.add(s.accountId);
    }
    for (const p of db.payments) {
      if (p.accountId && !existingIds.has(p.accountId)) orphanIds.add(p.accountId);
    }
    for (const r of db.reversals || []) {
      if (r.accountId && !existingIds.has(r.accountId)) orphanIds.add(r.accountId);
    }

    // Check local backup store if available
    let localAccounts = [];
    try {
      if (typeof readLocalStore === "function") {
        const local = readLocalStore();
        if (local && Array.isArray(local.accounts)) localAccounts = local.accounts;
      }
    } catch (_) {}

    for (const orphanId of orphanIds) {
      const sales = db.sales
        .filter((s) => s.accountId === orphanId)
        .sort((a, b) => String(a.soldAt || "").localeCompare(String(b.soldAt || "")));
      const payments = db.payments
        .filter((p) => p.accountId === orphanId)
        .sort((a, b) => String(a.receivedAt || "").localeCompare(String(b.receivedAt || "")));
      const reversals = (db.reversals || []).filter((r) => r.accountId === orphanId);
      const localAcc = localAccounts.find((a) => a.id === orphanId) || null;

      // Determine original customer name, phone, siteId, createdAt
      let name = (localAcc && localAcc.name) || "";
      if (!name) {
        const saleWithCust = sales.find((s) => s.customer && String(s.customer).trim());
        if (saleWithCust) name = String(saleWithCust.customer).trim();
      }
      if (!name && reversals.length) {
        const revWithCust = reversals.find((r) => r.customer && String(r.customer).trim());
        if (revWithCust) name = String(revWithCust.customer).trim();
      }
      if (!name && payments.length) {
        for (const p of payments) {
          for (const alloc of p.allocations || []) {
            const allocSale = db.sales.find((x) => x.id === alloc.saleId);
            if (allocSale && allocSale.customer) {
              name = String(allocSale.customer).trim();
              break;
            }
          }
          if (name) break;
        }
      }
      if (!name) continue;

      let phone = (localAcc && localAcc.phone) || "";
      if (!phone) {
        const saleWithPhone = sales.find((s) => s.phone && String(s.phone).trim());
        if (saleWithPhone) phone = String(saleWithPhone.phone).trim();
      }

      let siteId = (localAcc && localAcc.siteId) || "";
      if (!siteId && sales.length) siteId = sales[0].siteId || "";
      if (!siteId && payments.length) siteId = payments[0].siteId || "";
      if (!siteId && db.sites.length) siteId = db.sites[0].id;
      if (!siteId) continue;

      let createdAt = (localAcc && localAcc.createdAt) || "";
      if (!createdAt && sales.length) createdAt = sales[0].soldAt;
      if (!createdAt && payments.length) createdAt = payments[0].receivedAt;
      if (!createdAt) createdAt = new Date().toISOString();

      const restoredAcc = {
        id: orphanId,
        name,
        phone,
        siteId,
        createdAt,
      };
      db.accounts.push(restoredAcc);
      existingIds.add(orphanId);
      touch("accounts", restoredAcc);
      restoredList.push(restoredAcc);

      // If the surviving counterpart account had its empty phone overwritten by this account's phone during the merge,
      // check whether the counterpart's own sales had no phone and restore counterpart.phone to ""
      if (phone) {
        for (const other of db.accounts) {
          if (other.id === orphanId || other.siteId !== siteId) continue;
          if (other.phone === phone) {
            const otherSales = db.sales.filter((s) => s.accountId === other.id);
            const otherHadOwnPhone = otherSales.some((s) => s.phone && String(s.phone).trim() === phone);
            if (otherSales.length > 0 && !otherHadOwnPhone) {
              other.phone = "";
              touch("accounts", other);
            }
          }
        }
      }
    }

    // Also check if Mai Onita (or an account merged with Mai Onita) has active merge metadata or in-memory merged sales
    const maiRevertKey = "nexuspos.reverted_mai_onita_v1";
    if (!storage.getItem(maiRevertKey)) {
      for (const acc of db.accounts.slice()) {
        const isMai = /mai\s*onita/i.test(acc.name || "");
        const mergedProfiles = getMergedProfiles(acc.id);
        const hasMaiInMerged = mergedProfiles.some((p) => /mai\s*onita/i.test(p.name || ""));
        if ((isMai && mergedProfiles.length > 0) || hasMaiInMerged) {
          const res = unmergeAccount(acc.id);
          restoredList.push(...res.restoredAccounts);
          storage.setItem(maiRevertKey, "1");
        }
      }
      if (restoredList.length > 0) {
        storage.setItem(maiRevertKey, "1");
      }
    }

    if (restoredList.length > 0) {
      _paidCache = { rev: -1, map: new Map() };
      save();
    }
  } finally {
    _reconcileRunning = false;
  }

  return restoredList;
}

/* --- Voucher Group Quantity Breakdown Helpers --------------- */

function countByVoucherGroup(items) {
  const counts = { V5: 0, V10: 0, REC: 0, total: 0 };
  for (const item of items || []) {
    const t = item && item.type;
    if (t && counts[t] !== undefined) {
      counts[t]++;
      counts.total++;
    }
  }
  return counts;
}

function settledByVoucherGroup(payments, siteId = "") {
  const saleIds = new Set();
  for (const p of payments || []) {
    if (siteId && (accountById(p.accountId) || {}).siteId !== siteId && (p.siteId || "") !== siteId) continue;
    for (const a of p.allocations || []) {
      if (a && a.saleId && a.amount > 0) saleIds.add(a.saleId);
    }
  }
  const sales = [];
  for (const id of saleIds) {
    const s = db.sales.find((x) => x.id === id);
    if (s && !isReversed(s)) sales.push(s);
  }
  // Fallback if payments were recorded without explicit allocation arrays:
  // include credit sales in scope that have received payment
  if (sales.length === 0 && (payments || []).length > 0) {
    const paid = paidMap();
    const accountIds = new Set((payments || []).map((p) => p.accountId).filter(Boolean));
    for (const s of db.sales) {
      if (s.pay === "credit" && !isReversed(s) && accountIds.has(s.accountId) && (paid.get(s.id) || 0) > 0) {
        sales.push(s);
      }
    }
  }
  return countByVoucherGroup(sales);
}

function formatGroupQtyInline(counts) {
  const c = counts || { V5: 0, V10: 0, REC: 0 };
  return `$5×${c.V5 || 0} · $10×${c.V10 || 0} · REC×${c.REC || 0}`;
}

function renderTileGroupBreakdown(counts, caption = "") {
  const c = counts || { V5: 0, V10: 0, REC: 0 };
  return `<div class="tile-groups" role="group" aria-label="${esc(caption || "Voucher group quantity breakdown")}">
    ${caption ? `<span class="tg-caption">${esc(caption)}</span>` : ""}
    <div class="tg-items">
      <span class="tg-item tg-v5" title="$5 PASS count"><i class="tg-dot"></i><span class="tg-name">$5</span><b class="tg-qty">×${c.V5 || 0}</b></span>
      <span class="tg-item tg-v10" title="$10 PASS count"><i class="tg-dot"></i><span class="tg-name">$10</span><b class="tg-qty">×${c.V10 || 0}</b></span>
      <span class="tg-item tg-rec" title="RECON BUNDLE count"><i class="tg-dot"></i><span class="tg-name">REC</span><b class="tg-qty">×${c.REC || 0}</b></span>
    </div>
  </div>`;
}

/* --- Comprehensive Client Ledger System --------------------- */

function buildAccountLedger(accountId) {
  const emptyCounts = { V5: 0, V10: 0, REC: 0, total: 0 };
  const account = accountById(accountId);
  if (!account) {
    return {
      events: [],
      totalIssued: 0,
      totalSettled: 0,
      currentBalance: 0,
      openSales: [],
      payments: [],
      liveSalesCount: 0,
      issuedByType: emptyCounts,
      openByType: emptyCounts,
      settledByType: emptyCounts,
      byTypeSummary: {},
    };
  }

  const ids = accountEffectiveIds(accountId);
  const sales = db.sales.filter((s) => ids.has(s.accountId) && s.pay === "credit");
  const payments = db.payments.filter((p) => ids.has(p.accountId));
  const events = [];

  for (const s of sales) {
    const reversed = isReversed(s);
    const rev = reversalOf(s.id);
    events.push({
      id: s.id,
      date: s.soldAt,
      type: "sale",
      typeLabel: "CREDIT SALE",
      voucherType: s.type,
      ref: s.voucherCode,
      note: `${(VTYPES[s.type] && VTYPES[s.type].label) || s.type}`,
      debit: s.price,
      credit: 0,
      agent: s.agentName,
      status: reversed ? "reversed" : "active",
      sale: s,
    });

    if (reversed && rev) {
      events.push({
        id: `rev-${s.id}`,
        date: rev.reversedAt || s.soldAt,
        type: "reversal",
        typeLabel: "REVERSAL",
        voucherType: s.type,
        ref: `${s.voucherCode} (REV)`,
        note: rev.reason || "Sale cancelled",
        debit: 0,
        credit: s.price,
        agent: rev.reversedByName || "Admin",
        status: "reversal",
        sale: s,
      });
    }
  }

  for (const p of payments) {
    const methodLabel = PAY_METHODS[p.method] || p.method.toUpperCase();
    events.push({
      id: p.id,
      date: p.receivedAt,
      type: "payment",
      typeLabel: "SETTLEMENT",
      ref: methodLabel,
      note: p.note || (p.allocations && p.allocations.length ? `Cleared ${p.allocations.length} voucher(s)` : ""),
      debit: 0,
      credit: p.amount,
      agent: p.receivedByName,
      status: "settled",
      payment: p,
    });
  }

  // Sort events chronologically ascending
  events.sort((a, b) => a.date.localeCompare(b.date));

  // Compute cumulative running balance
  let running = 0;
  for (const ev of events) {
    running += (ev.debit - ev.credit);
    ev.runningBalance = Math.max(0, running);
  }

  const activeSales = sales.filter((s) => !isReversed(s));
  const openSales = accountOpenSales(accountId);
  const paid = paidMap();
  const settledSales = activeSales.filter((s) => (paid.get(s.id) || 0) > 0 && saleOutstanding(s) === 0);
  const touchedSettledSales = activeSales.filter((s) => (paid.get(s.id) || 0) > 0);

  const issuedByType = countByVoucherGroup(activeSales);
  const openByType = countByVoucherGroup(openSales);
  const settledByType = countByVoucherGroup(settledSales.length > 0 ? settledSales : touchedSettledSales);

  const byTypeSummary = {};
  for (const t of TYPE_ORDER) {
    const groupSales = activeSales.filter((s) => s.type === t);
    const groupOpen = openSales.filter((s) => s.type === t);
    const groupSettled = groupSales.filter((s) => saleOutstanding(s) === 0 && (paid.get(s.id) || 0) > 0);
    const issuedAmt = groupSales.reduce((sum, s) => sum + s.price, 0);
    const openAmt = groupOpen.reduce((sum, s) => sum + saleOutstanding(s), 0);
    const settledAmt = Math.max(0, issuedAmt - openAmt);
    byTypeSummary[t] = {
      issuedCount: groupSales.length,
      settledCount: groupSettled.length,
      openCount: groupOpen.length,
      issuedAmt,
      settledAmt,
      openAmt,
    };
  }

  const totalIssued = activeSales.reduce((sum, s) => sum + s.price, 0);
  const totalSettled = payments.reduce((sum, p) => sum + p.amount, 0);
  const currentBalance = accountBalance(accountId);

  return {
    account,
    events,
    totalIssued,
    totalSettled,
    currentBalance,
    openSales,
    payments,
    liveSalesCount: activeSales.length,
    issuedByType,
    openByType,
    settledByType,
    byTypeSummary,
  };
}

function findOrCreateAccount(name, phone, siteId) {
  const key = accountKey(name, phone);
  const found = db.accounts.find((a) => a.siteId === siteId && accountKey(a.name, a.phone) === key);
  if (found) return found;
  const acc = {
    id: newId(), name: String(name).trim(), phone: String(phone || "").trim(),
    siteId, createdAt: new Date().toISOString(),
  };
  db.accounts.push(acc);
  touch("accounts", acc);
  return acc;
}

// Applies a payment oldest-debt-first. Returns the stored payment record.
function recordPayment(accountId, amount, method, note, userId) {
  const balance = accountBalance(accountId);
  let remaining = Math.min(Number(amount), balance);
  if (!(remaining > 0)) return null;
  const allocations = [];
  for (const sale of accountOpenSales(accountId)) {
    if (remaining <= 0) break;
    const owed = saleOutstanding(sale);
    const pay = Math.min(owed, remaining);
    allocations.push({ saleId: sale.id, amount: pay });
    remaining -= pay;
  }
  const user = userById(userId);
  const account = accountById(accountId);
  const payment = {
    id: newId(), accountId,
    // The account's site, copied onto the payment. A settlement is only
    // readable by staff at that site, and a rule that had to look the account
    // up could be checked one document at a time but never for a query — so
    // agents could not list settlements at all, and their customers' balances
    // came out wrong. Carrying the site here makes the query expressible.
    siteId: account ? account.siteId : "",
    amount: allocations.reduce((s, a) => s + a.amount, 0),
    method, note: String(note || "").trim(),
    receivedBy: userId, receivedByName: user ? user.name : "—",
    receivedAt: new Date().toISOString(),
    allocations,
  };
  db.payments.push(payment);
  touch("payments", payment);
  save();
  return payment;
}

/* --- periods & closing reports ------------------------------- */

function periodRange(period) {
  const [y, m] = String(period).split("-").map(Number);
  return { start: new Date(y, m - 1, 1), end: new Date(y, m, 1) };
}
function inPeriod(iso, period) {
  const { start, end } = periodRange(period);
  const d = new Date(iso);
  return d >= start && d < end;
}

// With a site in scope, only that site's closing counts. On ALL SITES any
// closing for the period counts — an agent always closes under their own
// site, so demanding an exact match there showed every agent as OPEN for
// ever, on the very screen used to check who has closed and handed over.
const closingFor = (userId, period, siteId) => db.closings.find((c) =>
  c.userId === userId && c.period === period &&
  (siteId ? (c.siteId || "") === siteId : true)) || null;

// Every site this agent closed for the period — so a multi-site agent who
// has only closed one of them is not reported as finished.
const closingsFor = (userId, period) =>
  db.closings.filter((c) => c.userId === userId && c.period === period);

// The sites an agent actually traded at in a period; nothing to close where
// they did not work.
const sitesWorked = (userId, period) => [...new Set(db.sales
  .filter((s) => s.agentId === userId && inPeriod(s.soldAt, period) && !isReversed(s))
  .map((s) => s.siteId))];

/* --- cash hand-overs ------------------------------------------
   An agent collects money all month — cash sales, and settlements on
   old debts. The month-end statement has always said how much that came
   to. It never said how much of it had actually been handed in, so the
   shop could read a perfect statement and still not know whether the
   agent was holding $20 or $2,000.

   A cash-out records a hand-over, tagged with the month whose takings it
   covers. Tagging matters more than it looks: money handed over in March
   is very often February's, and without saying so the two months both
   look wrong. So the debt is per month, and it survives the month being
   closed — closing freezes what was collected, it does not mean the cash
   ever arrived.

   Like every other ledger here, cash-outs are append-only. A mistaken
   one is voided by an administrator, not edited away, and the voided row
   stays on the record.
   ------------------------------------------------------------ */
const liveCashouts = () => db.cashouts.filter((c) => !c.voidedAt);

const cashoutsFor = (userId, period, siteId) => liveCashouts().filter((c) =>
  (!userId || c.userId === userId)
  && (!period || c.period === period)
  && (!siteId || (c.siteId || "") === siteId));

const handedOver = (userId, period, siteId) =>
  cashoutsFor(userId, period, siteId).reduce((sum, c) => sum + c.amount, 0);

// What the month says was collected. A closed month uses its frozen
// figure: that is what was true at close, and it is the number the agent
// signed off on. Reopening the calculation later would quietly move the
// goalposts on money somebody has already been asked to account for.
function cashDueFor(userId, period, siteId) {
  const closed = closingFor(userId, period, siteId);
  return closed ? (closed.totals || {}).totalCashCollected || 0
                : buildReport(userId, period, siteId).totalCashCollected;
}

// The whole position for one agent-month: collected, handed in, still held.
function cashPosition(userId, period, siteId) {
  const due = cashDueFor(userId, period, siteId);
  const paid = handedOver(userId, period, siteId);
  return {
    period, userId, siteId: siteId || "",
    due, handedOver: paid,
    outstanding: Math.round((due - paid) * 100) / 100,
    closed: !!closingFor(userId, period, siteId),
  };
}

// Every month this agent has touched, oldest first — traded in, closed,
// or handed money over for. A month can owe nothing and still belong
// here; the caller decides what to show.
function cashPeriods(userId, siteId) {
  const at = (s) => !siteId || (s.siteId || "") === siteId;
  const periods = new Set();
  for (const s of db.sales) {
    if (s.agentId === userId && at(s) && !isReversed(s)) periods.add(monthKey(new Date(s.soldAt)));
  }
  for (const p of db.payments) {
    if (p.receivedBy === userId && at(p)) periods.add(monthKey(new Date(p.receivedAt)));
  }
  for (const c of liveCashouts()) {
    if (c.userId === userId && at(c)) periods.add(c.period);
  }
  for (const c of db.closings) {
    if (c.userId === userId && at(c)) periods.add(c.period);
  }
  return [...periods].sort();
}

// The months still owing money, oldest first. This is what "is anything
// brought forward?" means, and the order is the order to settle in.
const openCashPeriods = (userId, siteId) =>
  cashPeriods(userId, siteId)
    .map((p) => cashPosition(userId, p, siteId))
    .filter((p) => p.outstanding > 0);

// Records a hand-over. `forUserId` is whose takings the money is: an agent
// hands in their own, an administrator may record having received someone
// else's. The rules enforce that distinction; this only carries it.
function recordCashout({ forUserId, siteId, period, amount, method, reference, byUserId }) {
  const value = Math.round(Number(amount) * 100) / 100;
  if (!(value > 0)) return null;
  const owner = userById(forUserId);
  const by = userById(byUserId);
  const cashout = {
    id: newId(),
    userId: forUserId,
    userName: owner ? owner.name : "—",
    siteId: siteId || "",
    period,
    amount: value,
    method,
    reference: String(reference || "").trim(),
    handedOverAt: new Date().toISOString(),
    recordedBy: byUserId,
    recordedByName: by ? by.name : "—",
    // Whether this is the agent's own declaration or an administrator
    // confirming they took the money. The ledger shows which, because they
    // are not the same claim.
    recordedByRole: by && by.role === "admin" ? "admin" : "agent",
  };
  db.cashouts.push(cashout);
  touch("cashouts", cashout);
  save();
  return cashout;
}

/* --- operational expenses ------------------------------------
   Admin-only, append-only expense ledger covering agent salaries,
   monthly data plan subscriptions, licenses, hardware purchases,
   and other operational expenses. Mistakes are voided with a reason
   rather than edited or deleted, and recurring items can be carried
   forward month-to-month via Repeat Monthly. */
const liveExpenses = () => (db.expenses || []).filter((e) => !e.voidedAt);

function prevMonthKey(period) {
  const [y, m] = String(period || monthKey(new Date())).split("-").map(Number);
  if (!y || !m) return monthKey(new Date());
  const d = new Date(y, m - 2, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function expenseDedupeKey(e) {
  return [
    e.category || "",
    e.siteId || "",
    e.staffId || "",
    String(e.title || "").trim().toLowerCase(),
  ].join("|");
}

function expensesInScope(siteId, period = "", category = "all", includeVoided = false) {
  return (db.expenses || []).filter((e) =>
    (includeVoided || !e.voidedAt)
    && (!siteId || (e.siteId || "") === siteId)
    && (!period || e.period === period)
    && (!category || category === "all" || e.category === category));
}

function buildExpenseSummary(period, siteId = "") {
  const items = expensesInScope(siteId, period, "all", false);
  const byCategory = {};
  for (const cat of EXPENSE_CATEGORY_ORDER) {
    const rows = items.filter((e) => e.category === cat);
    byCategory[cat] = {
      count: rows.length,
      total: Math.round(rows.reduce((sum, e) => sum + (Number(e.amount) || 0), 0) * 100) / 100,
    };
  }
  const total = Math.round(items.reduce((sum, e) => sum + (Number(e.amount) || 0), 0) * 100) / 100;
  return {
    period: period || "",
    siteId: siteId || "",
    total,
    count: items.length,
    byCategory,
    items,
  };
}

function recurringExpenseCandidates(targetPeriod, siteId = "") {
  const prev = prevMonthKey(targetPeriod);
  const already = new Set(
    expensesInScope(siteId, targetPeriod, "all", false).map(expenseDedupeKey)
  );
  const prevRows = expensesInScope(siteId, prev, "all", false)
    .filter((e) => e.recurring === true)
    .slice()
    .sort((a, b) => String(b.spentAt || b.createdAt || "").localeCompare(String(a.spentAt || a.createdAt || "")));

  const seen = new Set();
  const candidates = [];
  for (const row of prevRows) {
    const k = expenseDedupeKey(row);
    if (already.has(k) || seen.has(k)) continue;
    seen.add(k);
    candidates.push(row);
  }
  return candidates.sort((a, b) =>
    EXPENSE_CATEGORY_ORDER.indexOf(a.category) - EXPENSE_CATEGORY_ORDER.indexOf(b.category)
    || String(a.title || "").localeCompare(String(b.title || "")));
}

/* --- admin cash pool & audit trail ----------------------------
   Expenses NEVER alter agent balances: cashPosition() only uses
   sales, debt settlements, and agent hand-overs. Operational
   expenses are funded strictly from Admin Cash once cash has been
   received from agents (live cashouts), with a chronological
   audit trail showing inflows, deductions, voids, and running
   admin cash balance.
   ------------------------------------------------------------ */
function adminCashReceived(siteId = "", period = "") {
  const total = cashoutsFor(null, period, siteId)
    .reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
  return Math.round(total * 100) / 100;
}

function adminCashPosition(siteId = "", period = "") {
  const liveInflows = cashoutsFor(null, period, siteId);
  const received = Math.round(
    liveInflows.reduce((sum, c) => sum + (Number(c.amount) || 0), 0) * 100
  ) / 100;
  const expSummary = buildExpenseSummary(period, siteId);
  const expenses = expSummary.total;
  const hasReceivedCash = received > 0;
  // Expense deductions only apply and display on the admin cash side once
  // cash has been received from agents in this scope.
  const deducted = hasReceivedCash ? expenses : 0;
  const netCash = hasReceivedCash
    ? Math.round((received - expenses) * 100) / 100
    : 0;
  return {
    siteId: siteId || "",
    period: period || "",
    received,
    cashoutCount: liveInflows.length,
    expenses,
    expenseCount: expSummary.count,
    byCategory: expSummary.byCategory,
    hasReceivedCash,
    deducted,
    netCash,
  };
}

// Available received Admin Cash that can fund a new expense in `siteId`.
// General expenses (siteId === "") draw from the shop-wide received cash pool.
// Site-allocated expenses require received cash at that site AND within the
// overall shop-wide available Admin Cash pool.
function adminCashAvailableForExpense(siteId = "") {
  const cleanSite = String(siteId || "").trim();
  const shop = adminCashPosition("", "");
  const site = cleanSite ? adminCashPosition(cleanSite, "") : shop;
  const rawAvailable = cleanSite
    ? Math.round(Math.min(site.netCash, shop.netCash) * 100) / 100
    : shop.netCash;
  return {
    siteId: cleanSite,
    siteReceived: site.received,
    shopReceived: shop.received,
    siteExpenses: site.expenses,
    shopExpenses: shop.expenses,
    siteNet: site.netCash,
    shopNet: shop.netCash,
    hasReceivedCash: site.received > 0 && shop.received > 0,
    available: Math.max(0, rawAvailable),
    rawAvailable,
  };
}

function validateExpenseAgainstAdminCash(siteId, amount) {
  const value = Math.round(Number(amount) * 100) / 100;
  const pool = adminCashAvailableForExpense(siteId);
  if (!(value > 0)) {
    return { ok: false, reason: "Enter an amount greater than $0.", pool };
  }
  if (!pool.hasReceivedCash) {
    const scopeText = pool.siteId ? ` for ${siteName(pool.siteId)}` : "";
    return {
      ok: false,
      reason: `No cash has been received from agents${scopeText} yet. Receive cash under Admin → CASH before recording expense deductions.`,
      pool,
    };
  }
  if (value > pool.available + 0.001) {
    const scopeText = pool.siteId ? ` for ${siteName(pool.siteId)}` : "";
    return {
      ok: false,
      reason: `Expense (${money(value)}) exceeds available Admin Cash${scopeText} (${money(pool.available)}). Receive more cash from agents first.`,
      pool,
    };
  }
  return { ok: true, reason: "", pool };
}

function buildAdminCashAuditTrail(siteId = "", period = "") {
  const inflows = (db.cashouts || [])
    .filter((c) => (!siteId || (c.siteId || "") === siteId)
                && (!period || c.period === period))
    .map((c) => ({
      id: c.id,
      kind: "inflow",
      timestamp: c.handedOverAt || "",
      period: c.period || "",
      siteId: c.siteId || "",
      amount: Number(c.amount) || 0,
      signedDelta: c.voidedAt ? 0 : (Number(c.amount) || 0),
      method: c.method || "cash",
      reference: c.reference || "",
      title: `Cash received from ${c.userName || "Agent"}`,
      subtitle: c.recordedByRole === "admin"
        ? `Received by ${c.recordedByName || "Admin"} (admin)`
        : `Handed over by ${c.recordedByName || c.userName || "Agent"}`,
      actor: c.recordedByName || "—",
      actorRole: c.recordedByRole || "agent",
      voidedAt: c.voidedAt || "",
      voidedByName: c.voidedByName || "",
      voidReason: c.voidReason || "",
      raw: c,
    }));

  const deductions = (db.expenses || [])
    .filter((e) => (!siteId || (e.siteId || "") === siteId)
                && (!period || e.period === period))
    .map((e) => ({
      id: e.id,
      kind: "deduction",
      category: e.category || "other",
      timestamp: e.createdAt || e.spentAt || "",
      spentAt: e.spentAt || e.createdAt || "",
      period: e.period || "",
      siteId: e.siteId || "",
      amount: Number(e.amount) || 0,
      signedDelta: e.voidedAt ? 0 : -(Number(e.amount) || 0),
      method: e.method || "cash",
      reference: e.reference || "",
      title: e.title || "Expense",
      subtitle: [
        e.staffName ? `Staff: ${e.staffName} · agent balance unaffected` : "",
        e.notes || "",
      ].filter(Boolean).join(" · "),
      actor: e.recordedByName || "Admin",
      actorRole: "admin",
      voidedAt: e.voidedAt || "",
      voidedByName: e.voidedByName || "",
      voidReason: e.voidReason || "",
      raw: e,
    }));

  // Compute running balance oldest -> newest so each live row reflects the
  // exact Admin Cash balance after that event, then display newest-first.
  const asc = [...inflows, ...deductions].sort((a, b) =>
    String(a.timestamp).localeCompare(String(b.timestamp))
    || (a.kind === "inflow" ? -1 : 1)
    || String(a.id).localeCompare(String(b.id))
  );

  let running = 0;
  for (const row of asc) {
    if (!row.voidedAt) {
      running = Math.round((running + row.signedDelta) * 100) / 100;
      row.runningBalance = running;
    } else {
      row.runningBalance = null;
    }
  }

  return {
    entries: asc.reverse(),
    endingBalance: running,
  };
}

function recordExpense({ category, title, staffId, siteId, period, spentAt, amount, method, reference, recurring, notes, byUserId }) {
  const cat = EXPENSE_CATEGORIES[category] ? category : "other";
  const cleanTitle = String(title || "").trim().slice(0, 120);
  const value = Math.round(Number(amount) * 100) / 100;
  const cleanSiteId = String(siteId || "").slice(0, 64);
  if (!cleanTitle || !(value > 0)) return null;

  // Enforce received-cash gate at the ledger layer: expenses may only be
  // recorded against Admin Cash already received from agents.
  const funding = validateExpenseAgainstAdminCash(cleanSiteId, value);
  if (!funding.ok) return null;

  const cleanPeriod = /^\d{4}-\d{2}$/.test(String(period || ""))
    ? String(period)
    : monthKey(spentAt ? new Date(spentAt) : new Date());
  const staff = cat === "salaries" && staffId ? userById(staffId) : null;
  const by = userById(byUserId);
  const now = new Date().toISOString();
  const cleanMethod = PAY_METHODS[method] ? method : "cash";

  const expense = {
    id: newId(),
    category: cat,
    title: cleanTitle,
    staffId: staff ? staff.id : "",
    staffName: staff ? String(staff.name || "").slice(0, 80) : "",
    siteId: cleanSiteId,
    period: cleanPeriod,
    spentAt: spentAt || now,
    amount: value,
    method: cleanMethod,
    reference: String(reference || "").trim().slice(0, 80),
    recurring: Boolean(recurring),
    notes: String(notes || "").trim().slice(0, 240),
    recordedBy: byUserId,
    recordedByName: by ? String(by.name || "Admin").slice(0, 80) : "Admin",
    createdAt: now,
  };

  db.expenses.push(expense);
  touch("expenses", expense);
  save();
  return expense;
}

function voidExpense(expenseId, reason, byUserId) {
  const exp = (db.expenses || []).find((x) => x.id === expenseId);
  const cleanReason = String(reason || "").trim().slice(0, 200);
  if (!exp || exp.voidedAt || !cleanReason) return null;
  const by = userById(byUserId);
  Object.assign(exp, {
    voidedAt: new Date().toISOString(),
    voidedBy: byUserId,
    voidedByName: by ? String(by.name || "Admin").slice(0, 80) : "Admin",
    voidReason: cleanReason,
  });
  touch("expenses", exp);
  save();
  return exp;
}

// The month-end picture for one operator (or all, when userId is null).
function buildReport(userId, period, siteId) {
  const sales = db.sales.filter((s) =>
    (!userId || s.agentId === userId) && inSite(s, siteId)
    && inPeriod(s.soldAt, period) && !isReversed(s));
  const payments = db.payments.filter((p) =>
    (!userId || p.receivedBy === userId) && inPeriod(p.receivedAt, period) &&
    (!siteId || (accountById(p.accountId) || {}).siteId === siteId));

  const cashSales = sales.filter((s) => s.pay === "cash");
  const creditSales = sales.filter((s) => s.pay === "credit");

  const cashSalesTotal = cashSales.reduce((sum, s) => sum + s.price, 0);
  const creditIssued = creditSales.reduce((sum, s) => sum + s.price, 0);
  const debtCollected = payments.reduce((sum, p) => sum + p.amount, 0);
  // How much of this period's own credit is still unpaid, as of now.
  const unpaidFromPeriod = creditSales.reduce((sum, s) => sum + saleOutstanding(s), 0);

  const byType = {};
  for (const t of TYPE_ORDER) {
    const rows = sales.filter((s) => s.type === t);
    byType[t] = { count: rows.length, total: rows.reduce((sum, s) => sum + s.price, 0) };
  }
  const byMethod = {};
  for (const m of Object.keys(PAY_METHODS)) {
    byMethod[m] = payments.filter((p) => p.method === m).reduce((sum, p) => sum + p.amount, 0);
  }

  return {
    period, userId: userId || null, siteId: siteId || "",
    salesCount: sales.length,
    cashCount: cashSales.length, cashSalesTotal,
    creditCount: creditSales.length, creditIssued,
    paymentsCount: payments.length, debtCollected,
    totalCashCollected: cashSalesTotal + debtCollected,
    unpaidFromPeriod,
    outstandingNow: totalOutstanding(siteId),
    byType, byMethod,
  };
}

/* ------------------------------------------------------------
   Toasts & dialogs
   ------------------------------------------------------------ */
function toast(msg, kind = "ok") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 350);
  }, 3600);
}

function confirmDlg(message) {
  return new Promise((resolve) => {
    const modal = $("#modal-confirm");
    $("#confirm-msg").textContent = message;
    modal.hidden = false;
    const done = (val) => {
      modal.hidden = true;
      $("#confirm-yes").onclick = $("#confirm-no").onclick = modal.onclick = null;
      resolve(val);
    };
    $("#confirm-yes").onclick = () => done(true);
    $("#confirm-no").onclick = () => done(false);
    modal.onclick = (e) => { if (e.target === modal) done(false); };
  });
}

/* ------------------------------------------------------------
   Chips
   ------------------------------------------------------------ */
const typeChip = (type) => {
  const t = VTYPES[type] || { label: type, chip: "" };
  return `<span class="chip ${t.chip}"><i></i>${t.label}</span>`;
};
const payChip = (pay) => pay === "cash"
  ? `<span class="chip chip-cash"><i></i>CASH</span>`
  : `<span class="chip chip-credit"><i></i>CREDIT</span>`;
const roleChip = (role, userOrCode) => {
  const code = typeof userOrCode === "string"
    ? userOrCode
    : (userOrCode && userOrCode.code) || "";
  if (String(code).toUpperCase() === OWNER_CODE) {
    return `<span class="chip chip-owner"><i></i>OWNER</span>`;
  }
  return role === "admin"
    ? `<span class="chip chip-admin"><i></i>ADMIN</span>`
    : `<span class="chip chip-agent"><i></i>AGENT</span>`;
};
const statusChip = (status) => status === "active"
  ? `<span class="chip chip-ok"><i></i>ACTIVE</span>`
  : `<span class="chip chip-off"><i></i>INACTIVE</span>`;
const expenseCategoryChip = (cat) => {
  const c = EXPENSE_CATEGORIES[cat] || { short: String(cat || "OTHER").toUpperCase(), chip: "chip-off" };
  return `<span class="chip ${c.chip}"><i></i>${esc(c.short)}</span>`;
};

/* ------------------------------------------------------------
   CSV
   ------------------------------------------------------------ */
function csvCell(v) {
  let s = String(v ?? "");
  if (/^[=+\-@]/.test(s)) s = "'" + s;     // spreadsheet-injection guard
  return `"${s.replace(/"/g, '""')}"`;
}
function downloadCSV(filename, rows) {
  const body = rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF" + body], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}
