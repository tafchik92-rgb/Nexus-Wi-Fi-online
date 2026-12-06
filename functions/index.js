/* ============================================================
   NEXUS//POS — Cloud Functions
   Everything the client must not be trusted with: PIN verification,
   staff provisioning and role claims.

   Selling is not here on purpose. A till claims a voucher with a Firestore
   transaction the security rules police, which is one round trip instead of
   two and puts the guarantee in the database rather than in code a client
   could route around.
   ============================================================ */
"use strict";

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const crypto = require("crypto");

initializeApp();

// The project's Firestore may be a NAMED database rather than "(default)".
// The Admin SDK defaults to "(default)", so without this the functions read
// and write a database nobody else is using.
//
// FIRESTORE_DATABASE_ID overrides it whenever it is set at all — including to
// an empty string, which means "(default)".
//
// Under the emulator the default flips to "(default)": an emulated project has
// only that one database, so carrying the production id across would put these
// functions in a database the tests and the client never look at, and every
// check would fail as a missing document rather than a real fault.
const PROD_DATABASE_ID = "ai-studio-nexuswifi-c56b2e13-8e06-41aa-bd40-1bd12d4dfe0f";
const DATABASE_ID = process.env.FIRESTORE_DATABASE_ID !== undefined
  ? process.env.FIRESTORE_DATABASE_ID
  : (process.env.FUNCTIONS_EMULATOR === "true" ? "" : PROD_DATABASE_ID);
const dbf = () => (DATABASE_ID ? getFirestore(DATABASE_ID) : getFirestore());

/* ------------------------------------------------------------
   PIN & setup-code hashing — scrypt (Node built-in KDF, no dependency)
   ------------------------------------------------------------ */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashSecret(secret, salt) {
  return crypto.scryptSync(String(secret), salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
  }).toString("hex");
}

function makePinRecord(pin) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, hash: hashSecret(pin, salt), algo: "scrypt", updatedAt: FieldValue.serverTimestamp() };
}

// Constant-time compare so a wrong secret never leaks position via timing.
function secretMatches(secret, record) {
  if (!record || !record.hash || !record.salt) return false;
  const candidate = Buffer.from(hashSecret(secret, record.salt), "hex");
  const stored = Buffer.from(record.hash, "hex");
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}

const pinMatches = secretMatches;
const validPin = (pin) => typeof pin === "string" && /^\d{4,8}$/.test(pin);

// Normalise organisation setup codes so dashes, spaces and letter case never
// cause false typos while preserving the full entropy of the code.
function normalizeAuthCode(raw) {
  return String(raw == null ? "" : raw)
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .slice(0, 64);
}

function constantTimeStringEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function readMillis(val) {
  if (!val) return 0;
  if (typeof val.toMillis === "function") return val.toMillis();
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const t = Date.parse(val);
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
}

/* ------------------------------------------------------------
   Error translation.

   An unhandled throw surfaces in the browser as a bare "internal",
   which tells an operator nothing. Wrap every handler so real faults
   arrive as the specific thing to go and fix — the two that bite on a
   first deploy are Firestore not being created yet, and the runtime
   service account lacking permission to sign custom tokens.
   ------------------------------------------------------------ */
function translate(err) {
  if (err instanceof HttpsError) return err;
  const msg = String((err && err.message) || err || "");
  const code = (err && err.code) || "";

  if (/iam\.serviceAccounts\.signBlob|signBlob|Permission.*denied.*sign/i.test(msg)) {
    return new HttpsError("failed-precondition",
      "This project cannot sign sign-in tokens yet. Grant the functions service account the " +
      "'Service Account Token Creator' role and enable the IAM Service Account Credentials API, " +
      "then try again. Re-running deploy.sh does both.");
  }
  if (/NOT_FOUND|database.*does not exist|5 NOT_FOUND/i.test(msg) || code === 5) {
    return new HttpsError("failed-precondition",
      "No Firestore database in this project. Create one in the Firebase console " +
      "(Build → Firestore Database → Create database) and try again.");
  }
  if (/PERMISSION_DENIED|7 PERMISSION_DENIED/i.test(msg) || code === 7) {
    return new HttpsError("failed-precondition",
      "The functions service account is missing permission to read or write Firestore. " +
      "Grant it the 'Cloud Datastore User' role and try again.");
  }
  if (/CONFIGURATION_NOT_FOUND|identitytoolkit|auth\/configuration/i.test(msg)) {
    return new HttpsError("failed-precondition",
      "Authentication is not enabled on this project. In the Firebase console open " +
      "Authentication → Get started and enable the Anonymous provider, then try again.");
  }
  console.error("Unhandled function error:", err);
  return new HttpsError("internal", `Unexpected server error: ${msg.slice(0, 300)}`);
}

// Wraps a callable so failures arrive as something actionable.
const guard = (handler) => async (req) => {
  try {
    return await handler(req);
  } catch (err) {
    throw translate(err);
  }
};
const clean = (s, max = 60) => String(s == null ? "" : s).trim().slice(0, max);

/* ------------------------------------------------------------
   Lockout — blunt but effective against PIN & setup-code guessing
   ------------------------------------------------------------ */
const MAX_ATTEMPTS = 5;
const LOCK_MS = 5 * 60 * 1000;
const SETUP_MAX_ATTEMPTS = 5;
const SETUP_LOCK_MS = 15 * 60 * 1000;

const OWNER_CODE = "ADM-01";
const ADMIN_PRIV_KEYS = [
  "manage_team", "manage_vouchers", "manage_sites", "manage_credit",
  "reverse_sales", "view_reports", "manage_cashouts", "manage_expenses", "manage_cloud",
];
const AGENT_PRIV_KEYS = [
  "sell_credit", "settle_credit", "merge_clients", "record_cashout", "close_month",
];

function sanitizePrivileges(role, raw) {
  const allowed = role === "admin" ? ADMIN_PRIV_KEYS : AGENT_PRIV_KEYS;
  if (!Array.isArray(raw)) return allowed.slice();
  const set = new Set(allowed);
  return [...new Set(raw.filter((k) => typeof k === "string" && set.has(k)))].slice(0, 20);
}

/* ------------------------------------------------------------
   shopStatus — public boolean-only probe used by the login screen
   to hide "set up a new shop" automatically once a shop exists.
   Returns zero staff data, counts, or credentials.
   ------------------------------------------------------------ */
const CALL_OPTS = { invoker: "public", cors: true };

exports.shopStatus = onCall(CALL_OPTS, guard(async () => {
  const db = dbf();
  const [staffSnap, setupSnap] = await Promise.all([
    db.collection("staff").limit(1).get(),
    db.collection("setupAuth").doc("bootstrap").get(),
  ]);
  if (!staffSnap.empty) {
    return { initialized: true, setupAuthorized: false };
  }
  const rec = setupSnap.exists ? setupSnap.data() : null;
  const now = Date.now();
  const expiresAt = readMillis(rec && rec.expiresAt);
  const notExpired = !expiresAt || expiresAt > now;
  const hasDocCode = !!(rec && rec.hash && rec.salt && !rec.usedAt && notExpired);
  const hasEnvCode = normalizeAuthCode(process.env.ORG_SETUP_CODE).length >= 6;
  return { initialized: false, setupAuthorized: hasDocCode || hasEnvCode };
}));

/* ------------------------------------------------------------
   bootstrap — creates the founding administrator.
   Requires a valid, unexpired, single-use organisation authorisation
   code (checked server-side) and only works while no staff exist.
   ------------------------------------------------------------ */
exports.bootstrap = onCall(CALL_OPTS, guard(async (req) => {
  const db = dbf();
  const name = clean(req.data && req.data.name);
  const code = clean(req.data && req.data.code, 12).toUpperCase();
  const pin = req.data && req.data.pin;
  const siteName = clean(req.data && req.data.siteName, 50) || "Main Shop";
  const authCode = normalizeAuthCode(req.data && req.data.authCode);

  if (!name || !code) throw new HttpsError("invalid-argument", "Name and staff code are required.");
  if (!validPin(pin)) throw new HttpsError("invalid-argument", "PIN must be 4–8 digits.");
  if (!authCode) {
    throw new HttpsError("invalid-argument", "Organisation authorisation code is required.");
  }

  const existing = await db.collection("staff").limit(1).get();
  if (!existing.empty) {
    throw new HttpsError("failed-precondition", "This shop is already set up. Ask an administrator for an account.");
  }

  const setupRef = db.collection("setupAuth").doc("bootstrap");
  const setupSnap = await setupRef.get();
  const rec = setupSnap.exists ? setupSnap.data() : null;
  const now = Date.now();

  const lockedUntil = readMillis(rec && rec.lockedUntil);
  if (lockedUntil > now) {
    const mins = Math.ceil((lockedUntil - now) / 60000);
    throw new HttpsError("resource-exhausted",
      `Too many invalid authorisation attempts. Try again in ${mins} minute(s).`);
  }

  if (rec && rec.usedAt) {
    throw new HttpsError("failed-precondition",
      "This setup authorisation code has already been used. Request a new code from your organisation.");
  }

  const hasDocCode = !!(rec && rec.hash && rec.salt);
  const envCode = normalizeAuthCode(process.env.ORG_SETUP_CODE);
  const hasEnvCode = envCode.length >= 6;

  if (!hasDocCode && !hasEnvCode) {
    throw new HttpsError("failed-precondition",
      "Shop setup is locked. Ask your organisation to issue a setup authorisation code before setting up this shop.");
  }

  if (hasDocCode) {
    const expiresAt = readMillis(rec.expiresAt);
    if (expiresAt && expiresAt <= now) {
      throw new HttpsError("failed-precondition",
        "This setup authorisation code has expired. Request a new code from your organisation.");
    }
  }

  const matched = hasDocCode
    ? secretMatches(authCode, rec)
    : constantTimeStringEqual(authCode, envCode);

  if (!matched) {
    const failed = ((rec && rec.failedAttempts) || 0) + 1;
    const update = { failedAttempts: failed, lastFailedAt: FieldValue.serverTimestamp() };
    if (failed >= SETUP_MAX_ATTEMPTS) {
      update.lockedUntil = new Date(now + SETUP_LOCK_MS);
      update.failedAttempts = 0;
    }
    await setupRef.set(update, { merge: true });
    throw new HttpsError("permission-denied", "Invalid organisation authorisation code.");
  }

  const staffRef = db.collection("staff").doc();
  const siteRef = db.collection("sites").doc();

  await db.runTransaction(async (tx) => {
    const [txStaff, txSetup] = await Promise.all([
      tx.get(db.collection("staff").limit(1)),
      tx.get(setupRef),
    ]);
    if (!txStaff.empty || (txSetup.exists && txSetup.data().usedAt)) {
      throw new HttpsError("failed-precondition",
        "This shop is already set up. Ask an administrator for an account.");
    }
    tx.set(siteRef, {
      name: siteName, code: "S-01", status: "active", createdAt: FieldValue.serverTimestamp(),
    });
    tx.set(staffRef, {
      name, code, role: "admin", siteIds: [], privileges: ADMIN_PRIV_KEYS.slice(),
      status: "active", createdAt: FieldValue.serverTimestamp(),
    });
    tx.set(db.collection("staffAuth").doc(staffRef.id), makePinRecord(pin));
    tx.set(setupRef, {
      hash: null,
      salt: null,
      usedAt: FieldValue.serverTimestamp(),
      usedByStaffId: staffRef.id,
      usedByCode: code,
      failedAttempts: 0,
      lockedUntil: null,
    }, { merge: true });
  });

  return { ok: true, staffId: staffRef.id, siteId: siteRef.id };
}));

/* ------------------------------------------------------------
   signIn — the only place a PIN is ever checked
   ------------------------------------------------------------ */
exports.signIn = onCall(CALL_OPTS, guard(async (req) => {
  const db = dbf();
  const code = clean(req.data && req.data.code, 12).toUpperCase();
  const pin = req.data && req.data.pin;
  if (!code || !pin) throw new HttpsError("invalid-argument", "Staff code and PIN are required.");

  const snap = await db.collection("staff").where("code", "==", code).limit(1).get();
  // Same message whether the code or the PIN was wrong — don't confirm codes.
  const reject = () => new HttpsError("permission-denied", "Incorrect staff code or PIN.");
  if (snap.empty) throw reject();

  const staffDoc = snap.docs[0];
  const staff = staffDoc.data();
  if (staff.status !== "active") {
    throw new HttpsError("permission-denied", "That account is suspended. Ask an administrator.");
  }

  const authRef = db.collection("staffAuth").doc(staffDoc.id);
  const authSnap = await authRef.get();
  const record = authSnap.exists ? authSnap.data() : null;
  if (!record || !record.hash) {
    throw new HttpsError("failed-precondition", "No PIN set for this account. An administrator must reset it.");
  }

  const now = Date.now();
  const lockedUntil = record.lockedUntil ? record.lockedUntil.toMillis() : 0;
  if (lockedUntil > now) {
    const mins = Math.ceil((lockedUntil - now) / 60000);
    throw new HttpsError("resource-exhausted", `Too many failed attempts. Try again in ${mins} minute(s).`);
  }

  if (!pinMatches(pin, record)) {
    const failed = (record.failedAttempts || 0) + 1;
    const update = { failedAttempts: failed, lastFailedAt: FieldValue.serverTimestamp() };
    if (failed >= MAX_ATTEMPTS) {
      update.lockedUntil = new Date(now + LOCK_MS);
      update.failedAttempts = 0;
    }
    await authRef.set(update, { merge: true });
    throw reject();
  }

  await authRef.set({ failedAttempts: 0, lockedUntil: null, lastLoginAt: FieldValue.serverTimestamp() }, { merge: true });

  // Role and site scope travel in the token; the rules read them from there,
  // so a client cannot widen its own access.
  const token = await getAuth().createCustomToken(staffDoc.id, {
    role: staff.role === "admin" ? "admin" : "agent",
    siteIds: Array.isArray(staff.siteIds) ? staff.siteIds.slice(0, 40) : [],
    code: staff.code,
  });

  return { token, staff: { id: staffDoc.id, name: staff.name, code: staff.code, role: staff.role, siteIds: staff.siteIds || [] } };
}));

/* ------------------------------------------------------------
   Staff provisioning (admin only)
   ------------------------------------------------------------ */
async function requireAdmin(req) {
  if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const db = dbf();
  // Re-read the record rather than trusting the token's role claim, so a
  // demoted admin loses access without waiting for their token to expire.
  const doc = await db.collection("staff").doc(req.auth.uid).get();
  if (!doc.exists || doc.data().role !== "admin" || doc.data().status !== "active") {
    throw new HttpsError("permission-denied", "Administrators only.");
  }
  return doc;
}

exports.createStaff = onCall(CALL_OPTS, guard(async (req) => {
  const callerDoc = await requireAdmin(req);
  const callerIsOwner = String((callerDoc.data() && callerDoc.data().code) || "").toUpperCase() === OWNER_CODE;
  const db = dbf();
  const name = clean(req.data && req.data.name);
  const code = clean(req.data && req.data.code, 12).toUpperCase();
  const role = (req.data && req.data.role) === "admin" ? "admin" : "agent";
  const pin = req.data && req.data.pin;
  const siteIds = role === "admin"
    ? []
    : (Array.isArray(req.data && req.data.siteIds) ? req.data.siteIds.slice(0, 40) : []);
  const privileges = sanitizePrivileges(role, req.data && req.data.privileges);

  if (!name || !code) throw new HttpsError("invalid-argument", "Name and staff code are required.");
  if (code === OWNER_CODE) {
    throw new HttpsError("permission-denied", `${OWNER_CODE} is reserved for the Main Organisation Owner.`);
  }
  if (role === "admin" && !callerIsOwner) {
    throw new HttpsError("permission-denied",
      `Only ${OWNER_CODE} (Main Organisation Owner) can create Administrator accounts.`);
  }
  if (!validPin(pin)) throw new HttpsError("invalid-argument", "PIN must be 4–8 digits.");
  if (role === "agent" && siteIds.length === 0) {
    throw new HttpsError("invalid-argument", "Assign the agent to at least one site.");
  }

  const clash = await db.collection("staff").where("code", "==", code).limit(1).get();
  if (!clash.empty) throw new HttpsError("already-exists", `Code ${code} is already assigned.`);

  const ref = db.collection("staff").doc();
  await db.batch()
    .set(ref, { name, code, role, siteIds, privileges, status: "active", createdAt: FieldValue.serverTimestamp() })
    .set(db.collection("staffAuth").doc(ref.id), makePinRecord(pin))
    .commit();

  return { ok: true, staffId: ref.id };
}));

// Change your own PIN — current PIN required.
exports.changePin = onCall(CALL_OPTS, guard(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const db = dbf();
  const { currentPin, newPin } = req.data || {};
  if (!validPin(newPin)) throw new HttpsError("invalid-argument", "New PIN must be 4–8 digits.");

  const ref = db.collection("staffAuth").doc(req.auth.uid);
  const snap = await ref.get();
  if (snap.exists && snap.data().hash && !pinMatches(currentPin, snap.data())) {
    throw new HttpsError("permission-denied", "Current PIN is incorrect.");
  }
  await ref.set(makePinRecord(newPin), { merge: true });
  return { ok: true };
}));

// Admin resets someone else's PIN; the generated PIN is returned once.
exports.resetPin = onCall(CALL_OPTS, guard(async (req) => {
  const callerDoc = await requireAdmin(req);
  const callerIsOwner = String((callerDoc.data() && callerDoc.data().code) || "").toUpperCase() === OWNER_CODE;
  const db = dbf();
  const staffId = clean(req.data && req.data.staffId, 60);
  if (!staffId) throw new HttpsError("invalid-argument", "staffId is required.");
  const staffSnap = await db.collection("staff").doc(staffId).get();
  if (!staffSnap.exists) throw new HttpsError("not-found", "No such staff member.");
  const target = staffSnap.data() || {};
  if (String(target.code || "").toUpperCase() === OWNER_CODE) {
    throw new HttpsError("permission-denied",
      `The Main Organisation Owner (${OWNER_CODE}) PIN cannot be reset by another user.`);
  }
  if (target.role === "admin" && !callerIsOwner) {
    throw new HttpsError("permission-denied",
      `Only ${OWNER_CODE} (Main Organisation Owner) can reset an Administrator's PIN.`);
  }

  const pin = String(crypto.randomInt(1000, 10000));
  await db.collection("staffAuth").doc(staffId).set(
    Object.assign(makePinRecord(pin), { failedAttempts: 0, lockedUntil: null }), { merge: true });
  return { ok: true, pin };
}));
