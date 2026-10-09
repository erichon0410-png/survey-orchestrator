import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as migration from '../scripts/profile_migrate.mjs';

function database(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cookie-migrate-cli-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'Cookies');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, path TEXT,
    is_secure INTEGER, is_httponly INTEGER, expires_utc INTEGER, samesite INTEGER);
    INSERT INTO cookies VALUES ('test-cookie', 'test-value', X'', '.example.com', '/', 1, 1, 0, 1);`);
  db.close();
  return file;
}

test('profile migration validates the port and CLI arguments without touching the fleet', () => {
  assert.equal(typeof migration.parseMigrationArgs, 'function');
  assert.deepEqual(migration.parseMigrationArgs(['--port', '3013', '--cookies-path', '/mounted/Cookies']), { port: 3013, cookiesPath: '/mounted/Cookies' });
  assert.throws(() => migration.parseMigrationArgs([]), /--port/);
  assert.throws(() => migration.parseMigrationArgs(['--port', '3015']), /inactive|unsupported/);
  assert.throws(() => migration.parseMigrationArgs(['--port', '3013', '--oops']), /Unknown/);
});

test('migration orchestrator decrypts read-only DB then attaches and injects cookies', async t => {
  assert.equal(typeof migration.runMigration, 'function');
  const cookiesPath = database(t);
  const before = fs.readFileSync(cookiesPath);
  const events = [];
  const count = await migration.runMigration(['--port', '3013', '--cookies-path', cookiesPath], {
    withBidiClientFn: async (port, options, callback) => {
      assert.equal(port, 3013);
      assert.equal(options.createSession, false);
      return callback({ async setCookie(cookies) { events.push(cookies); } });
    },
  });
  assert.equal(count, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0][0].value, 'test-value');
  assert.equal(Object.hasOwn(events[0][0], 'expiry'), false);
  assert.deepEqual(fs.readFileSync(cookiesPath), before);
});

test('CLI main actually runs and issues storage.setCookie via the real BiDi client', t => {
  const cookiesPath = database(t);
  const cli = new URL('../scripts/profile_migrate.mjs', import.meta.url).href;
  const bidi = new URL('../scripts/bidi_control.mjs', import.meta.url).href;
  const program = `
    import { registerHooks } from 'node:module';
    const hook = registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL === ${JSON.stringify(cli)} && specifier === './cdp_readonly.mjs') return {url:'migration-test:control', shortCircuit:true};
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url === 'migration-test:control') return { format:'module', shortCircuit:true, source:
          'import { BidiClient } from ' + ${JSON.stringify(JSON.stringify(bidi))} + ';' +
          'export async function withBidiClient(port, options, callback) {' +
          'const handlers = {}, calls = [];' +
          'const client = new BidiClient({_transport:{readyState:1,on(event,fn){handlers[event]=fn;},' +
          'send(data){const message=JSON.parse(data);calls.push(message);handlers.message(JSON.stringify({id:message.id,type:"success",result:{}}));},close(){}}});' +
          'try {await client.connect(); await callback(client); console.log(JSON.stringify({port,methods:calls.map(m=>m.method),cookies:calls.map(m=>m.params.cookie)}));}finally{client.close();}}' };
        return next(url, context);
      }
    });
    process.argv = [process.execPath, new URL(${JSON.stringify(cli)}).pathname, '--port', '3013', '--cookies-path', ${JSON.stringify(cookiesPath)}];
    await import(${JSON.stringify(cli)});
    hook.deregister();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Migrated 1 cookies/);
  const record = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{')));
  assert.deepEqual(record.methods, ['storage.setCookie']);
  assert.deepEqual(record.cookies[0].value, { type: 'string', value: 'test-value' });
});

test('CLI invalid arguments fail explicitly instead of silently doing nothing', () => {
  const result = spawnSync(process.execPath, [new URL('../scripts/profile_migrate.mjs', import.meta.url).pathname], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--port/);
});
