const { createHmac } = require('node:crypto');

const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const reservationMarker = op => parse(op?.pending_metadata)?.reservationRecovery;

const legacyRetryConfirmation = (op, gate, audit, secret) => {
  const marker = reservationMarker(op);
  const history = parse(audit);
  if (!secret || marker?.state !== 'CANCELLED_BEFORE_IO' || marker.operationId !== op.id || marker.confirmation ||
      gate?.gate_state !== 'OPEN' || gate.delete_operation_id != null || !/^[0-9]+$/.test(String(gate.generation)) ||
      BigInt(gate.generation) < 2n || !/^[a-f0-9]{64}$/.test(marker.approvalDigest || '') ||
      !/^[a-f0-9]{64}$/.test(marker.snapshotDigest || '') || !marker.actorUserId || !marker.recoveredAt ||
      ['state','operationId','approvalDigest','snapshotDigest','actorUserId','recoveredAt'].some(k => history?.[k] !== marker[k])) return null;
  return createHmac('sha256', secret).update(JSON.stringify(['permanent-delete-retry-v1', op.project_id, op.document_id,
    op.id, String(gate.generation), marker.approvalDigest, marker.snapshotDigest])).digest('hex');
};

module.exports = { reservationMarker, legacyRetryConfirmation };
