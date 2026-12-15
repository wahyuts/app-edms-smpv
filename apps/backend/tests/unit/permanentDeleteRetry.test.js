const assert = require('node:assert/strict');
const test = require('node:test');
require('../helpers/offlineRuntimeConfig.cjs')();
const { pool } = require('../../src/config/database');
const { reserve } = require('../../src/repositories/documentCoordination.repository');
const { retiredDeleteIdentity } = require('../../src/utils/storageNamespace');
const { legacyRetryConfirmation } = require('../../src/utils/deleteRetryConfirmation');
const { createRepository } = require('../../src/repositories/documentDelete.repository');

const op = { id: 'new-op', projectId: 'project', documentId: 'doc', documentNumber: 'DRAWING', userId: 1,
  requestIdentity: 'new-hash', retry: { operationId: 'old-op', confirmation: 'server-ticket' } };
const fixture = (t, fault) => {
  const marker = { operationId: 'old-op', state: 'CANCELLED_BEFORE_IO', reopenedGeneration: '2', confirmation: 'server-ticket' };
  let state = { old: { id: 'old-op', project_id: 'project', document_id: 'doc', status: 'QUIESCENCE_CONFIRMED',
    document_number_snapshot: 'DRAWING', request_identity: 'old-hash', pending_metadata: JSON.stringify({ reservationRecovery: marker }),
    reason: 'old reason', created_at: '2026-01-01T00:00:00.000Z', initiated_by_user_id: 1 },
  replacement: null, history: null, gate: { gate_state: 'OPEN', delete_operation_id: null, generation: 2 } };
  const trace = []; let backup;
  const mutation = affectedRows => [{ affectedRows }];
  const connection = {
    async beginTransaction() { backup = structuredClone(state); trace.push('begin'); },
    async commit() { trace.push('commit'); if (fault === 'ack-lost') throw new Error('ack lost'); },
    async rollback() { state = backup; trace.push('rollback'); },
    release() { trace.push('release'); }, destroy() { trace.push('destroy'); },
    async execute(sql, args) {
      if (/GET_LOCK/.test(sql)) return [[{ acquired: fault === 'busy' ? 0 : 1 }]];
      if (/IS_USED_LOCK/.test(sql)) return [[{ owned: 1 }]];
      if (/RELEASE_LOCK/.test(sql)) return [[{ released: 1 }]];
      if (sql.startsWith('INSERT INTO document_admission')) return mutation(0);
      if (sql.startsWith('SELECT * FROM document_admission')) return [[state.gate]];
      if (/WHERE project_id = \? AND document_id = \? AND request_identity/.test(sql)) return [[state.replacement].filter(Boolean)];
      if (sql.startsWith('SELECT * FROM document_delete_operations WHERE id=')) return [[state.old].filter(Boolean)];
      if (sql.startsWith('SELECT id,metadata FROM audit_trail WHERE identity_key=? AND')) return [[{ id: 'cancellation-event' }]];
      if (sql.startsWith('SELECT id FROM audit_trail')) return [fault === 'replay' ? [{ id: 'prior' }] : []];
      if (sql.includes('information_schema.KEY_COLUMN_USAGE')) return [fault === 'fk' ? [{ TABLE_NAME: 'unreviewed' }] : []];
      if (sql.includes('AS present')) return [[{ present: fault === 'manifest' ? 1 : 0 }]];
      if (sql.startsWith('SELECT u.full_name')) return [[{ full_name: 'Test Admin' }]];
      if (sql.startsWith('INSERT INTO audit_trail')) {
        trace.push('archive'); assert.equal(args[1], retiredDeleteIdentity('project', 'doc', 'old-hash'));
        if (fault === 'audit') return mutation(0);
        state.history = JSON.parse(args.at(-1)); return mutation(1);
      }
      if (sql.startsWith('SELECT metadata FROM audit_trail')) return [[{ metadata: state.history }]];
      if (sql.startsWith('DELETE FROM document_delete_operations')) { trace.push('retire'); state.old = null; return mutation(1); }
      if (sql.includes('INSERT INTO document_delete_operations')) {
        trace.push('reserve'); state.replacement = { id: args[0], request_identity: args[6] }; return mutation(1);
      }
      if (sql.includes("SET gate_state = 'CLOSED'")) {
        state.gate = { ...state.gate, gate_state: 'CLOSED', delete_operation_id: args[0] }; return mutation(fault === 'gate' ? 0 : 1);
      }
      if (sql.startsWith('UPDATE document_delete_operations SET pending_metadata')) return mutation(1);
      assert.fail(sql);
    },
  };
  t.mock.method(pool, 'getConnection', async () => connection);
  return { trace, get state() { return state; } };
};

test('fresh authorization and preflight precede atomic cancellation archive, retirement, and replacement', async t => {
  const f = fixture(t);
  const old = structuredClone(f.state.old);
  const result = await reserve(op, { beforeReserve: () => f.trace.push('preflight') });
  assert.equal(result.id, 'new-op');
  assert.deepEqual(f.state.history.operation, old);
  assert.equal(f.state.history.replacementOperationId, result.id);
  assert.equal(f.state.gate.delete_operation_id, result.id);
  assert.deepEqual(f.trace, ['begin', 'preflight', 'archive', 'retire', 'reserve', 'commit', 'release']);
});

for (const fault of ['fk', 'manifest', 'replay', 'audit', 'gate', 'busy']) {
  test(`unsafe replacement (${fault}) cannot commit or retire the old reservation`, async t => {
    const f = fixture(t, fault); const before = structuredClone(f.state);
    await assert.rejects(reserve(op));
    assert.deepEqual(f.state, before);
    assert.ok(!f.trace.includes('commit'));
  });
}

test('old or invalid confirmation cannot claim the reopened gate', async t => {
  const f = fixture(t);
  await assert.rejects(reserve({ ...op, retry: { ...op.retry, confirmation: 'wrong' } }), { code: 'DELETE_RETRY_CONFIRMATION_INVALID' });
  assert.equal(f.state.gate.gate_state, 'OPEN');
  assert.equal(f.state.old.id, 'old-op');
  assert.equal(f.state.history, null);
});

test('a lost replacement COMMIT acknowledgement discards the session without a repeat mutation', async t => {
  const f = fixture(t, 'ack-lost');
  await assert.rejects(reserve(op), /ack lost/);
  assert.equal(f.trace.filter(s => s === 'reserve').length, 1);
  assert.equal(f.trace.at(-1), 'destroy');
  assert.ok(!f.trace.includes('rollback'));
});

test('legacy confirmation requires original audit evidence and is bound to the reopened generation', () => {
  const marker = { state: 'CANCELLED_BEFORE_IO', operationId: 'old-op', approvalDigest: '1'.repeat(64),
    snapshotDigest: '2'.repeat(64), actorUserId: 1, recoveredAt: '2026-01-01T00:00:00Z' };
  const old = { id: 'old-op', project_id: 'project', document_id: 'doc', pending_metadata: { reservationRecovery: marker } };
  const gate = { gate_state: 'OPEN', delete_operation_id: null, generation: 2 };
  const issue = (g, audit) => legacyRetryConfirmation(old, g, audit, 'offline-key');
  assert.match(issue(gate, marker), /^[a-f0-9]{64}$/);
  assert.notEqual(issue(gate, marker), issue({ ...gate, generation: 3 }, marker));
  assert.equal(issue({ ...gate, gate_state: 'CLOSED' }, marker), null);
  assert.equal(issue(gate, { ...marker, approvalDigest: '3'.repeat(64) }), null);
  assert.equal(issue(gate, null), null);
});

for (const failure of [null, 'manifest', 'wrong-document']) {
  test(`safe-cancellation repository ${failure || 'persists verified scope, marker, gate and audit'}`, async () => {
    const old = { ...op, id: 'old-op', document_id: 'doc', project_id: 'project', document_number_snapshot: 'DRAWING',
      initiated_by_user_id: 1, status: 'QUIESCENCE_CONFIRMED', pending_metadata: '{"pendingWriters":[],"pendingIo":[]}' };
    const repo = createRepository({ coordination: { lockGate: async () => ({ gate_state: 'CLOSED', delete_operation_id: old.id, generation: 1 }) } });
    const writes = [];
    const connection = { async execute(sql, args) {
      if (sql.startsWith('SELECT * FROM document_delete_operations')) return [[old]];
      if (sql.startsWith('SELECT id FROM document_writer_operations') || sql.startsWith('SELECT s.id FROM') ||
          sql.startsWith('SELECT operation_id FROM document_delete_executions')) return [[]];
      if (sql.startsWith('SELECT id FROM document_delete_file_manifest')) return [failure === 'manifest' ? [{ id: 'file' }] : []];
      if (sql.startsWith('SELECT id,project_id,document_number')) return [[{ id: 'doc', project_id: 'project',
        document_number: failure === 'wrong-document' ? 'OTHER' : 'DRAWING' }]];
      if (sql.startsWith('SELECT u.full_name')) return [[{ full_name: 'Admin' }]];
      if (/^(UPDATE|INSERT) /.test(sql)) { writes.push({ sql, args }); return [{ affectedRows: 1 }]; }
      assert.fail(sql);
    } };
    if (failure) {
      await assert.rejects(repo.cancelBeforeIo(connection, old, 'FOLDER_UNKNOWN_OBJECT'),
        { code: failure === 'manifest' ? 'RECOVERY_SIDE_EFFECT_EVIDENCE_EXISTS' : 'RECOVERY_TARGET_CHANGED' });
      assert.equal(writes.length, 0);
    } else {
      await repo.cancelBeforeIo(connection, old, 'FOLDER_UNKNOWN_OBJECT');
      assert.equal(writes.length, 3);
      const marker = JSON.parse(writes[0].args[0]).reservationRecovery;
      assert.equal(marker.state, 'CANCELLED_BEFORE_IO');
      assert.equal(marker.reopenedGeneration, '2');
      assert.deepEqual(writes[1].args, ['project', 'doc', 'old-op', '1']);
      assert.equal(JSON.parse(writes[2].args.at(-1)).confirmation, undefined);
    }
  });
}
