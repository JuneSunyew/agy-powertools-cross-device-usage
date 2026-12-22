import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { createWebdavKeyring } from '../lib/webdav-keyring.mjs';

const origin = 'https://dav.example';

test('WebDAV keyring uses the Windows Credential Manager backend in WSL', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-webdav-keyring-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const stored = new Map();
  const calls = [];
  const keyring = createWebdavKeyring(dataDir, {
    platform: 'linux',
    home: dataDir,
    env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
    runSpawn(command, args, opts) {
      calls.push({ command, args, opts });
      const op = opts.env.AGY_CRED_OP;
      if (op === 'write') {
        stored.set(opts.env.AGY_CRED_DST, opts.input);
        return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
      }
      if (op === 'read') {
        const value = stored.get(opts.env.AGY_CRED_SRC);
        return { status: 0, stdout: JSON.stringify({ ok: true, exists: Boolean(value), data: value || '' }) + '\n', stderr: '' };
      }
      if (op === 'remove') {
        stored.delete(opts.env.AGY_CRED_SRC);
        return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected operation' };
    }
  });

  await keyring.write(origin, 'wsl-password');
  assert.equal(await keyring.present(origin), true);
  assert.equal(await keyring.read(origin), 'wsl-password');
  await keyring.delete(origin);
  assert.equal(await keyring.present(origin), false);

  assert(calls.length > 0);
  assert(calls.every(call => basename(call.command).toLowerCase() === 'powershell.exe'));
  const writeCall = calls.find(call => call.opts.env.AGY_CRED_OP === 'write');
  assert(writeCall);
  assert.match(writeCall.opts.env.WSLENV, /(?:^|:)AGY_CRED_OP(?::|$)/);
  assert.equal(writeCall.args.join(' ').includes('wsl-password'), false);
});