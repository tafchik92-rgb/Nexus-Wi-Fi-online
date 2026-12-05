#!/usr/bin/env node
/* ============================================================
   NEXUS//POS — Organisation Setup Authorisation Code Issuer

   Generates a single-use, expiring organisation authorisation code,
   writes ONLY its salted scrypt hash to `setupAuth/bootstrap` in
   Firestore, and prints the plaintext code once for HQ to hand to
   an authorised shop founder.

   Usage:
     node scripts/issue-setup-code.mjs
     node scripts/issue-setup-code.mjs --hours 24 --label "Branch 02"
     node scripts/issue-setup-code.mjs --code NXS-TEST-1234-ABCD
     FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/issue-setup-code.mjs --project nexus-pos-fn-test --database ""
   ============================================================ */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromFunctions = createRequire(path.join(ROOT, "functions", "package.json"));
const { initializeApp, applicationDefault } = requireFromFunctions("firebase-admin/app");
const { getFirestore, FieldValue } = requireFromFunctions("firebase-admin/firestore");

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
// Unambiguous alphabet (no 0/O/1/I) so codes are easy to read aloud or type.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function argValue(flag, fallback = undefined) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return fallback;
  return process.argv[idx + 1];
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

function normalizeAuthCode(raw) {
  return String(raw == null ? "" : raw)
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .slice(0, 64);
}

function generateReadableCode() {
  const bytes = crypto.randomBytes(12);
  let chars = "";
  for (let i = 0; i < 12; i++) {
    chars += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return `NXS-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

function hashSecret(secret, salt) {
  return crypto.scryptSync(String(secret), salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
  }).toString("hex");
}

function readDefaultProject() {
  try {
    const rc = JSON.parse(fs.readFileSync(path.join(ROOT, ".firebaserc"), "utf8"));
    return (rc && rc.projects && rc.projects.default) || "";
  } catch (_) {
    return "";
  }
}

function readDefaultDatabaseId() {
  if (process.env.FIRESTORE_EMULATOR_HOST) return "";
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "firebase.json"), "utf8"));
    return (cfg && cfg.firestore && cfg.firestore.database) || "";
  } catch (_) {
    return "";
  }
}

if (hasFlag("-h") || hasFlag("--help")) {
  console.log([
    "Usage: node scripts/issue-setup-code.mjs [options]",
    "",
    "Options:",
    "  --hours <N>       Hours until expiry (default: 48, 0 = no expiry)",
    "  --label <text>    Optional note stored alongside the hash",
    "  --code <value>    Use a specific code instead of generating one",
    "  --project <id>    Firebase project ID (defaults to .firebaserc)",
    "  --database <id>   Firestore database ID (defaults to firebase.json)",
  ].join("\n"));
  process.exit(0);
}

const projectId = argValue("--project", process.env.GCLOUD_PROJECT || readDefaultProject());
const databaseId = argValue("--database", process.env.FIRESTORE_DATABASE_ID ?? readDefaultDatabaseId());
const hours = Number(argValue("--hours", "48"));
const label = String(argValue("--label", "HQ first-run authorisation")).trim().slice(0, 120);
const plainCode = argValue("--code") || generateReadableCode();
const normalized = normalizeAuthCode(plainCode);

if (normalized.length < 6) {
  console.error("Error: authorisation code must contain at least 6 alphanumeric characters.");
  process.exit(1);
}
if (!Number.isFinite(hours) || hours < 0) {
  console.error("Error: --hours must be a non-negative number.");
  process.exit(1);
}

const initOpts = projectId ? { projectId } : {};
if (!process.env.FIRESTORE_EMULATOR_HOST) {
  initOpts.credential = applicationDefault();
}
initializeApp(initOpts);

const db = databaseId ? getFirestore(databaseId) : getFirestore();

const existingStaff = await db.collection("staff").limit(1).get();
if (!existingStaff.empty) {
  console.error("Refusing to issue a first-run setup code: this shop already has staff accounts.");
  process.exit(1);
}

const salt = crypto.randomBytes(16).toString("hex");
const hash = hashSecret(normalized, salt);
const expiresAt = hours > 0 ? new Date(Date.now() + hours * 3600 * 1000) : null;

await db.collection("setupAuth").doc("bootstrap").set({
  hash,
  salt,
  algo: "scrypt",
  label,
  issuedAt: FieldValue.serverTimestamp(),
  expiresAt,
  usedAt: null,
  usedByStaffId: null,
  usedByCode: null,
  failedAttempts: 0,
  lockedUntil: null,
});

console.log("");
console.log("NEXUS//POS — Organisation Setup Authorisation Code Issued");
console.log("---------------------------------------------------------");
console.log(`  Project  : ${projectId || "(default)"}`);
console.log(`  Database : ${databaseId || "(default)"}`);
console.log(`  Code     : ${plainCode}`);
console.log(`  Expires  : ${expiresAt ? expiresAt.toISOString() : "Never (single-use)"}`);
console.log(`  Label    : ${label}`);
console.log("---------------------------------------------------------");
console.log("Share this code privately with the authorised shop founder.");
console.log("It is shown once, stored only as a salted hash, and expires on first use.");
console.log("");
