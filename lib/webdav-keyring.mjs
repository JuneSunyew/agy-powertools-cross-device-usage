import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-fs.mjs';
import { createCredentialVault } from './credential-vault.mjs';
import { readWebdavLocalFile } from './webdav-local.mjs';
import { webdavError } from './webdav-client.mjs';

export function createWebdavKeyring(dataDir, options = {}) {
  const { platform = process.platform } = options;
  const vault = createCredentialVault({ ...options });
  const scope = origin => `webdav-password:${createHash('sha256').update(origin).digest('hex')}`;
  const file = origin => join(dataDir, `${scope(origin).replace(':', '-')}.dpapi`);
  function checked(result) {
    if (!result?.ok) throw webdavError('webdavKeyring');
    return result;
  }
  return {
    async present(origin) {
      if (platform !== 'win32') return Boolean(checked(vault.readSecret(scope(origin))).value);
      return Boolean(readWebdavLocalFile(file(origin), 24 * 1024)?.length);
    },
    async read(origin) {
      if (platform !== 'win32') return checked(vault.readSecret(scope(origin))).value || '';
      const encoded = readWebdavLocalFile(file(origin), 24 * 1024);
      if (encoded === null) return '';
      const result = checked(await vault.transformProtectedSecretAsync('unprotect-envelope', scope(origin), encoded.toString('ascii')));
      return Buffer.from(result.data, 'base64').toString('utf8');
    },
    async write(origin, password) {
      if (platform !== 'win32') {
        checked(vault.writeSecret(scope(origin), password));
        return;
      }
      const result = checked(await vault.transformProtectedSecretAsync('protect-envelope', scope(origin), Buffer.from(password).toString('base64')));
      if (!result.data) throw webdavError('webdavKeyring');
      atomicWriteFile(file(origin), result.data, { mode: 0o600, dirMode: 0o700 });
    },
    async delete(origin) {
      if (platform !== 'win32') {
        checked(vault.deleteSecret(scope(origin)));
        return;
      }
      try { await unlink(file(origin)); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  };
}
