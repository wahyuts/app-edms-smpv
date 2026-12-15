const path = require('node:path');
const { STORAGE_DIRECTORIES } = require('../constants/storage.constants');
const { sanitizeFileName } = require('./fileName');
const { buildDocumentFolderSegment } = require('./documentFolderName');
const { validateDocumentPrefix } = require('./documentFolder');
const { validateStorageKey } = require('../validators/storage.validator');

const toStorageSafeSegment = (value) => {
  const sanitized = sanitizeFileName(String(value || ''))
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  return sanitized || 'file';
};

const buildNewDocumentPrefix = ({ projectCode, documentNumber }) => {
  const prefix = [STORAGE_DIRECTORIES.PROJECTS, toStorageSafeSegment(projectCode), STORAGE_DIRECTORIES.DOCUMENTS,
    buildDocumentFolderSegment(documentNumber)].join('/') + '/';
  try { validateDocumentPrefix(prefix); }
  catch { throw Object.assign(new Error('Lokasi penyimpanan project tidak valid.'), { code: 'DOCUMENT_STORAGE_KEY_INVALID', statusCode: 422 }); }
  return prefix;
};

const scopedKey = (prefix, ...parts) => {
  const key = `${validateDocumentPrefix(prefix)}/${parts.join('/')}`;
  if (key.length > 255 || validateStorageKey(key) !== key || parts.some(part => /[\\/]/.test(part))) {
    throw Object.assign(new Error('Lokasi penyimpanan dokumen tidak valid.'), { code: 'DOCUMENT_STORAGE_KEY_INVALID', statusCode: 422 });
  }
  return key;
};

const formatSubmitDate = (date = new Date()) => {
  const submittedAt = date instanceof Date ? date : new Date(date);

  if (Number.isNaN(submittedAt.getTime())) {
    throw new Error('[STORAGE] submit date is invalid');
  }

  return submittedAt.toISOString().slice(0, 10).replace(/-/g, '');
};

const getShortFileId = (fileId) => {
  const normalizedFileId = String(fileId || '').trim();
  const stableIdentity = normalizedFileId.includes('-')
    ? normalizedFileId.split('-').find((segment) => segment.length >= 8) || normalizedFileId
    : normalizedFileId;

  return toStorageSafeSegment(stableIdentity.slice(0, 8) || normalizedFileId.slice(0, 8));
};

const buildCanonicalPhysicalFileName = ({
  documentNumber,
  fileId,
  originalFileName,
  revisionLabel,
  submittedAt = new Date(),
}) => {
  const safeOriginalFileName = sanitizeFileName(originalFileName);
  const extension = path.extname(safeOriginalFileName);
  const baseName = path.basename(safeOriginalFileName, extension);
  const submitDate = formatSubmitDate(submittedAt);
  const shortFileId = getShortFileId(fileId);

  return toStorageSafeSegment(
    `${documentNumber}_${revisionLabel}_${submitDate}_${shortFileId}_${baseName}${extension}`
  );
};

const buildRevisionStorageKey = ({
  documentPrefix,
  documentNumber,
  physicalFileName,
  projectCode,
  revisionLabel,
}) => {
  if (documentPrefix !== undefined) return scopedKey(documentPrefix, STORAGE_DIRECTORIES.REVISIONS,
    toStorageSafeSegment(revisionLabel), physicalFileName);
  return [
    STORAGE_DIRECTORIES.PROJECTS,
    toStorageSafeSegment(projectCode),
    STORAGE_DIRECTORIES.DOCUMENTS,
    toStorageSafeSegment(documentNumber),
    STORAGE_DIRECTORIES.REVISIONS,
    toStorageSafeSegment(revisionLabel),
    physicalFileName,
  ].join('/');
};

const getAttachmentDirectoryForWorkflowStatus = (workflowStatus) => {
  return String(workflowStatus || '').startsWith('Project')
    ? STORAGE_DIRECTORIES.PROJECT_COMMENTS
    : STORAGE_DIRECTORIES.PROCESS_COMMENTS;
};

const buildAttachmentPhysicalFileName = ({ attachmentId, originalFileName }) => {
  const safeOriginalFileName = sanitizeFileName(originalFileName);
  const extension = path.extname(safeOriginalFileName);
  const baseName = path.basename(safeOriginalFileName, extension);
  const shortAttachmentId = getShortFileId(attachmentId);

  return toStorageSafeSegment(`${shortAttachmentId}_${baseName}${extension}`);
};

const buildAttachmentStorageKey = ({
  documentPrefix,
  documentNumber,
  physicalFileName,
  projectCode,
  workflowStatus,
}) => {
  if (documentPrefix !== undefined) return scopedKey(documentPrefix, STORAGE_DIRECTORIES.ATTACHMENTS,
    getAttachmentDirectoryForWorkflowStatus(workflowStatus), physicalFileName);
  return [
    STORAGE_DIRECTORIES.PROJECTS,
    toStorageSafeSegment(projectCode),
    STORAGE_DIRECTORIES.DOCUMENTS,
    toStorageSafeSegment(documentNumber),
    STORAGE_DIRECTORIES.ATTACHMENTS,
    getAttachmentDirectoryForWorkflowStatus(workflowStatus),
    physicalFileName,
  ].join('/');
};

module.exports = {
  buildAttachmentPhysicalFileName,
  buildAttachmentStorageKey,
  buildCanonicalPhysicalFileName,
  buildNewDocumentPrefix,
  buildRevisionStorageKey,
  formatSubmitDate,
  getAttachmentDirectoryForWorkflowStatus,
  getShortFileId,
  toStorageSafeSegment,
};
