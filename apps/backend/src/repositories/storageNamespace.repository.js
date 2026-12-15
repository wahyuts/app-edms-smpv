const { digest, pending, sameNamespace } = require('../utils/storageNamespace');
const { isRecreatedLocalRoot, parseNamespaceBinding, verifyFile } = require('../services/fileProvenance.service');
const { documentPrefixOf } = require('../utils/documentFolder');

const sameLocalIdentity = (left, right) => Boolean(left && right &&
  ['rootIdentity', 'identity', 'sha256', 'size'].every(key => left[key] === right[key]));

// No pool/config import: callers supply their existing business transaction.
const bindNewFile = async (connection, fileId, storageKey, captured) => {
  if (!captured) throw pending('NAMESPACE_INVALID');
  const [tables] = await connection.execute(`SELECT TABLE_NAME FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('storage_namespaces','stored_file_namespace_bindings')`);
  // A successful upload now requires the explicitly installed provenance schema.
  if (tables.length !== 2) throw pending('NAMESPACE_SCHEMA_INCOMPLETE');
  if (digest(captured.encoded) !== captured.id) throw pending('NAMESPACE_INVALID');
  await connection.execute(`INSERT INTO storage_namespaces (id,provider,descriptor,created_at)
    VALUES (?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE id = id`,
  [captured.id, captured.descriptor.provider, captured.encoded]);
  const [[stored]] = await connection.execute('SELECT descriptor FROM storage_namespaces WHERE id = ?', [captured.id]);
  if (!stored || stored.descriptor !== captured.encoded) throw pending('NAMESPACE_CONFLICT');
  await connection.execute(`INSERT INTO stored_file_namespace_bindings
    (file_id,namespace_id,storage_key_snapshot,evidence,created_at) VALUES (?,?,?,?,UTC_TIMESTAMP(3))`,
  [fileId, captured.id, storageKey, JSON.stringify({ source: 'UPLOAD_ADAPTER_SNAPSHOT', version: 1 })]);
  return true;
};

const completeNewFile = async (connection, fileId, storage) => {
  const [[file]] = await connection.execute(`SELECT f.*, b.namespace_id, b.storage_key_snapshot, b.evidence,
    n.descriptor FROM stored_files f JOIN stored_file_namespace_bindings b ON b.file_id=f.file_id
    JOIN storage_namespaces n ON n.id=b.namespace_id WHERE f.file_id=?`, [fileId]);
  if (!file || file.storage_key !== file.storage_key_snapshot) throw pending('FILE_NAMESPACE_UNVERIFIED');
  const historical = parseNamespaceBinding(file);
  const marker = typeof file.evidence === 'string' ? JSON.parse(file.evidence) : file.evidence;
  const restoredMove = marker?.source === 'WORKFLOW_MOVE_RECREATED_LOCAL_ROOT_PENDING';
  const captured = restoredMove ? await storage.captureNamespace() : historical;
  if (restoredMove && (!isRecreatedLocalRoot(historical, captured) || marker.observedNamespaceId !== captured.id)) {
    throw pending('NAMESPACE_MISMATCH');
  }
  const proof = await verifyFile(storage, captured, file);
  if (restoredMove && !sameLocalIdentity(marker.localIdentity, proof.localIdentity)) throw pending('FILE_PROVENANCE_CONFLICT');
  const evidence = restoredMove
    ? { source: 'WORKFLOW_MOVE_RECREATED_LOCAL_ROOT', version: 1, observedNamespaceId: captured.id, ...proof }
    : { source: 'UPLOAD_ADAPTER_SNAPSHOT', version: 1, ...proof };
  const [result] = await connection.execute(`UPDATE stored_file_namespace_bindings SET evidence=?
    WHERE file_id=? AND namespace_id=? AND storage_key_snapshot=?`,
  [JSON.stringify(evidence), fileId, historical.id, file.storage_key]);
  if (result.affectedRows !== 1) throw pending('FILE_NAMESPACE_UNVERIFIED');
};

const prepareFileMove = async (connection, fileId, sourceKey, destinationKey, storage) => {
  const { validateStorageKey } = require('../validators/storage.validator');
  if (validateStorageKey(sourceKey) !== sourceKey || validateStorageKey(destinationKey) !== destinationKey
    || sourceKey === destinationKey) throw pending('FILE_PROVENANCE_CONFLICT');
  const [[file]] = await connection.execute(`SELECT f.*, b.namespace_id, b.storage_key_snapshot, b.evidence,
    n.descriptor FROM stored_files f JOIN stored_file_namespace_bindings b ON b.file_id=f.file_id
    JOIN storage_namespaces n ON n.id=b.namespace_id WHERE f.file_id=? FOR UPDATE`, [fileId]);
  if (!file || file.storage_key !== sourceKey || file.storage_key_snapshot !== sourceKey) {
    throw pending('FILE_NAMESPACE_UNVERIFIED');
  }
  const historical = parseNamespaceBinding(file);
  const previous = JSON.parse(file.evidence);
  const current = await storage.captureNamespace();
  const recreated = !sameNamespace(historical, current) && isRecreatedLocalRoot(historical, current);
  if (recreated && documentPrefixOf(sourceKey) !== documentPrefixOf(destinationKey)) throw pending('FOLDER_SCOPE_INVALID');
  const captured = recreated ? current : historical;
  const proof = await verifyFile(storage, captured, file);
  if (previous.sha256 !== proof.sha256 || previous.size !== proof.size
    || (captured.descriptor.provider === 'local' &&
      (!recreated || previous.observedNamespaceId === current.id) && !sameLocalIdentity(previous.localIdentity, proof.localIdentity))) {
    throw pending('FILE_PROVENANCE_CONFLICT');
  }
  const evidence = recreated
    ? { source: 'WORKFLOW_MOVE_RECREATED_LOCAL_ROOT_PENDING', version: 1, observedNamespaceId: current.id, ...proof }
    : { source: 'UPLOAD_ADAPTER_SNAPSHOT', version: 1 };
  // Provisional destination evidence stays uncommitted until post-move completion succeeds.
  const [result] = await connection.execute(`UPDATE stored_file_namespace_bindings SET storage_key_snapshot=?,evidence=?
    WHERE file_id=? AND namespace_id=? AND storage_key_snapshot=?`,
  [destinationKey, JSON.stringify(evidence), fileId, historical.id, sourceKey]);
  if (result.affectedRows !== 1) throw pending('FILE_NAMESPACE_UNVERIFIED');
};

module.exports = { bindNewFile, completeNewFile, prepareFileMove };
