const { documentPrefixOf, resolveDocumentFolder } = require('../utils/documentFolder');
const { buildNewDocumentPrefix, toStorageSafeSegment } = require('../utils/storageKeyBuilder');
const { buildDocumentFolderSegment } = require('../utils/documentFolderName');
const { pending, sameNamespace } = require('../utils/storageNamespace');
const { verifyFile, isRecreatedLocalRoot, parseNamespaceBinding } = require('./fileProvenance.service');
const { withFolderLock } = require('../repositories/documentFolderLock');

const rows = async (db, sql, args) => (await db.execute(sql, args))[0];
const own = (row, scope) => row.project_id === scope.projectId && row.document_id === scope.documentId;
const conflict = (code) => Object.assign(pending(code), { statusCode: 409,
  message: 'Lokasi penyimpanan dokumen bertabrakan atau kepemilikannya belum dapat dipastikan.' });
const canonical = (key, ns) => ns.descriptor.provider === 'local' ? key.toLowerCase() : key;

const readScope = async (db, { projectId, documentId }) => {
  const [doc] = await rows(db, `SELECT d.active_file_id, p.project_code FROM engineering_documents d
    JOIN projects p ON p.id=d.project_id WHERE d.id=? AND d.project_id=?`, [documentId, projectId]);
  if (!doc) throw pending('FOLDER_PROVENANCE_REQUIRED');
  const revisions = await rows(db, 'SELECT project_id,document_id,file_id,storage_path_legacy FROM document_revisions WHERE document_id=?', [documentId]);
  const attachments = await rows(db, 'SELECT project_id,document_id,file_id FROM workflow_attachments WHERE document_id=?', [documentId]);
  const refs = [...revisions, ...attachments];
  if (refs.some(r => !own(r, { projectId, documentId }) || !r.file_id)) throw pending('CROSS_DOCUMENT_REFERENCE');
  const ids = [...new Set([doc.active_file_id, ...refs.map(r => r.file_id)].filter(Boolean))];
  const files = await rows(db, `SELECT f.*, b.namespace_id,b.storage_key_snapshot,n.descriptor
    FROM stored_files f LEFT JOIN stored_file_namespace_bindings b ON b.file_id=f.file_id
    LEFT JOIN storage_namespaces n ON n.id=b.namespace_id
    WHERE f.document_id=?${ids.length ? ` OR f.file_id IN (${ids.map(() => '?').join(',')})` : ''}`, [documentId, ...ids]);
  if (ids.some(id => !files.some(file => file.file_id === id)) || files.some(file => file.project_id !== projectId ||
      (file.document_id ? file.document_id !== documentId : !ids.includes(file.file_id)))) throw pending('SHARED_FILE_REFERENCE');
  for (const file of files) {
    const [reference] = await rows(db, `SELECT EXISTS(SELECT 1 FROM document_revisions WHERE file_id=? AND NOT
      (CAST(project_id AS BINARY)<=>CAST(? AS BINARY) AND CAST(document_id AS BINARY)<=>CAST(? AS BINARY))) OR
      EXISTS(SELECT 1 FROM workflow_attachments WHERE file_id=? AND NOT
      (CAST(project_id AS BINARY)<=>CAST(? AS BINARY) AND CAST(document_id AS BINARY)<=>CAST(? AS BINARY))) OR
      EXISTS(SELECT 1 FROM engineering_documents WHERE active_file_id=? AND NOT
      (CAST(project_id AS BINARY)<=>CAST(? AS BINARY) AND CAST(id AS BINARY)<=>CAST(? AS BINARY))) AS foreign_reference`,
    [file.file_id, projectId, documentId, file.file_id, projectId, documentId, file.file_id, projectId, documentId]);
    if (!reference || Number(reference.foreign_reference) !== 0) throw pending('SHARED_FILE_REFERENCE');
  }
  return { projectCode: doc.project_code, files, revisions };
};

const resolve = async (db, storage, scope, namespace, { verifiedMoveTargets } = {}) => {
  const { projectCode, files, revisions } = await readScope(db, scope);
  const evidence = [];
  for (const file of files) {
    const bound = file.namespace_id ? { id: file.namespace_id, encoded: file.descriptor } : null;
    const recreated = bound && !sameNamespace(bound, namespace) &&
      isRecreatedLocalRoot(parseNamespaceBinding(file), namespace);
    if (recreated && file.storage_key !== file.storage_key_snapshot) throw pending('FOLDER_OWNERSHIP_AMBIGUOUS');
    if (!bound || recreated) {
      const key = verifiedMoveTargets?.get(file.storage_key) ?? file.storage_key;
      await verifyFile(storage, namespace, { ...file, storage_key: key });
    }
    evidence.push({ id: file.file_id, ...scope, key: file.storage_key, boundKey: recreated ? null : file.storage_key_snapshot,
      namespace: recreated ? null : bound,
      observedInNamespace: !bound || recreated,
      aliases: [file.relative_path, ...revisions.filter(r => r.file_id === file.file_id).map(r => r.storage_path_legacy)].filter(Boolean) });
  }
  return { ...resolveDocumentFolder({ ...scope, projectCode, legacyProjectCode: toStorageSafeSegment(projectCode), namespace, files: evidence }), files };
};

const assertExclusive = async (db, prefix, ns, scope, ownedIds, { recovery = false } = {}) => {
  const equivalent = canonical(prefix, ns);
  const matches = key => typeof key === 'string' && canonical(key.replace(/\\/g, '/'), ns).startsWith(equivalent);
  const files = await rows(db, `SELECT CONVERT(file_id USING utf8mb4) COLLATE utf8mb4_bin AS file_id,
    CONVERT(storage_key USING utf8mb4) COLLATE utf8mb4_bin AS storage_reference FROM stored_files
    UNION ALL SELECT CONVERT(file_id USING utf8mb4) COLLATE utf8mb4_bin, CONVERT(relative_path USING utf8mb4) COLLATE utf8mb4_bin FROM stored_files WHERE relative_path IS NOT NULL
    UNION ALL SELECT CONVERT(file_id USING utf8mb4) COLLATE utf8mb4_bin, CONVERT(storage_key_snapshot USING utf8mb4) COLLATE utf8mb4_bin FROM stored_file_namespace_bindings
    UNION ALL SELECT CONVERT(file_id USING utf8mb4) COLLATE utf8mb4_bin, CONVERT(storage_path_legacy USING utf8mb4) COLLATE utf8mb4_bin FROM document_revisions WHERE storage_path_legacy IS NOT NULL`, []);
  if (files.some(f => !ownedIds.has(f.file_id) && matches(f.storage_reference))) throw conflict('DOCUMENT_FOLDER_COLLISION');
  const steps = await rows(db, `SELECT w.id,w.project_id,w.document_id,w.lifecycle_state,w.db_outcome,
    s.state,s.source_key,s.destination_key FROM document_storage_io_steps s
    JOIN document_writer_operations w ON w.id=s.writer_id WHERE s.provider=?
    AND (w.lifecycle_state<>'SETTLED' OR w.db_outcome NOT IN ('NOT_STARTED','COMMITTED','ROLLED_BACK') OR s.state<>'SUCCEEDED')`, [ns.descriptor.provider]);
  // Windows aliases can be shorter names for a different sibling directory.
  const projectPrefix = equivalent.split('/').slice(0, 3).join('/') + '/';
  const pendingKey = key => matches(key) || (ns.descriptor.provider === 'local' && typeof key === 'string' &&
    canonical(key.replace(/\\/g, '/'), ns).startsWith(projectPrefix));
  if (steps.some(w => w.id !== scope.writerId && (pendingKey(w.source_key) || pendingKey(w.destination_key)))) {
    throw conflict('DOCUMENT_FOLDER_IO_UNRESOLVED');
  }
  const manifests = await rows(db, `SELECT o.project_id,o.document_id,m.exact_storage_key FROM document_delete_file_manifest m
    JOIN document_delete_operations o ON o.id=m.delete_operation_id
    LEFT JOIN document_delete_executions e ON e.operation_id=o.id
    WHERE m.provider=? AND (e.phase IS NULL OR e.phase<>'COMPLETED')`, [ns.descriptor.provider]);
  if (manifests.some(m => !(recovery && own(m, scope)) && pendingKey(m.exact_storage_key))) throw conflict('DOCUMENT_FOLDER_DELETE_PENDING');
  const residual = await rows(db, `SELECT e.operation_id,e.inventory FROM document_delete_executions e
    WHERE e.phase='COMPLETED' AND JSON_EXTRACT(e.inventory,'$.residualFolderCleanup') IS NOT NULL`, []);
  if (residual.some(e => e.operation_id !== scope.residualOperationId && Object.values((typeof e.inventory === 'string'
    ? JSON.parse(e.inventory) : e.inventory).residualFolderCleanup).some(intent => intent.state === 'RUNNING' && pendingKey(intent.prefix)))) {
    throw conflict('DOCUMENT_FOLDER_DELETE_PENDING');
  }
};

const deleteProof = async (db, storage, inventory) => {
  const d = inventory.document;
  const ns = await storage.captureNamespace();
  const [project] = await rows(db, 'SELECT project_code FROM projects WHERE id=?', [d.project_id]);
  if (!project?.project_code) throw pending('FOLDER_PROVENANCE_REQUIRED');
  const files = inventory.manifest.map(item => ({ projectId: d.project_id, documentId: d.id, id: item.fileIds[0],
    key: item.key, boundKey: item.key, namespace: item.namespace }));
  const proof = resolveDocumentFolder({ projectId: d.project_id, documentId: d.id, projectCode: project.project_code,
    legacyProjectCode: toStorageSafeSegment(project.project_code), files, namespace: ns });
  const names = [toStorageSafeSegment(d.document_number)];
  try { names.push(buildDocumentFolderSegment(d.document_number)); } catch { /* Historical sanitization can be lossy. */ }
  if (!names.includes(proof.prefix.split('/')[3])) throw pending('FOLDER_OWNERSHIP_AMBIGUOUS');
  return proof;
};

const createOwnership = (pool, storage) => ({
  async prefixFor(scope) {
    const ns = await storage.captureNamespace();
    if (scope.newDocument) return buildNewDocumentPrefix(scope);
    try { return (await resolve(pool, storage, scope, ns)).prefix; }
    catch (error) { if (error.pending) throw conflict(error.code); throw error; }
  },
  async withWrite(scope, sourceKey, destinationKey, callback, type) {
    const keys = [sourceKey, destinationKey].filter(k => k?.startsWith('projects/'));
    if (!keys.length) return callback(null);
    if (!scope?.documentId || !scope.projectId || !scope.id) throw conflict('FOLDER_PROVENANCE_REQUIRED');
    if (type !== 'FINALIZE' && [sourceKey, destinationKey].some(key => key && !key.startsWith('projects/'))) {
      throw conflict('FOLDER_SCOPE_INVALID');
    }
    if (type === 'FINALIZE' && !sourceKey?.startsWith('temporary/')) throw conflict('FOLDER_SCOPE_INVALID');
    let prefixes;
    try { prefixes = new Set(keys.map(documentPrefixOf)); }
    catch (error) { throw conflict(error.code); }
    if (prefixes.size !== 1) throw conflict('FOLDER_OWNERSHIP_AMBIGUOUS');
    const [prefix] = prefixes; const ns = await storage.captureNamespace();
    const connection = await pool.getConnection();
    try {
      return await withFolderLock(connection, ns, prefix, async claim => {
        const created = scope.type === 'CREATE_DOCUMENT';
        const prior = await rows(connection, `SELECT source_key,destination_key,operation_type,evidence FROM document_storage_io_steps
          WHERE writer_id=? AND state='SUCCEEDED'`, [scope.id]);
        if (prior.some(step => {
          const evidence = typeof step.evidence === 'string' ? JSON.parse(step.evidence) : step.evidence;
          return evidence?.namespace !== ns.id || evidence?.documentPrefix !== prefix;
        })) throw conflict('NAMESPACE_MISMATCH');
        const reverse = type === 'MOVE' && scope.dbOutcome === 'ROLLED_BACK' && prior.some(step =>
          step.operation_type === 'MOVE' && step.source_key === destinationKey && step.destination_key === sourceKey);
        const verifiedMoveTargets = new Map();
        if (reverse) verifiedMoveTargets.set(destinationKey, sourceKey);
        // Approval can move the revision before finalizing its attachment in the same transaction.
        if (type === 'FINALIZE' && scope.dbOutcome === 'IN_PROGRESS') {
          for (const step of prior.filter(step => step.operation_type === 'MOVE')) {
            if ([step.source_key, step.destination_key].some(key => documentPrefixOf(key) !== prefix) ||
                verifiedMoveTargets.has(step.source_key)) throw conflict('FOLDER_OWNERSHIP_AMBIGUOUS');
            verifiedMoveTargets.set(step.source_key, step.destination_key);
          }
        }
        const owned = created ? { prefix, files: [] } : await resolve(connection, storage, scope, ns, { verifiedMoveTargets });
        if (owned.prefix !== prefix || (created && scope.documentPrefix !== prefix)) throw conflict('FOLDER_OWNERSHIP_AMBIGUOUS');
        await assertExclusive(connection, prefix, ns, { ...scope, writerId: scope.id }, new Set(owned.files.map(f => f.file_id)));
        const before = await storage.inspectDocumentFolders(prefix, ns);
        const permitted = new Set(owned.files.map(f => canonical(f.storage_key, ns)));
        for (const evidence of prior) for (const key of [evidence.source_key, evidence.destination_key]) {
          if (key?.startsWith(prefix)) permitted.add(canonical(key, ns));
        }
        if ((!prior.length && created && before.exists) || before.objects.some(o => !permitted.has(canonical(typeof o === 'string' ? o : o.key, ns)))) {
          throw conflict('DOCUMENT_FOLDER_COLLISION');
        }
        return callback(claim);
      });
    } catch (error) {
      if (error.code === 'FOLDER_CLAIM_LOST') scope.uncertain = true;
      if (error.pending && !error.statusCode) throw conflict(error.code);
      throw error;
    } finally { connection.release(); }
  },
});

const guardDelete = (db, proof, inventory) => assertExclusive(db, proof.prefix, proof.namespace, proof,
  new Set(inventory.files.map(file => file.file_id)), { recovery: true });

const withDestructiveFolder = (connection, storage, proof, callback) => withFolderLock(connection, proof.namespace, proof.prefix,
  async claim => {
    if (!sameNamespace(await storage.captureNamespace(), proof.namespace)) throw pending('NAMESPACE_MISMATCH');
    return callback(claim);
  });

module.exports = { createOwnership, assertExclusive, resolve, deleteProof, guardDelete, withDestructiveFolder };
