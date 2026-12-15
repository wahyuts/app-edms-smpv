const assert = require('node:assert/strict');
const test = require('node:test');
const { createOwnership, deleteProof, guardDelete } = require('../../src/services/documentFolderOwnership.service');
const { namespace } = require('../../src/utils/storageNamespace');

const r2 = namespace({ version: 1, provider: 'r2', account: 'fixture-account', bucket: 'fixture-bucket' });
const prefix = 'projects/P/documents/Drawing_1/';
const key = `${prefix}revisions/IFR-Submitted/file.pdf`;
const scope = { projectId: 'P1', projectCode: 'P', documentId: 'D1', id: 'W1' };
const checksum = 'a'.repeat(64);
const fixture = ({ candidate, unresolved, listed = [], old, unbound, prior = [], observed,
  activeNamespace = r2, historicalNamespace = activeNamespace, snapshot = key } = {}) => {
  const trace = [];
  const input = old || unbound ? [{ file_id: 'F1', document_id: 'D1', project_id: 'P1', storage_key: key,
    checksum, file_size: 42, relative_path: key,
    ...(unbound ? {} : { namespace_id: historicalNamespace.id, descriptor: historicalNamespace.encoded,
      storage_key_snapshot: snapshot }) }] : [];
  const db = { release() {}, destroy() { assert.fail('unexpected connection disposal'); }, async execute(sql) {
    if (sql.includes('GET_LOCK')) { trace.push('lock'); return [[{ acquired: 1 }]]; }
    if (sql.includes('IS_USED_LOCK')) return [[{ owned: 1 }]];
    if (sql.includes('RELEASE_LOCK')) { trace.push('release'); return [[{ released: 1 }]]; }
    if (sql.startsWith('SELECT id FROM')) return [[]];
    if (sql.startsWith('SELECT project_code')) return [[{ project_code: 'P' }]];
    if (sql.startsWith('SELECT d.active_file_id')) return [[{ active_file_id: 'F1', project_code: 'P' }]];
    if (sql.startsWith('SELECT project_id,document_id,file_id')) return [[]];
    if (sql.startsWith('SELECT f.*')) return [input];
    if (sql.startsWith('SELECT EXISTS(SELECT 1 FROM document_revisions')) return [[{ foreign_reference: 0 }]];
    if (sql.startsWith('SELECT CONVERT(file_id')) return [[...input, ...(candidate ? [candidate] : [])]
      .map(row => ({ ...row, storage_reference: row.storage_key }))];
    if (sql.startsWith('SELECT w.id,w.project_id')) return [unresolved ? [unresolved] : []];
    if (sql.startsWith('SELECT source_key')) return [prior];
    if (sql.startsWith('SELECT o.project_id') || sql.startsWith('SELECT e.operation_id')) return [[]];
    assert.fail(sql);
  } };
  const storage = { captureNamespace: async () => activeNamespace,
    inspectDocumentFolders: async () => ({ exists: listed.length > 0, objects: listed }),
    inspectOwnedExact: async path => { trace.push(path); return observed?.[path] ?? { exists: false }; } };
  return { db, storage, trace, ownership: createOwnership({ execute: db.execute, getConnection: async () => db }, storage) };
};

test('Create collision against a legacy folder stops under lock before provider IO', async () => {
  const f = fixture({ candidate: { file_id: 'foreign', storage_key: `${prefix}revisions/other.pdf` } });
  const create = { ...scope, documentPrefix: prefix, type: 'CREATE_DOCUMENT' };
  await assert.rejects(f.ownership.withWrite(create, 'temporary/new.pdf', key, () => assert.fail('provider'), 'FINALIZE'),
    { code: 'DOCUMENT_FOLDER_COLLISION', statusCode: 409 });
  assert.deepEqual(f.trace, ['lock', 'release']);
});

test('A recreated Windows root allows revision and attachment writes but not delete against the old namespace', async () => {
  const historicalNamespace = namespace({ version: 1, provider: 'local', root: 'D:\\EDMS\\storage', device: '1', inode: '2', birthtime: 3 });
  const activeNamespace = namespace({ ...historicalNamespace.descriptor, inode: '4', birthtime: 5 });
  const proof = { exists: true, size: 42, sha256: checksum, rootIdentity: 'new-root', identity: 'restored-file' };
  const options = { historicalNamespace, activeNamespace, old: true, observed: { [key]: proof }, listed: [{ key }] };
  const f = fixture(options);
  assert.equal(await f.ownership.prefixFor(scope), prefix);
  for (const target of [`${prefix}revisions/IFA-Submitted/new.pdf`, `${prefix}attachments/process-comments/new.pdf`]) {
    await f.ownership.withWrite(scope, 'temporary/new.pdf', target, claim => assert.equal(claim.namespace.id, activeNamespace.id), 'FINALIZE');
  }
  const moved = `${prefix}revisions/IFA-Submitted/file.pdf`;
  const afterMove = fixture({ ...options, listed: [{ key: moved }], observed: { [moved]: proof },
    prior: [{ operation_type: 'MOVE', source_key: key, destination_key: moved,
      evidence: { namespace: activeNamespace.id, documentPrefix: prefix } }] });
  await afterMove.ownership.withWrite({ ...scope, dbOutcome: 'IN_PROGRESS' }, 'temporary/new.pdf',
    `${prefix}attachments/process-comments/new.pdf`, claim => assert.equal(claim.namespace.id, activeNamespace.id), 'FINALIZE');

  const inventory = { document: { id: 'D1', project_id: 'P1', document_number: 'Drawing_1' },
    manifest: [{ key, fileIds: ['F1'], namespace: historicalNamespace }], files: [{ file_id: 'F1' }] };
  await assert.rejects(deleteProof(f.db, f.storage, inventory), { code: 'FOLDER_OWNERSHIP_AMBIGUOUS' });
  const target = `${prefix}revisions/IFA-Submitted/new.pdf`;
  for (const [override, code] of [
    [{ observed: { [key]: { ...proof, sha256: 'b'.repeat(64) } } }, 'FILE_CONTENT_MISMATCH'],
    [{ snapshot: target }, 'FOLDER_OWNERSHIP_AMBIGUOUS'],
    [{ activeNamespace: namespace({ ...activeNamespace.descriptor, device: '7' }) }, 'FOLDER_OWNERSHIP_AMBIGUOUS'],
    [{ activeNamespace: namespace({ ...activeNamespace.descriptor, root: 'D:\\other\\storage' }) }, 'FOLDER_OWNERSHIP_AMBIGUOUS'],
    [{ candidate: { file_id: 'foreign', storage_key: target } }, 'DOCUMENT_FOLDER_COLLISION'],
    [{ listed: [{ key }, { key: target }] }, 'DOCUMENT_FOLDER_COLLISION'],
  ]) {
    await assert.rejects(fixture({ ...options, ...override }).ownership.withWrite(scope, 'temporary/new.pdf', target,
      () => assert.fail('provider'), 'FINALIZE'), { code });
  }
});

test('Create is blocked by unresolved evidence from a crashed writer even with no committed document or objects', async () => {
  const f = fixture({ unresolved: { id: 'different', state: 'IN_FLIGHT', destination_key: key } });
  await assert.rejects(f.ownership.withWrite({ ...scope, documentPrefix: prefix, type: 'CREATE_DOCUMENT' }, 'temporary/new.pdf', key,
    () => assert.fail('provider'), 'FINALIZE'), { code: 'DOCUMENT_FOLDER_IO_UNRESOLVED' });
});

test('Existing folder resolver preserves exact prefix and the write receives the lock-owning session', async () => {
  const f = fixture({ old: true, listed: [{ key }] });
  assert.equal(await f.ownership.prefixFor(scope), prefix);
  await f.ownership.withWrite(scope, 'temporary/new.pdf', `${prefix}attachments/process-comments/new.pdf`, claim => {
    assert.equal(claim.connection, f.db);
    f.trace.push('IO');
  }, 'FINALIZE');
  assert.deepEqual(f.trace, ['lock', 'IO', 'release']);
});

test('An Approval attachment verifies the legacy revision at the same writer\'s confirmed MOVE destination', async () => {
  const moved = `${prefix}revisions/IFA-Submitted/file.pdf`;
  const prior = [{ operation_type: 'MOVE', source_key: key, destination_key: moved,
    evidence: { namespace: r2.id, documentPrefix: prefix } }];
  const attachment = `${prefix}attachments/process-comments/new.pdf`;
  const writer = { ...scope, dbOutcome: 'IN_PROGRESS' };
  const f = fixture({ unbound: true, prior, listed: [{ key: moved }],
    observed: { [moved]: { exists: true, size: 42, sha256: checksum } } });
  await f.ownership.withWrite(writer, 'temporary/new.pdf', attachment, () => f.trace.push('IO'), 'FINALIZE');
  assert.deepEqual(f.trace, ['lock', moved, 'IO', 'release']);

  const replaced = fixture({ unbound: true, prior, observed: { [moved]: { exists: true, size: 42, sha256: 'b'.repeat(64) } } });
  await assert.rejects(replaced.ownership.withWrite(writer, 'temporary/new.pdf', attachment,
    () => assert.fail('provider'), 'FINALIZE'), { code: 'FILE_CONTENT_MISMATCH' });

  const unconfirmed = fixture({ unbound: true, listed: [{ key: moved }] });
  await assert.rejects(unconfirmed.ownership.withWrite(writer, 'temporary/new.pdf', attachment,
    () => assert.fail('provider'), 'FINALIZE'), { code: 'FILE_MISSING' });
});

test('Delete accepts a verified normalized legacy prefix but rejects other references in that folder', async () => {
  const f = fixture({ old: true });
  const inventory = { document: { id: 'D1', project_id: 'P1', document_number: 'Drawing 1' },
    manifest: [{ key, fileIds: ['F1'], namespace: r2 }], files: [{ file_id: 'F1' }] };
  const proof = await deleteProof(f.db, f.storage, inventory);
  assert.equal(proof.prefix, prefix);
  await guardDelete(f.db, proof, inventory);
  const collision = fixture({ candidate: { file_id: 'foreign', storage_key: `${prefix}attachments/foreign.pdf` } });
  await assert.rejects(guardDelete(collision.db, proof, inventory), { code: 'DOCUMENT_FOLDER_COLLISION' });
});
