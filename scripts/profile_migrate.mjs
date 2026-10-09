import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Fixed legacy v10 key; no Local State or OS keyring is consulted. */
export function deriveKeyV10() {
  return crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
}

/** Decode the migration format: v10 + 16-byte IV + AES-128-CBC ciphertext. */
export function decryptCookieValue(encryptedValue, key) {
  const buffer = Buffer.from(encryptedValue);
  const prefix = buffer.subarray(0, 3).toString('ascii');
  if (prefix === 'v11') {
    throw new Error('v11 cookie requires OS-backed key (libsecret); cannot decrypt in container without a keyring');
  }
  if (prefix !== 'v10') {
    throw new Error(`Unknown encryption prefix: ${prefix}`);
  }

  const iv = buffer.subarray(3, 19);
  const ciphertext = buffer.subarray(19);
  if (iv.length !== 16 || ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error('Invalid v10 cookie: expected a 16-byte IV and non-empty AES-CBC ciphertext in 16-byte blocks');
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  let plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  // Task 6's schema-v24 migration format marks its 3-byte domain hash with 0x80.
  // Strip the binary bytes before UTF-8 conversion and URL decoding.
  if (plaintext.length >= 3 && plaintext[0] === 0x80) {
    plaintext = plaintext.subarray(3);
  }
  return decodeURIComponent(plaintext.toString('utf8'));
}

/** Convert already decrypted rows to the BidiClient.setCookie(cookies) shape. */
export function toBiDiCookies(rows) {
  const sameSites = { 0: 'none', 1: 'lax', 2: 'strict' };
  return rows.map(row => ({
    name: row.name,
    value: row.value,
    domain: row.host_key.replace(/^\./, ''),
    path: row.path || '/',
    secure: !!row.is_secure,
    httpOnly: !!row.is_httponly,
    expiry: Math.floor(row.expires / 1_000_000),
    sameSite: sameSites[row.samesite],
  }));
}

function openReadOnlyDatabase(cookiesPath) {
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch (error) {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
    const Database = require('better-sqlite3');
    return new Database(cookiesPath, { readonly: true, fileMustExist: true });
  }
  return new sqlite.DatabaseSync(cookiesPath, { readOnly: true });
}

/**
 * Read-only export: never connect to a browser or write the Chromium profile.
 * Task 9's live E2E owns injection: await bidi.setCookie(exportedCookies).
 * Expiry follows Task 6's supplied microseconds-to-seconds mapping.
 */
export function decryptChromiumCookies(cookiesPath) {
  const db = openReadOnlyDatabase(cookiesPath);
  try {
    const key = deriveKeyV10();
    const rows = db.prepare('SELECT * FROM cookies').all();
    const decrypted = rows.map(row => ({
      ...row,
      // Unencrypted/empty cookies can have an empty encrypted_value blob.
      value: row.encrypted_value?.length
        ? decryptCookieValue(row.encrypted_value, key) : row.value,
    }));
    return toBiDiCookies(decrypted);
  } finally {
    db.close();
  }
}
