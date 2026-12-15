const { randomUUID, createHash } = require('node:crypto');
const { createRepository } = require('../repositories/permanentDeleteApi.repository');
const { createOwnershipPreflight } = require('./legacyDeleteRestriction.service');
const { createEligibilityPreflight } = require('./deleteEligibility.service');
const realtimeDocumentPublisher = require('./realtimeDocumentPublisher.service');
const logger = require('../config/logger');
const { digest, isCancelledDelete: isRecovered } = require('../utils/storageNamespace');
const { reservationMarker, legacyRetryConfirmation } = require('../utils/deleteRetryConfirmation');

const fault = (statusCode, message, data = {}) => Object.assign(new Error(message), { statusCode, publicDeleteError: true, data });
const LEGACY_REASON = 'LEGACY_STORAGE_OWNERSHIP_UNVERIFIED';
const LEGACY_TITLE = 'Dokumen Tidak Dapat Dihapus Permanen';
const LEGACY_MESSAGE = 'Dokumen ini merupakan dokumen lama yang dibuat sebelum fitur Permanent Delete diterapkan. Karena informasi penyimpanannya belum dapat diverifikasi, dokumen tidak dapat dihapus secara permanen.\n\nDokumen tetap dapat digunakan dan dikelola seperti biasa.';
const restrictionResult = (args) => ({ status: 'CONFLICT', reasonCode: LEGACY_REASON,
  projectId: args.projectId, documentId: args.documentId, title: LEGACY_TITLE, message: LEGACY_MESSAGE });
const possibleResult = (args) => ({ ...restrictionResult(args), reasonCode: 'DELETE_OWNERSHIP_UNVERIFIED',
  message: `Kemungkinan ${LEGACY_MESSAGE.charAt(0).toLowerCase()}${LEGACY_MESSAGE.slice(1)}` });
const createPermanentDeleteApi = ({ pool, coordination, engine, storage, retrySecret, publishCompleted = realtimeDocumentPublisher.publishDocumentDeleted }) => {
  const enhanced = Boolean(storage?.documentFolderProtocol);
  const repository = createRepository({ pool });
  const ownershipPreflight = createOwnershipPreflight({ repository });
  const eligibilityPreflight = createEligibilityPreflight({ storage });
  const preflight = async (connection, args) => {
    const legacy = await ownershipPreflight(connection, args.projectId, args.documentId);
    if (legacy.blocked) return restrictionResult(args);
    const eligibility = await eligibilityPreflight(connection, args.projectId, args.documentId);
    if (!eligibility.blocked) return null;
    if (/^(FOLDER_|DOCUMENT_FOLDER_)/.test(eligibility.reasonCode)) return { status: 'CONFLICT', reasonCode: 'DELETE_FOLDER_UNVERIFIED',
      projectId: args.projectId, documentId: args.documentId, message: 'Kepemilikan folder dokumen belum dapat diverifikasi.' };
    return possibleResult(args);
  };
  const authorize = async ({ actorUserId, activeProject, projectId, documentId }) => {
    if (!actorUserId) throw fault(401, 'Silakan login terlebih dahulu.');
    if (typeof projectId !== 'string' || !projectId || projectId.length > 64 || typeof documentId !== 'string' || !documentId || documentId.length > 64) {
      throw fault(422, 'Identitas project atau dokumen tidak valid.');
    }
    if (activeProject?.id !== projectId) throw fault(403, 'Project aktif tidak sesuai.');
    const membership = await repository.authorize(projectId, actorUserId);
    if (membership?.official_role !== 'Admin') throw fault(403, 'Hanya Admin pada project aktif yang dapat menghapus dokumen.');
  };
  const describe = async (op, fallback, { retired = false } = {}) => {
    if (isRecovered(op)) {
      const marker = reservationMarker(op);
      let confirmation;
      if (!retired && enhanced) {
        confirmation = marker.confirmation;
        if (!confirmation && retrySecret) {
          const gate = await repository.retryGate(op.project_id, op.document_id);
          const audit = await repository.cancellationAudit(`reservation-recovery:${digest(op.id)}`, op.project_id, op.document_id);
          confirmation = legacyRetryConfirmation(op, gate, audit?.metadata, retrySecret);
        }
      }
      return { status: 'CONFLICT', reasonCode: 'DELETE_RESERVATION_CANCELLED', operationId: op.id,
        projectId: op.project_id, documentId: op.document_id,
        ...(confirmation && { retryConfirmation: { operationId: op.id, confirmation } }),
        message: 'Reservation penghapusan sebelumnya telah dibatalkan melalui recovery. Dokumen tetap dapat digunakan.' };
    }
    const { execution, attempts, uncertain } = await repository.state(op);
    const base = { operationId: op.id, projectId: op.project_id, documentId: op.document_id, documentNumber: op.document_number_snapshot };
    if (execution?.phase === 'COMPLETED') {
      const completed = JSON.parse(execution.completion_snapshot);
      try {
        const recipientUserIds = await repository.realtimeRecipients(op.project_id);
        await publishCompleted({ actorUserId: op.initiated_by_user_id,
          document: { id: op.document_id, projectId: op.project_id }, operationId: op.id, recipientUserIds });
      } catch {
        // Completion is already durable. Realtime failure must not change its outcome.
        logger.error('[REALTIME_PUBLISHER]', 'event=permanent_delete_publish_failed', `operationId=${op.id}`);
      }
      return { ...base, status: 'COMPLETED', completedAt: completed.completedAt, message: 'Dokumen berhasil dihapus permanen.' };
    }
    if (uncertain || attempts.some((item) => ['UNKNOWN','IN_FLIGHT'].includes(item.state))) {
      return { ...base, status: 'UNKNOWN', message: 'Hasil penghapusan belum dapat dipastikan. Periksa status operasi; jangan membuat permintaan baru.' };
    }
    if (fallback?.reason === 'DELETE_WORKER_BUSY') return { ...base, status: 'CONFLICT', message: 'Penghapusan dokumen sedang diproses.' };
    if (execution?.pending_reason === 'CLEANUP_INTERRUPTED' && attempts.length && attempts.every((item) => item.state === 'SUCCEEDED')) {
      return { ...base, status: 'FAILED', message: 'Penyimpanan hasil penghapusan belum berhasil. Dokumen belum dihapus sepenuhnya.' };
    }
    return { ...base, status: 'PENDING', message: 'Penghapusan tertunda. Penyelesaian operasi atau bukti keamanan file belum lengkap.' };
  };
  const status = async (args) => {
    await authorize(args);
    const op = await repository.operation(args.projectId, args.documentId);
    if (enhanced && op) await repository.assertHistory(op);
    if (enhanced && args.operationId && op?.id !== args.operationId) {
      const prior = await repository.archived(args.projectId, args.documentId, { operationId: args.operationId });
      if (prior) return describe(prior, null, { retired: true });
    }
    if (!op && !args.operationId) {
      const document = await repository.document(args.documentId);
      if (document?.project_id === args.projectId) {
        // A lost rejection response has no operation to poll. Recalculate only
        // through reads; never reserve/resume or release an existing operation.
        let check;
        try { check = await repository.readOwnershipSnapshot(c => preflight(c, args)); }
        catch { /* An unconfirmed legacy hint must preserve the original 404 response. */ }
        const raced = await repository.operation(args.projectId, args.documentId);
        if (raced) return describe(raced);
        if (check) return check;
      }
    }
    if (!op || (args.operationId && op.id !== args.operationId)) throw fault(404, 'Operasi penghapusan tidak ditemukan.');
    return describe(op);
  };
  const remove = async (args) => {
    await authorize(args);
    if (typeof args.requestKey !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(args.requestKey)) throw fault(422, 'Identitas permintaan tidak valid.');
    if (args.reason != null && (typeof args.reason !== 'string' || args.reason.trim().length > 1000)) throw fault(422, 'Alasan maksimal 1000 karakter.');
    const reason = args.reason?.trim() || null;
    const requestIdentity = createHash('sha256').update(args.requestKey).digest('hex');
    const sameRequest = operation => operation?.request_identity === requestIdentity &&
      String(operation.initiated_by_user_id) === String(args.actorUserId);
    let op = await repository.operation(args.projectId, args.documentId);
    let retry;
    if (enhanced) {
      if (op) await repository.assertHistory(op);
      const archived = await repository.archived(args.projectId, args.documentId, { requestIdentity });
      if (archived) return describe(archived, null, { retired: true });
      if (op && isRecovered(op) && op.request_identity !== requestIdentity && args.retry?.operationId === op.id &&
          typeof args.retry.confirmation === 'string' && /^(?:[a-f0-9-]{36}|[a-f0-9]{64})$/.test(args.retry.confirmation)) retry = args.retry;
    }
    if (op && isRecovered(op)) {
      if (!retry) {
        const rejection = enhanced ? null : await repository.readOwnershipSnapshot(c => preflight(c, args));
        return rejection || describe(op);
      }
      op = null;
    }
    if (op && !sameRequest(op)) {
      if ((await describe(op)).status === 'COMPLETED') {
        if (!enhanced) await engine.resume(op.id);
        return describe(op);
      }
      throw fault(409, 'Operasi penghapusan untuk dokumen ini sudah tersedia.', { ...(await describe(op)), status: 'CONFLICT' });
    }
    if (!op) {
      const document = await repository.document(args.documentId);
      if (!document) throw fault(404, 'Dokumen tidak ditemukan.');
      if (document.project_id !== args.projectId) throw fault(403, 'Dokumen tidak termasuk project aktif.');
      const proposedId = randomUUID();
      let reservedId = proposedId;
      try {
        const reserved = await coordination.reserve({ id: proposedId, projectId: args.projectId, documentId: args.documentId,
          documentNumber: document.document_number, userId: args.actorUserId, reason, requestIdentity, ...(retry && { retry }) }, {
          ...(retrySecret && { legacyConfirmation: (op, gate, evidence) => legacyRetryConfirmation(op, gate, evidence, retrySecret) }),
          beforeReserve: async connection => {
            const result = await preflight(connection, args);
            if (!result) return;
            throw fault(409, result.message, result);
          },
        });
        reservedId = reserved?.id ?? proposedId;
      } catch (error) {
        if (error.publicDeleteError) throw error;
        if (retry && error.code === 'DELETE_RETRY_CONFIRMATION_INVALID') throw fault(409, 'Konfirmasi penghapusan baru tidak valid.', { status: 'CONFLICT' });
        op = await repository.operation(args.projectId, args.documentId);
        if (!op) throw error;
        if (!sameRequest(op)) {
          throw fault(409, 'Penghapusan dokumen sedang diproses.', { ...(await describe(op)), status: 'CONFLICT' });
        }
        if (enhanced) { await repository.assertHistory(op); return describe(op); }
      }
      op = await repository.operation(args.projectId, args.documentId);
      if (enhanced && (op?.id !== reservedId || !sameRequest(op))) {
        const archived = await repository.archived(args.projectId, args.documentId, { requestIdentity });
        if (archived?.id === reservedId) return describe(archived, null, { retired: true });
        throw fault(409, 'Reservasi penghapusan berubah. Periksa status operasi.', { status: 'CONFLICT', operationId: reservedId });
      }
      if (enhanced) await repository.assertHistory(op);
    }
    const before = await describe(op);
    if (enhanced && isRecovered(op)) return before;
    if (before.status === 'UNKNOWN') return before;
    if (before.status !== 'COMPLETED') {
      const gate = await coordination.evaluateQuiescence(op.id);
      if (gate?.status !== 'QUIESCENCE_CONFIRMED') return describe(op);
    }
    const result = await engine.resume(op.id);
    if (enhanced && result.reason === 'DELETE_RESERVATION_CANCELLED') {
      const cancelled = await repository.operation(args.projectId, args.documentId);
      if (cancelled?.id === op.id && isRecovered(cancelled)) return describe(cancelled);
      const archived = await repository.archived(args.projectId, args.documentId, { operationId: op.id });
      if (archived) return describe(archived, null, { retired: true });
    }
    return describe(op, result);
  };
  return Object.freeze({ remove, status });
};

module.exports = { createPermanentDeleteApi };
