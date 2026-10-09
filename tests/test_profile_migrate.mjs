import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  deriveKeyV10, decryptCookieValue, toBiDiCookies, decryptChromiumCookies,
} from '../scripts/profile_migrate.mjs';

// Construct vectors locally; no browser, profile volume, network, or cookie injection.
function encryptV10(plaintext, iv = Buffer.alloc(16, 0x20)) {
  const key = crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([
    Buffer.from('v10'), cipher.update(plaintext), cipher.final(),
  ]);
}

function row(overrides = {}) {
  return {
    host_key: '.swagbucks.com', name: 'session', value: 'abc', path: '/account',
    is_secure: 1, is_httponly: 1, expires_utc: 13_344_473_600_987_654n, samesite: 1,
    ...overrides,
  };
}

function sqliteFixture(t, rows) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-migrate-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cookiesPath = path.join(directory, 'Cookies');
  const db = new DatabaseSync(cookiesPath);
  try {
    db.exec(`CREATE TABLE cookies (
      host_key TEXT, name TEXT, value TEXT, path TEXT, is_secure INTEGER,
      is_httponly INTEGER, expires_utc INTEGER, samesite INTEGER, encrypted_value BLOB
    )`);
    const insert = db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const cookie of rows) {
      insert.run(cookie.host_key, cookie.name, cookie.value, cookie.path,
        cookie.is_secure, cookie.is_httponly, cookie.expires_utc, cookie.samesite,
        cookie.encrypted_value);
    }
  } finally {
    db.close();
  }
  return cookiesPath;
}

const v11Error = 'v11 cookie requires OS-backed key (libsecret); cannot decrypt in container without a keyring';

test('deriveKeyV10 returns the fixed 16-byte PBKDF2 key', () => {
  const key = deriveKeyV10();
  assert.ok(Buffer.isBuffer(key));
  assert.equal(key.length, 16);
  assert.deepEqual(key, crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1'));
});

test('decryptCookieValue uses the fixed 16-space IV with ciphertext immediately after v10', () => {
  for (const plaintext of ['', 'abc', 'session-token-abc', 'literal+value/你好😀', '100% done']) {
    assert.equal(decryptCookieValue(encryptV10(Buffer.from(plaintext)), deriveKeyV10()), plaintext);
  }
});

test('decryptCookieValue URL-decodes decrypted UTF-8 plaintext', () => {
  const value = 'token=hello world/你好😀';
  assert.equal(decryptCookieValue(encryptV10(Buffer.from(encodeURIComponent(value))), deriveKeyV10()), value);
});

test('toBiDiCookies maps a decrypted row to the exact BiDi cookie shape', () => {
  assert.deepEqual(toBiDiCookies([row()]), [{
    name: 'session', value: 'abc', domain: 'swagbucks.com', path: '/account',
    secure: true, httpOnly: true, expiry: 1_700_000_000, sameSite: 'lax',
  }]);
  assert.equal(Object.hasOwn(toBiDiCookies([row()])[0], 'expires'), false);
});

test('decryptCookieValue strips and validates the full SHA-256 domain hash only for schema v24', () => {
  const hostKey = '.swagbucks.com';
  const hash = crypto.createHash('sha256').update(hostKey).digest();
  for (const value of ['', 'session%3Dhello%20world']) {
    const encrypted = encryptV10(Buffer.concat([hash, Buffer.from(value)]));
    assert.equal(decryptCookieValue(encrypted, deriveKeyV10(), { schemaVersion: 24, hostKey }),
      value ? 'session=hello world' : '');
    assert.throws(() => decryptCookieValue(encrypted, deriveKeyV10(), { schemaVersion: 24, hostKey: 'wrong.com' }), /domain hash/);
  }
  // Legacy values beginning with a high byte must not be mistaken for a v24 marker.
  assert.equal(decryptCookieValue(encryptV10(Buffer.from('long legacy cookie stays intact')), deriveKeyV10()), 'long legacy cookie stays intact');
});

test('decryptCookieValue rejects v11 with a clear OS-backed key error', () => {
  assert.throws(() => decryptCookieValue(Buffer.from('v11encrypted'), deriveKeyV10()), { message: v11Error });
});

test('decryptCookieValue rejects unknown encryption prefixes', () => {
  assert.throws(() => decryptCookieValue(Buffer.from('v20encrypted'), deriveKeyV10()),
    { message: 'Unknown encryption prefix: v20' });
});

test('decryptCookieValue rejects truncated v10 envelopes', () => {
  assert.throws(() => decryptCookieValue(Buffer.concat([Buffer.from('v10'), Buffer.alloc(15)]), deriveKeyV10()),
    { message: 'Invalid v10 cookie: expected non-empty AES-CBC ciphertext in 16-byte blocks' });
});

test('toBiDiCookies defaults path, preserves host-only domains, and omits session cookie expiry', () => {
  assert.deepEqual(toBiDiCookies([row({
    host_key: 'example.com', value: '', path: '', is_secure: 0, is_httponly: 0, expires_utc: 0n, samesite: -1,
  })]), [{
    name: 'session', value: '', domain: 'example.com', path: '/', secure: false,
    httpOnly: false, sameSite: undefined,
  }]);
  assert.deepEqual(toBiDiCookies([]), []);
});

test('toBiDiCookies maps Chromium samesite independently of same_party', () => {
  const output = toBiDiCookies([-1, 0, 1, 2, undefined].map(samesite => row({ samesite, same_party: 1 })));
  assert.deepEqual(output.map(cookie => cookie.sameSite), [undefined, 'none', 'lax', 'strict', undefined]);
});

test('decryptChromiumCookies reads real schema-v24 rows and 64-bit expiry without modifying the database', t => {
  const hash = crypto.createHash('sha256').update('.swagbucks.com').digest();
  const cookiesPath = sqliteFixture(t, [
    row({ value: '', encrypted_value: encryptV10(Buffer.concat([hash, Buffer.from('cookie%3Dabc')])) }),
    row({ name: 'plaintext', value: 'raw%20value', encrypted_value: Buffer.alloc(0), expires_utc: 0n }),
    row({ name: 'v24', value: '', encrypted_value: encryptV10(Buffer.concat([hash, Buffer.from('v24%20value')])) }),
  ]);
  const db = new DatabaseSync(cookiesPath);
  db.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24')");
  db.close();
  const before = fs.readFileSync(cookiesPath);
  const entriesBefore = fs.readdirSync(path.dirname(cookiesPath));
  const result = decryptChromiumCookies(cookiesPath);
  assert.deepEqual(result.map(cookie => cookie.value), ['cookie=abc', 'raw%20value', 'v24 value']);
  assert.deepEqual(result[0], toBiDiCookies([row({ value: 'cookie=abc' })])[0]);
  assert.equal(result[0].expiry, 1_700_000_000);
  assert.equal(Object.hasOwn(result[1], 'expiry'), false);
  assert.deepEqual(fs.readFileSync(cookiesPath), before);
  assert.deepEqual(fs.readdirSync(path.dirname(cookiesPath)), entriesBefore);
});

test('decryptChromiumCookies propagates v11 errors without modifying the database', t => {
  const cookiesPath = sqliteFixture(t, [row({ value: '', encrypted_value: Buffer.from('v11encrypted') })]);
  const before = fs.readFileSync(cookiesPath);
  assert.throws(() => decryptChromiumCookies(cookiesPath), { message: v11Error });
  assert.deepEqual(fs.readFileSync(cookiesPath), before);
});

test('decryptChromiumCookies does not create a missing database', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-migrate-missing-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cookiesPath = path.join(directory, 'missing-Cookies');
  assert.throws(() => decryptChromiumCookies(cookiesPath), /unable to open database file/);
  assert.equal(fs.existsSync(cookiesPath), false);
});
