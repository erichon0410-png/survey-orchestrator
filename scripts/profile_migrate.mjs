import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { withBidiClient } from './cdp_readonly.mjs';

const require = createRequire(import.meta.url);

/** Fixed legacy v10 key; no Local State or OS keyring is consulted. */
export function deriveKeyV10() {
  return crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
}

/** Chromium Linux v10: prefix + AES-CBC ciphertext, using a fixed 16-space IV. */
export function decryptCookieValue(encryptedValue, key, { schemaVersion = 0, hostKey } = {}) {
  const buffer = Buffer.from(encryptedValue);
  const prefix = buffer.subarray(0, 3).toString('ascii');
  if (prefix === 'v11') {
    throw new Error('v11 cookie requires OS-backed key (libsecret); cannot decrypt in container without a keyring');
  }
  if (prefix !== 'v10') {
    throw new Error(`Unknown encryption prefix: ${prefix}`);
  }

  const iv = Buffer.alloc(16, 0x20);
  const ciphertext = buffer.subarray(3);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error('Invalid v10 cookie: expected non-empty AES-CBC ciphertext in 16-byte blocks');
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  let plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (schemaVersion >= 24) {
    const expected = crypto.createHash('sha256').update(hostKey || '').digest();
    if (plaintext.length < 32 || !crypto.timingSafeEqual(plaintext.subarray(0, 32), expected)) {
      throw new Error('Invalid schema-v24 cookie domain hash');
    }
    plaintext = plaintext.subarray(32);
  }
  const value = plaintext.toString('utf8');
  // Literal percent signs and malformed escape sequences are valid cookie data.
  if (/%[0-9a-f]{2}/i.test(value)) {
    try { return decodeURIComponent(value); } catch {}
  }
  return value;
}

/** Convert already decrypted rows to the BidiClient.setCookie(cookies) shape. */
export function toBiDiCookies(rows) {
  const sameSites = { 0: 'none', 1: 'lax', 2: 'strict' };
  return rows.map(row => {
    const cookie = {
      name: row.name, value: row.value,
      domain: row.host_key.replace(/^\./, ''), path: row.path || '/',
      secure: !!row.is_secure, httpOnly: !!row.is_httponly,
      sameSite: sameSites[Number(row.samesite)],
    };
    const expires = BigInt(row.expires_utc ?? 0);
    if (expires !== 0n) {
      // Chromium base::Time stores MICROSECONDS since 1601 (not FILETIME ticks).
      // BiDi expiry is Unix seconds: subtract the epoch and divide by 1,000,000.
      const unixMicros = expires - 11_644_473_600_000_000n;
      cookie.expiry = Number(unixMicros / 1_000_000n - (unixMicros < 0n && unixMicros % 1_000_000n ? 1n : 0n));
    }
    return cookie;
  });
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

/** Read-only export: never connect to a browser or write the Chromium profile. */
export function decryptChromiumCookies(cookiesPath) {
  const db = openReadOnlyDatabase(cookiesPath);
  try {
    const key = deriveKeyV10();
    let schemaVersion = 0;
    if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()) {
      schemaVersion = Number(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value || 0);
    }
    const statement = db.prepare('SELECT * FROM cookies');
    if (statement.setReadBigInts) statement.setReadBigInts(true);
    else statement.safeIntegers(true); // better-sqlite3 fallback
    const rows = statement.all();
    const decrypted = rows.map(row => ({
      ...row,
      // Unencrypted/empty cookies can have an empty encrypted_value blob.
      value: row.encrypted_value?.length
        ? decryptCookieValue(row.encrypted_value, key, { schemaVersion, hostKey: row.host_key }) : row.value,
    }));
    return toBiDiCookies(decrypted);
  } finally {
    db.close();
  }
}

export function parseMigrationArgs(args) {
  const result = {};
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (!['--port', '--cookies-path', '--config-dir'].includes(option)) throw new Error(`Unknown migration option: ${option}`);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`${option} requires a value`);
    if (option === '--port') {
      // Keep malformed identifiers out of paths/commands rather than normalizing them.
      if (!['3013', '3014'].includes(value)) throw new Error(`Port ${value} is inactive or unsupported`);
      result.port = Number(value);
    } else if (option === '--cookies-path') result.cookiesPath = value;
    else result.configDir = value;
  }
  if (!result.port) throw new Error('Usage: node scripts/profile_migrate.mjs --port 3013 [--cookies-path PATH | --config-dir PATH]');
  if (result.cookiesPath && result.configDir) throw new Error('Use only one of --cookies-path or --config-dir');
  return result;
}

export function resolveChromiumCookiesPath({ port, cookiesPath, configDir }, options = {}) {
  if (cookiesPath) return path.resolve(cookiesPath);
  if (![3013, 3014].includes(port)) throw new Error(`Port ${port} is inactive or unsupported`);
  let config = configDir || process.env.CHROMIUM_CONFIG_DIR;
  if (!config) {
    const volume = `mpt-gmail-${String(port - 3010).padStart(2, '0')}-config`;
    // Read-only Docker metadata lookup. Never exec into or restart a live container.
    config = String((options.execFileSync || execFileSync)('docker', ['volume', 'inspect', volume, '--format', '{{.Mountpoint}}'],
      { encoding: 'utf8', timeout: 5000 })).trim();
    if (!config) throw new Error(`No mountpoint for ${volume}; provide --cookies-path to a read-only profile copy`);
  }
  const profile = path.join(config, '.config', 'chromium', 'Default');
  const candidates = [path.join(profile, 'Network', 'Cookies'), path.join(profile, 'Cookies')];
  const found = candidates.find(file => fs.existsSync(file));
  if (!found) throw new Error(`Chromium Cookies database not found in ${profile}; provide --cookies-path to a readable, read-only profile copy`);
  return found;
}

export async function runMigration(args, options = {}) {
  const parsed = parseMigrationArgs(args);
  const cookiesPath = resolveChromiumCookiesPath(parsed, options);
  // Finish decrypt/validation before opening a transport or injecting anything.
  const cookies = decryptChromiumCookies(cookiesPath);
  if (cookies.length) {
    await (options.withBidiClientFn || withBidiClient)(parsed.port,
      { ...options.bidiOptions, createSession: false }, async bidi => {
        await bidi.setCookie(cookies); // BidiClient maps each entry to storage.setCookie.
      });
  }
  return cookies.length;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const count = await runMigration(process.argv.slice(2));
    console.log(`Migrated ${count} cookies via BiDi storage.setCookie`);
  } catch (error) {
    console.error(`Cookie migration failed: ${error.message}`);
    process.exitCode = 1;
  }
}
