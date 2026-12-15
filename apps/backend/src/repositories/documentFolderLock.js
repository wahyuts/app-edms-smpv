const { validateDocumentPrefix } = require('../utils/documentFolder');
const { digest, pending } = require('../utils/storageNamespace');

const folderLockName = (namespace, prefix) => {
  const key = validateDocumentPrefix(prefix);
  const d = namespace?.descriptor;
  if (d?.provider === 'r2' && d.account && d.bucket) {
    // Endpoint aliases must contend for the same physical bucket and key.
    return `edms-folder:${digest(JSON.stringify(['r2', d.account.toLowerCase(), d.bucket, key])).slice(0, 48)}`;
  }
  if (d?.provider === 'local' && d.root && d.device && d.inode) {
    // Serialize the project's sibling folders as well: a Windows short name
    // need not have the same spelling as the canonical long name.
    const parent = key.split('/').slice(0, 3).join('/').toLowerCase();
    return `edms-folder:${digest(JSON.stringify(['local', d.device, d.inode, parent])).slice(0, 48)}`;
  }
  throw pending('FOLDER_NAMESPACE_UNVERIFIED');
};

const withFolderLock = async (connection, namespace, prefix, callback) => {
  const name = folderLockName(namespace, prefix);
  const assertOwned = async () => {
    const [[row]] = await connection.execute('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS owned', [name]);
    if (Number(row?.owned) !== 1) throw pending('FOLDER_CLAIM_LOST');
  };
  let acquired = false;
  try {
    const [[row]] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', [name]);
    if (Number(row?.acquired) !== 1) throw pending('FOLDER_WRITE_BUSY');
    acquired = true;
  } catch (error) {
    if (error.code !== 'FOLDER_WRITE_BUSY') connection.destroy();
    throw error;
  }
  try {
    await assertOwned();
    const result = await callback({ connection, assertOwned, namespace, prefix });
    await assertOwned();
    return result;
  } finally {
    if (acquired) {
      try {
        const [[row]] = await connection.execute('SELECT RELEASE_LOCK(?) AS released', [name]);
        if (Number(row?.released) !== 1) connection.destroy();
      } catch { connection.destroy(); }
    }
  }
};

module.exports = { folderLockName, withFolderLock };
