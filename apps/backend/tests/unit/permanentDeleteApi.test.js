const test = require('node:test');
const assert = require('node:assert/strict');
const { createPermanentDeleteApi } = require('../../src/services/permanentDeleteApi.service');
const { createController } = require('../../src/controllers/permanentDelete.controller');

const fixture = ({ role = 'Admin', document = { id: 'D', project_id: 'P', document_number: 'PFD-1' }, state = 'COMPLETED', engineState = state, publishError = false } = {}) => {
  let op; let resumed = 0; let reserved = 0;
  const publications = [];
  const pool = { execute: async (sql) => {
    if (sql.startsWith('SELECT m.official_role')) return [[role ? { official_role: role } : undefined].filter(Boolean)];
    if (sql.startsWith('SELECT id,project_id')) return [[document].filter(Boolean)];
    if (sql.startsWith('SELECT * FROM document_delete_operations')) return [[op].filter(Boolean)];
    if (sql.startsWith('SELECT phase')) return [[resumed && state === 'COMPLETED' ? { phase: 'COMPLETED', completion_snapshot: '{"completedAt":"2026-11-02T00:00:00Z"}' } : null].filter(Boolean)];
    if (sql.startsWith('SELECT a.state')) return [state === 'UNKNOWN' ? [{ state: 'UNKNOWN' }] : []];
    if (sql.startsWith('SELECT w.id')) return [[]];
    if (sql.startsWith('SELECT DISTINCT m.user_id')) {
      assert.match(sql, /m.status='Active' AND u.status='Active' AND p.status='Active'/);
      return [[{ user_id: 1 }, { user_id: 2 }]];
    }
    throw new Error(`Unexpected SQL ${sql}`);
  } };
  const service = createPermanentDeleteApi({ pool, coordination: {
    reserve: async (value) => { reserved += 1; op = { id: value.id, project_id: value.projectId, document_id: value.documentId,
      document_number_snapshot: value.documentNumber, initiated_by_user_id: value.userId, request_identity: value.requestIdentity, reason: value.reason }; },
    evaluateQuiescence: async () => ({ status: 'QUIESCENCE_CONFIRMED' }),
  }, engine: { resume: async () => { resumed += 1; return { status: engineState }; } },
  publishCompleted: async (payload) => {
    assert.ok(resumed > 0); assert.equal(state, 'COMPLETED');
    publications.push(payload);
    if (publishError) throw new Error('Synthetic SSE failure');
  } });
  const args = { actorUserId: 1, activeProject: { id: 'P' }, projectId: 'P', documentId: 'D', requestKey: 'synthetic-request-1' };
  return { service, args, publications, op: () => op, counts: () => ({ reserved, resumed }) };
};

for (const role of ['Document Owner','Team Process','Team Project','Viewer',null]) test(`Permanent Delete rejects project role ${role}`, async () => {
  const f = fixture({ role }); await assert.rejects(f.service.remove(f.args), (e) => e.statusCode === 403);
  assert.equal(f.counts().reserved, 0);
});
test('Permanent Delete rejects missing authentication and stale active project', async () => {
  const f = fixture();
  await assert.rejects(f.service.remove({ ...f.args, actorUserId: null }), (e) => e.statusCode === 401);
  await assert.rejects(f.service.remove({ ...f.args, activeProject: { id: 'OTHER' } }), (e) => e.statusCode === 403);
});
test('Permanent Delete validates reason/idempotency before reservation and accepts omitted/empty trimmed reason', async () => {
  for (const reason of [undefined, '', '   ', ' Duplicate document ']) {
    const f = fixture(); assert.equal((await f.service.remove({ ...f.args, reason })).status, 'COMPLETED');
    assert.equal(f.op().reason, reason?.trim() || null);
    await f.service.remove(f.args); assert.equal(f.counts().reserved, 1);
  }
  const f = fixture();
  for (const reason of [4, {}, 'x'.repeat(1001)]) await assert.rejects(f.service.remove({ ...f.args, reason }), (e) => e.statusCode === 422);
  await assert.rejects(f.service.remove({ ...f.args, requestKey: '' }), (e) => e.statusCode === 422);
});
test('Permanent Delete rejects cross-project and missing documents without reserving', async () => {
  const cross = fixture({ document: { id: 'D', project_id: 'OTHER' } });
  await assert.rejects(cross.service.remove(cross.args), (e) => e.statusCode === 403);
  const missing = fixture({ document: null }); await assert.rejects(missing.service.remove(missing.args), (e) => e.statusCode === 404);
});
test('Status lookup never resumes an unknown cleanup and exposes only safe public fields', async () => {
  const f = fixture({ state: 'UNKNOWN' }); const result = await f.service.remove(f.args);
  assert.equal(result.status, 'UNKNOWN'); assert.equal(f.counts().resumed, 0);
  assert.equal((await f.service.status(f.args)).status, 'UNKNOWN'); assert.equal(f.counts().resumed, 0);
  assert.doesNotMatch(JSON.stringify(result), /storageKey|namespace|password|stack|bucket/);
});
test('Enhanced status returns cancelled history without redirecting or issuing a fresh confirmation', async () => {
  const old = { id: 'OLD', project_id: 'P', document_id: 'D', pending_metadata: JSON.stringify({
    reservationRecovery: { state: 'CANCELLED_BEFORE_IO', operationId: 'OLD', confirmation: 'retired-ticket' } }) };
  const current = { id: 'NEW', project_id: 'P', document_id: 'D', pending_metadata: null };
  const pool = { execute: async (sql, args) => {
    if (sql.startsWith('SELECT m.official_role')) return [[{ official_role: 'Admin' }]];
    if (sql.startsWith('SELECT * FROM document_delete_operations')) return [[current]];
    if (sql.startsWith('SELECT metadata FROM audit_trail')) {
      assert.deepEqual(args, ['P', 'D', 'OLD']);
      return [[{ metadata: { operation: old } }]];
    }
    assert.fail(sql);
  } };
  const api = createPermanentDeleteApi({ pool, coordination: {}, storage: { documentFolderProtocol() {} },
    engine: { resume: () => assert.fail('GET may not resume') } });
  const result = await api.status({ actorUserId: 1, activeProject: { id: 'P' }, projectId: 'P', documentId: 'D', operationId: 'OLD' });
  assert.equal(result.reasonCode, 'DELETE_RESERVATION_CANCELLED');
  assert.equal(result.operationId, 'OLD');
  assert.equal(result.retryConfirmation, undefined);
});

test('Enhanced reservation handoff cannot run a replacement that committed before the request readback', async () => {
  const { createHash } = require('node:crypto');
  const requestKey = 'original-request';
  const requestIdentity = createHash('sha256').update(requestKey).digest('hex');
  let retired;
  const pool = { execute: async (sql, args) => {
    if (sql.startsWith('SELECT m.official_role')) return [[{ official_role: 'Admin' }]];
    if (sql.startsWith('SELECT * FROM document_delete_operations')) return [retired ? [{ id: 'REPLACEMENT',
      project_id: 'P', document_id: 'D', request_identity: 'OTHER', initiated_by_user_id: 1 }] : []];
    if (sql.startsWith('SELECT metadata FROM audit_trail')) {
      assert.equal(args[0], 'P');
      return [retired ? [{ metadata: { operation: retired } }] : []];
    }
    if (sql.startsWith('SELECT id,project_id')) return [[{ id: 'D', project_id: 'P', document_number: 'PFD-1' }]];
    assert.fail(sql);
  } };
  const api = createPermanentDeleteApi({ pool, storage: { documentFolderProtocol() {} }, coordination: {
    reserve: async value => {
      retired = { id: value.id, project_id: 'P', document_id: 'D', request_identity: requestIdentity,
        pending_metadata: { reservationRecovery: { state: 'CANCELLED_BEFORE_IO', confirmation: 'retired-ticket' } } };
      return { id: value.id };
    },
    evaluateQuiescence: async () => assert.fail('stale request must not touch replacement gate'),
  }, engine: { resume: async () => assert.fail('stale request must not resume a replacement') } });
  const result = await api.remove({ actorUserId: 1, activeProject: { id: 'P' }, projectId: 'P', documentId: 'D', requestKey });
  assert.equal(result.operationId, retired.id);
  assert.equal(result.reasonCode, 'DELETE_RESERVATION_CANCELLED');
  assert.equal(result.retryConfirmation, undefined);
});
test('API controller sanitizes internal errors instead of exposing SQL/provider messages', async () => {
  let body; let code;
  const res = { status: (value) => { code = value; return res; }, json: (value) => { body = value; return res; } };
  await createController({ status: async () => { throw new Error('SQL password=secret bucket=private'); } }).status({ query: {}, params: {}, get() {} }, res);
  assert.equal(code, 503); assert.equal(body.data.status, 'UNKNOWN'); assert.doesNotMatch(JSON.stringify(body), /secret|SQL|private/);
});
test('Only durable Completed is labeled success, never Pending, Unknown, Failed or Conflict', async () => {
  for (const status of ['COMPLETED','PENDING','UNKNOWN','FAILED','CONFLICT']) {
    let body;
    const res = { status: () => res, json: (value) => { body = value; return res; } };
    await createController({ status: async () => ({ status, message: 'Status operasi.' }) }).status({ query: {}, params: {}, get() {} }, res);
    assert.equal(body.success, status === 'COMPLETED');
  }
});

test('API publishes only after reading durable Completed and status lookup can recover missed publication', async () => {
  const f = fixture();
  assert.equal((await f.service.remove(f.args)).status, 'COMPLETED');
  assert.equal(f.publications.length, 1);
  assert.deepEqual(f.publications[0], { actorUserId: 1, document: { id: 'D', projectId: 'P' },
    operationId: f.op().id, recipientUserIds: [1, 2] });
  assert.equal((await f.service.status(f.args)).status, 'COMPLETED');
  assert.equal(f.counts().resumed, 1);
  assert.equal(f.publications[1].operationId, f.publications[0].operationId);
});

for (const state of ['PENDING', 'UNKNOWN', 'FAILED', 'CONFLICT']) test(`No completion event for durable state ${state}`, async () => {
  const f = fixture({ state }); await f.service.remove(f.args);
  await f.service.status(f.args); assert.equal(f.publications.length, 0);
});

test('An engine result alone is not completion evidence and cannot publish success', async () => {
  const f = fixture({ state: 'PENDING', engineState: 'COMPLETED' });
  assert.notEqual((await f.service.remove(f.args)).status, 'COMPLETED');
  assert.equal(f.publications.length, 0);
});

test('SSE publisher failure does not turn durable Completed into Delete failure', async () => {
  const f = fixture({ publishError: true });
  assert.equal((await f.service.remove(f.args)).status, 'COMPLETED');
  assert.equal((await f.service.status(f.args)).status, 'COMPLETED');
  assert.equal(f.counts().reserved, 1);
});
