const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDocumentFolderSegment, validateDocumentFolderSegment } = require('../../src/utils/documentFolderName');
const { validateDocumentPrefix, resolveDocumentFolder } = require('../../src/utils/documentFolder');
const { namespace } = require('../../src/utils/storageNamespace');
const { folderLockName, withFolderLock } = require('../../src/repositories/documentFolderLock');
const { validateStorageKey } = require('../../src/validators/storage.validator');
const { buildNewDocumentPrefix, buildRevisionStorageKey, buildAttachmentStorageKey } = require('../../src/utils/storageKeyBuilder');

test('new document segments distinguish spaces and original underscores by position', () => {
  const cases = {
    '20-DA-99 SHT 01': '20-DA-99_SHT_01',
    '20-DA-99_SHT 01': '20-DA-99_SHT_01~1',
    '20-DA-99 SHT_01': '20-DA-99_SHT_01~2',
    '20-DA-99_SHT_01': '20-DA-99_SHT_01~1-2',
    'A  B': 'A__B', 'A__B': 'A__B~1-2', 'A_ B': 'A__B~1', 'A _B': 'A__B~2', 'DOC-1': 'DOC-1',
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(buildDocumentFolderSegment(input), expected);
});

test('rejects lossy or unsafe names and noncanonical suffixes', () => {
  for (const input of ['A~1','A/B','A\\B','A\tB','Aé','A..B','A.','.A','NUL','COM1.pdf','A'.repeat(256)]) {
    assert.throws(() => buildDocumentFolderSegment(input), { code: 'DOCUMENT_FOLDER_NAME_INVALID' });
  }
  for (const input of ['A_B~','A_B~0','A_B~01','A_B~2','A__B~2-1','A__B~1-1','A_B~1~1']) {
    assert.throws(() => validateDocumentFolderSegment(input), { code: 'DOCUMENT_FOLDER_NAME_INVALID' });
  }
});

test('suffix is legal only for the document segment and can be carried by both key builders', () => {
  const documentPrefix = buildNewDocumentPrefix({ projectCode: 'P', documentNumber: 'ABC_DEF 12' });
  assert.equal(documentPrefix, 'projects/P/documents/ABC_DEF_12~1/');
  assert.equal(validateDocumentPrefix(documentPrefix), documentPrefix.slice(0, -1));
  const rev = buildRevisionStorageKey({ documentPrefix, revisionLabel: 'IFR-Submitted', physicalFileName: 'same.pdf' });
  const file = buildAttachmentStorageKey({ documentPrefix, workflowStatus: 'Project Review', physicalFileName: 'same.pdf' });
  assert.equal(rev, `${documentPrefix}revisions/IFR-Submitted/same.pdf`);
  assert.equal(file, `${documentPrefix}attachments/project-comments/same.pdf`);
  assert.equal(buildRevisionStorageKey({ documentPrefix: 'projects/P/documents/20-DA-3_IFR/', revisionLabel: 'IFR-Submitted',
    physicalFileName: 'same.pdf' }), 'projects/P/documents/20-DA-3_IFR/revisions/IFR-Submitted/same.pdf');
  assert.throws(() => buildRevisionStorageKey({ documentPrefix, revisionLabel: 'IFR-Submitted', physicalFileName: 'a'.repeat(255) }),
    { code: 'DOCUMENT_STORAGE_KEY_INVALID' });
  assert.throws(() => validateStorageKey('temporary/ABC_DEF~1/a.pdf'));
  assert.throws(() => validateStorageKey(`${documentPrefix}revisions/IFR-Submitted/A_B~1.pdf`));
});

test('resolves a legacy prefix only from consistent scoped evidence for all files', () => {
  const ns = namespace({ provider: 'r2', bucket: 'one' });
  const prefix = 'projects/P/documents/20-DA-3_IFR/';
  const evidence = (id, suffix) => {
    const key = prefix + suffix;
    return { id, projectId: 'project', documentId: 'doc', key, boundKey: key, namespace: ns };
  };
  const revision = evidence('file', 'revisions/IFR-Submitted/file.pdf');
  const attachment = evidence('attachment', 'attachments/process-comments/file.pdf');
  const input = { projectId: 'project', projectCode: 'P', documentId: 'doc', namespace: ns, files: [revision, attachment] };
  assert.equal(resolveDocumentFolder(input).prefix, prefix);
  for (const changes of [{ documentId: 'other' }, { boundKey: 'unknown' }, { namespace: namespace({ provider: 'r2', bucket: 'other' }) },
    { namespace: null, boundKey: null }, { aliases: ['other'] }, { key: 'projects/P/documents/OTHER/attachments/file.pdf',
      boundKey: 'projects/P/documents/OTHER/attachments/file.pdf' }]) {
    assert.throws(() => resolveDocumentFolder({ ...input, files: [revision, { ...attachment, ...changes }] }), { code: 'FOLDER_OWNERSHIP_AMBIGUOUS' });
  }
  assert.throws(() => resolveDocumentFolder({ ...input, files: [] }), { code: 'FOLDER_PROVENANCE_REQUIRED' });
});

test('physical lock naming folds Windows aliases and ignores R2 endpoint aliases', () => {
  const r2 = endpoint => namespace({ provider: 'r2', account: 'ACCOUNT', bucket: 'bucket', endpoint });
  const local = namespace({ provider: 'local', root: 'C:/storage', device: '1', inode: '2' });
  const prefix = 'projects/P/documents/DOC_1~1/';
  assert.equal(folderLockName(r2('https://one.example'), prefix), folderLockName(r2('https://two.example'), prefix));
  assert.notEqual(folderLockName(r2('https://one.example'), prefix), folderLockName(r2('https://one.example'), prefix.toLowerCase()));
  assert.equal(folderLockName(local, prefix), folderLockName(local, 'projects/p/documents/sibling/'));
});

test('folder lock refuses a competing connection and checks ownership after the callback', async () => {
  const ns = namespace({ provider: 'r2', account: 'ACCOUNT', bucket: 'bucket' });
  const prefix = 'projects/P/documents/A/';
  let owner, entered = false, destroyCount = 0;
  const session = label => ({ destroy() { destroyCount++; }, async execute(sql) {
    if (sql.includes('GET_LOCK')) { if (owner) return [[{ acquired: 0 }]]; owner = label; return [[{ acquired: 1 }]]; }
    if (sql.includes('IS_USED_LOCK')) return [[{ owned: Number(owner === label) }]];
    if (sql.includes('RELEASE_LOCK')) { if (owner !== label) return [[{ released: 0 }]]; owner = null; return [[{ released: 1 }]]; }
    assert.fail(sql);
  } });
  const first = session('first'); const second = session('second');
  await assert.rejects(withFolderLock(first, ns, prefix, async claim => {
    assert.equal(claim.connection, first);
    await assert.rejects(withFolderLock(second, ns, prefix, () => { entered = true; }), { code: 'FOLDER_WRITE_BUSY' });
    owner = null;
  }), { code: 'FOLDER_CLAIM_LOST' });
  assert.equal(entered, false);
  assert.equal(destroyCount, 1);
});
