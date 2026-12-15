const { pool } = require('../config/documentCoordinationDatabase');
const { pool: businessPool } = require('../config/database');
const { lockGate } = require('./documentGate.repository');
const { isCancelledDelete, pending, digest, retiredDeleteIdentity } = require('../utils/storageNamespace');
const { randomUUID } = require('node:crypto');

const conflict = () => Object.assign(new Error(
  'This document is currently being permanently deleted by an Admin. No further actions are allowed.'
), { statusCode: 409, code: 'DOCUMENT_DELETION_IN_PROGRESS' });

const transaction = async (callback) => {
  const connection = await businessPool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await callback(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
};

const assertGate = async (connection, scope, writerId = null) => {
  const gate = await lockGate(connection, scope);
  if (writerId) {
    // An autocommit evidence read avoids an older business-transaction snapshot,
    // without holding a writer lock across external IO.
    const [writers] = await pool.execute(
      `SELECT lifecycle_state, generation FROM document_writer_operations
       WHERE id = ? AND project_id = ? AND document_id = ?`,
      [writerId, scope.projectId, scope.documentId]
    );
    if (!writers[0] || writers[0].lifecycle_state !== 'ACTIVE'
      || Number(writers[0].generation) !== Number(gate.generation)) throw conflict();
    if (gate.gate_state === 'CLOSED') {
      const [operations] = await connection.execute(
        'SELECT status FROM document_delete_operations WHERE id = ? FOR UPDATE', [gate.delete_operation_id]
      );
      if (operations[0]?.status !== 'QUIESCENCE_PENDING') throw conflict();
    }
  } else if (gate.gate_state !== 'OPEN') throw conflict();
  return gate;
};

const admitWriter = async (writer) => transaction(async (connection) => {
  const gate = writer.documentId ? await assertGate(connection, writer) : null;
  await connection.execute(
    `INSERT INTO document_writer_operations
     (id, project_id, document_id, writer_type, generation, temporary_file_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [writer.id, writer.projectId || null, writer.documentId || null, writer.type,
      gate?.generation || 0, writer.temporaryFileId || null]
  );
  return writer.id;
}).catch((error) => {
  if (error.code === 'ER_DUP_ENTRY' && writer.temporaryFileId) {
    throw Object.assign(new Error('File temporary sedang diproses.'),
      { statusCode: 409, code: 'TEMPORARY_UPLOAD_IN_USE' });
  }
  throw error;
});

const recordIo = async (step, claim) => {
  const connection = claim?.connection ?? await pool.getConnection();
  let committing = false;
  try {
    if (claim) await claim.assertOwned();
    await connection.beginTransaction();
    // Never acquire a coordinator/business lock on this evidence connection.
    const [writers] = await connection.execute(
      'SELECT lifecycle_state FROM document_writer_operations WHERE id = ? FOR UPDATE', [step.writerId]
    );
    if (writers[0]?.lifecycle_state !== 'ACTIVE') throw conflict();
    if (claim?.namespace) await connection.execute(
      `INSERT INTO document_storage_io_steps
       (id, writer_id, provider, operation_type, source_key, destination_key, state, evidence, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'IN_FLIGHT', ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [step.id, step.writerId, step.provider, step.type, step.sourceKey || null, step.destinationKey || null,
        JSON.stringify({ namespace: claim.namespace.id, documentPrefix: claim.prefix })]
    );
    else await connection.execute(
    `INSERT INTO document_storage_io_steps
     (id, writer_id, provider, operation_type, source_key, destination_key, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'IN_FLIGHT', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [step.id, step.writerId, step.provider, step.type, step.sourceKey || null, step.destinationKey || null]
    );
    if (claim) await claim.assertOwned();
    committing = true;
    await connection.commit();
  } catch (error) {
    if (claim && committing) connection.destroy();
    else await connection.rollback().catch(() => connection.destroy());
    throw error;
  } finally { if (!claim) connection.release(); }
};

const finishIo = async ({ id, state, evidence }, claim) => {
  if (claim) await claim.assertOwned();
  const saved = claim?.namespace ? { ...evidence, namespace: claim.namespace.id, documentPrefix: claim.prefix } : evidence;
  const [result] = await (claim?.connection ?? pool).execute(
    `UPDATE document_storage_io_steps SET state = ?, evidence = ?, updated_at = UTC_TIMESTAMP(3)
     WHERE id = ? AND state = 'IN_FLIGHT'`, [state, JSON.stringify(saved), id]
  );
  if (result.affectedRows !== 1) throw new Error('Storage IO completion evidence was not persisted');
};

const finishWriter = async ({ id, scope, dbOutcome, uncertain }) => transaction(async (connection) => {
  if (scope.documentId) await lockGate(connection, scope);
  await connection.execute('SELECT id FROM document_writer_operations WHERE id = ? FOR UPDATE', [id]);
  const [io] = await connection.execute(
    "SELECT id FROM document_storage_io_steps WHERE writer_id = ? AND state <> 'SUCCEEDED' FOR UPDATE", [id]
  );
  const settled = !uncertain && io.length === 0 && ['NOT_STARTED', 'COMMITTED', 'ROLLED_BACK'].includes(dbOutcome);
  await connection.execute(
    `UPDATE document_writer_operations SET lifecycle_state = ?, db_outcome = ?,
     completion_evidence = ?, updated_at = UTC_TIMESTAMP(3)
     WHERE id = ? AND lifecycle_state = 'ACTIVE'`,
    [settled ? 'SETTLED' : 'UNRESOLVED', dbOutcome,
      JSON.stringify({ scopeClosed: true, unresolvedIo: io.length, uncertain }), id]
  );
  return settled;
});

const reserve = async (operation, { beforeReserve, legacyConfirmation } = {}) => {
  const run = async connection => {
    let historyIdentity;
    const gate = await lockGate(connection, operation);
    const [prior] = await connection.execute(
      `SELECT * FROM document_delete_operations
       WHERE project_id = ? AND document_id = ? AND request_identity = ?`,
      [operation.projectId, operation.documentId, operation.requestIdentity]
    );
    if (prior[0]) {
      if (isCancelledDelete(prior[0])) throw pending('DELETE_RESERVATION_CANCELLED');
      return prior[0];
    }
    if (gate.gate_state !== 'OPEN') throw conflict();
    // A rejected preflight rolls back even a newly inserted OPEN coordinator.
    // Holding the gate keeps writer admission/commit serialized with this check.
    if (beforeReserve) await beforeReserve(connection);
    if (operation.retry) {
      const retry = operation.retry;
      const [[retiredKey]] = await connection.execute('SELECT id FROM audit_trail WHERE identity_key=? LIMIT 1',
        [retiredDeleteIdentity(operation.projectId, operation.documentId, operation.requestIdentity)]);
      if (retiredKey) throw pending('DELETE_RETRY_CONFIRMATION_INVALID');
      const [[old]] = await connection.execute('SELECT * FROM document_delete_operations WHERE id=? AND project_id=? AND document_id=? FOR UPDATE',
        [retry.operationId, operation.projectId, operation.documentId]);
      const marker = old && (typeof old.pending_metadata === 'string' ? JSON.parse(old.pending_metadata) : old.pending_metadata)?.reservationRecovery;
      if (!isCancelledDelete(old) || old.status !== 'QUIESCENCE_CONFIRMED' || marker.operationId !== old.id ||
          gate.delete_operation_id != null || old.request_identity === operation.requestIdentity) {
        throw pending('DELETE_RETRY_CONFIRMATION_INVALID');
      }
      const [[savedCancellation]] = await connection.execute(`SELECT id,metadata FROM audit_trail WHERE identity_key=? AND project_id=? AND resource_id=? AND action='Delete Reservation Cancelled'`,
        [`reservation-recovery:${digest(old.id)}`, operation.projectId, operation.documentId]);
      const ticket = marker.confirmation
        ? (marker.reopenedGeneration === String(gate.generation) ? marker.confirmation : null)
        : legacyConfirmation?.(old, gate, savedCancellation?.metadata);
      if (!ticket || ticket !== retry.confirmation) throw pending('DELETE_RETRY_CONFIRMATION_INVALID');
      const [[foreignKey]] = await connection.execute(`SELECT TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE
        WHERE REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME='document_delete_operations' LIMIT 1`);
      const [[incoming]] = await connection.execute(`SELECT
        EXISTS(SELECT 1 FROM document_delete_executions WHERE operation_id=?) OR
        EXISTS(SELECT 1 FROM document_delete_file_manifest WHERE delete_operation_id=?) OR
        EXISTS(SELECT 1 FROM document_admission_coordinators WHERE delete_operation_id=?) AS present`, [old.id, old.id, old.id]);
      if (!savedCancellation || foreignKey || !incoming || Number(incoming.present) !== 0) throw pending('DELETE_RETRY_HISTORY_UNVERIFIED');
      const [[actor]] = await connection.execute(`SELECT u.full_name,u.department_name_snapshot FROM users u JOIN project_memberships m
        ON m.user_id=u.id AND m.project_id=? JOIN projects p ON p.id=m.project_id
        WHERE u.id=? AND u.status='Active' AND m.status='Active' AND m.official_role='Admin' AND p.status='Active' FOR UPDATE`,
      [operation.projectId, operation.userId]);
      if (!actor?.full_name) throw pending('RECOVERY_ADMIN_REQUIRED');
      const identity = retiredDeleteIdentity(old.project_id, old.document_id, old.request_identity);
      const history = JSON.stringify({ version: 1, operation: old, replacementOperationId: operation.id,
        reopenedGeneration: String(gate.generation), cancellationAuditId: savedCancellation.id });
      const [audit] = await connection.execute(`INSERT INTO audit_trail (id,identity_key,project_id,actor_user_id,actor_name,department,official_role,
        action,business_event,detail,resource_type,resource_id,reference,metadata,is_hidden,occurred_at)
        VALUES (?,?,?,?,?,?,'Admin','Retire Cancelled Reservation','Permanent Delete Technical History','Cancelled reservation preserved before replacement.',
        'Document',?,?,?,1,UTC_TIMESTAMP(3))`, [randomUUID(), identity, operation.projectId, operation.userId,
        actor.full_name, actor.department_name_snapshot, operation.documentId, old.document_number_snapshot, history]);
      const [[verified]] = await connection.execute('SELECT metadata FROM audit_trail WHERE identity_key=? FOR UPDATE', [identity]);
      const decoded = typeof verified?.metadata === 'string' ? JSON.parse(verified.metadata) : verified?.metadata;
      if (audit.affectedRows !== 1 || decoded?.operation?.id !== old.id || decoded?.operation?.pending_metadata !== old.pending_metadata ||
          decoded?.operation?.request_identity !== old.request_identity || decoded?.replacementOperationId !== operation.id ||
          Object.keys(old).some(key => JSON.stringify(old[key]) !== JSON.stringify(decoded.operation[key]))) throw pending('DELETE_RETRY_HISTORY_UNVERIFIED');
      const [retired] = await connection.execute(`DELETE FROM document_delete_operations WHERE id=? AND project_id=? AND document_id=?
        AND request_identity=? AND status='QUIESCENCE_CONFIRMED'`, [old.id, old.project_id, old.document_id, old.request_identity]);
      if (retired.affectedRows !== 1) throw pending('DELETE_RETRY_HISTORY_UNVERIFIED');
      historyIdentity = identity;
    }
    const [inserted] = await connection.execute(
      `INSERT INTO document_delete_operations
       (id, project_id, document_id, document_number_snapshot, initiated_by_user_id, reason, request_identity, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [operation.id, operation.projectId, operation.documentId, operation.documentNumber,
        operation.userId, operation.reason || null, operation.requestIdentity]
    );
    const [closed] = await connection.execute(
      `UPDATE document_admission_coordinators SET gate_state = 'CLOSED', delete_operation_id = ?,
       updated_at = UTC_TIMESTAMP(3) WHERE project_id = ? AND document_id = ?`,
      [operation.id, operation.projectId, operation.documentId]
    );
    if (operation.retry && (inserted.affectedRows !== 1 || closed.affectedRows !== 1)) throw pending('DELETE_RETRY_GATE_CHANGED');
    if (historyIdentity) {
      const [linked] = await connection.execute('UPDATE document_delete_operations SET pending_metadata=? WHERE id=?',
        [JSON.stringify({ retryHistoryIdentity: historyIdentity }), operation.id]);
      if (linked.affectedRows !== 1) throw pending('DELETE_RETRY_HISTORY_UNVERIFIED');
    }
    return { id: operation.id, status: 'QUIESCENCE_PENDING' };
  };
  if (!operation.retry) return transaction(run);
  const connection = await businessPool.getConnection();
  const lock = `edms-del:${digest(operation.retry.operationId).slice(0, 48)}`;
  let acquired = false, committing = false, discarded = false;
  const discard = () => { if (!discarded) connection.destroy(); discarded = true; };
  try {
    const [[claim]] = await connection.execute('SELECT GET_LOCK(?,0) AS acquired', [lock]);
    if (Number(claim?.acquired) !== 1) throw pending('DELETE_WORKER_BUSY');
    acquired = true;
    await connection.beginTransaction();
    const result = await run(connection);
    const [[owner]] = await connection.execute('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS owned', [lock]);
    if (Number(owner?.owned) !== 1) throw pending('DELETE_CLAIM_LOST');
    committing = true;
    await connection.commit();
    return result;
  } catch (error) {
    if (committing || !acquired) discard();
    else await connection.rollback().catch(discard);
    throw error;
  } finally {
    if (acquired && !discarded) {
      try {
        const [[released]] = await connection.execute('SELECT RELEASE_LOCK(?) AS released', [lock]);
        if (Number(released?.released) !== 1) discard();
      } catch { discard(); }
    }
    if (!discarded) connection.release();
  }
};

const evaluateQuiescence = async (operationId) => {
  // Resolve immutable identity outside the transaction: an earlier consistent read
  // must not pin a REPEATABLE READ snapshot before acquiring the coordinator lock.
  const [found] = await pool.execute('SELECT * FROM document_delete_operations WHERE id = ?', [operationId]);
  if (!found[0]) return null;
  const operation = found[0];
  if (isCancelledDelete(operation)) throw pending('DELETE_RESERVATION_CANCELLED');
  const scope = { projectId: operation.project_id, documentId: operation.document_id };
  return transaction(async (connection) => {
    const gate = await lockGate(connection, scope);
    if (gate.gate_state !== 'CLOSED' || gate.delete_operation_id !== operationId) throw conflict();
    const [latest] = await connection.execute(
      'SELECT * FROM document_delete_operations WHERE id = ? FOR UPDATE', [operationId]
    );
    if (latest[0]?.status === 'QUIESCENCE_CONFIRMED') {
      return { id: operationId, status: 'QUIESCENCE_CONFIRMED', evidence: JSON.parse(latest[0].pending_metadata) };
    }
    if (latest[0]?.status !== 'QUIESCENCE_PENDING') throw conflict();
    // The gate serializes admission and settlement. No lease or provider HEAD can prove completion.
    const [writers] = await connection.execute(
      `SELECT id FROM document_writer_operations WHERE project_id = ? AND document_id = ?
       AND (lifecycle_state <> 'SETTLED' OR completion_evidence IS NULL
         OR db_outcome NOT IN ('NOT_STARTED', 'COMMITTED', 'ROLLED_BACK'))`,
      [scope.projectId, scope.documentId]
    );
    const [io] = await connection.execute(
      `SELECT s.id FROM document_storage_io_steps s JOIN document_writer_operations w ON w.id = s.writer_id
       WHERE w.project_id = ? AND w.document_id = ? AND s.state <> 'SUCCEEDED'`,
      [scope.projectId, scope.documentId]
    );
    const confirmed = writers.length === 0 && io.length === 0;
    const previous = typeof latest[0].pending_metadata === 'string' ? JSON.parse(latest[0].pending_metadata) : latest[0].pending_metadata;
    const evidence = { ...(previous?.retryHistoryIdentity ? { retryHistoryIdentity: previous.retryHistoryIdentity } : {}),
      pendingWriters: writers.map((w) => w.id), pendingIo: io.map((s) => s.id) };
    await connection.execute(
      `UPDATE document_delete_operations SET status = ?, pending_metadata = ?, updated_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND status = 'QUIESCENCE_PENDING'`,
      [confirmed ? 'QUIESCENCE_CONFIRMED' : 'QUIESCENCE_PENDING', JSON.stringify(evidence), operationId]
    );
    return { id: operationId, status: confirmed ? 'QUIESCENCE_CONFIRMED' : 'QUIESCENCE_PENDING', evidence };
  });
};

const listPendingOperations = async () => {
  const [rows] = await pool.execute("SELECT * FROM document_delete_operations WHERE status = 'QUIESCENCE_PENDING' ORDER BY created_at, id");
  return rows;
};
const listUnresolvedWriters = async ({ projectId, documentId }) => {
  const [rows] = await pool.execute(
    "SELECT * FROM document_writer_operations WHERE project_id = ? AND document_id = ? AND lifecycle_state <> 'SETTLED' ORDER BY created_at, id",
    [projectId, documentId]
  );
  return rows;
};
const listIoSteps = async (writerId) => {
  const [rows] = await pool.execute('SELECT * FROM document_storage_io_steps WHERE writer_id = ? ORDER BY created_at, id', [writerId]);
  return rows;
};
const readAdmissionState = async ({ projectId, documentId }) => {
  const [rows] = await pool.execute(
    'SELECT * FROM document_admission_coordinators WHERE project_id = ? AND document_id = ?', [projectId, documentId]
  );
  return rows[0] || null;
};

module.exports = { transaction, lockGate, assertGate, admitWriter, recordIo, finishIo, finishWriter,
  reserve, evaluateQuiescence, listPendingOperations, listUnresolvedWriters, listIoSteps, readAdmissionState, conflict };
