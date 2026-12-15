const { validateStorageKey, validateProjectFolderSegment } = require('../validators/storage.validator');
const { validateDocumentFolderSegment } = require('./documentFolderName');
const { pending, sameNamespace } = require('./storageNamespace');

const validateDocumentPrefix = (prefix) => {
  if (typeof prefix !== 'string' || !prefix.endsWith('/')) throw pending('FOLDER_SCOPE_INVALID');
  const key = prefix.slice(0, -1);
  if (validateStorageKey(key) !== key) throw pending('FOLDER_SCOPE_INVALID');
  const parts = key.split('/');
  if (parts.length !== 4 || parts[0] !== 'projects' || parts[2] !== 'documents') throw pending('FOLDER_SCOPE_INVALID');
  validateProjectFolderSegment(parts[1]);
  validateDocumentFolderSegment(parts[3]);
  return key;
};

const documentPrefixOf = (key) => {
  try {
    if (validateStorageKey(key) !== key || key.split('/').length <= 4) throw pending('FOLDER_SCOPE_INVALID');
    const prefix = key.split('/').slice(0, 4).join('/') + '/';
    validateDocumentPrefix(prefix);
    return prefix;
  } catch { throw pending('FOLDER_SCOPE_INVALID'); }
};

// Callers must obtain all owned file references and corroborate any unbound file
// independently. A resolved location is not permission to delete its objects.
const resolveDocumentFolder = ({ projectId, projectCode, legacyProjectCode, documentId, files, namespace }) => {
  if (!projectId || !projectCode || !documentId || !namespace?.id || !namespace.encoded || !files?.length) {
    throw pending('FOLDER_PROVENANCE_REQUIRED');
  }
  let prefix;
  for (const file of files) {
    if (file.projectId !== projectId || file.documentId !== documentId || !file.id
        || (file.namespace && (!sameNamespace(file.namespace, namespace) || file.boundKey !== file.key))
        || (!file.namespace && (file.boundKey != null || file.observedInNamespace !== true))
        || file.aliases?.some(alias => alias !== file.key)) {
      throw pending('FOLDER_OWNERSHIP_AMBIGUOUS');
    }
    const candidate = documentPrefixOf(file.key);
    if (![projectCode, legacyProjectCode].includes(candidate.split('/')[1]) || (prefix && candidate !== prefix)) throw pending('FOLDER_OWNERSHIP_AMBIGUOUS');
    prefix = candidate;
  }
  return Object.freeze({ projectId, documentId, namespace, prefix });
};

const deriveFolderTargets = (inventory, proof) => {
  if (!inventory.manifest?.length) throw pending('FOLDER_PROVENANCE_REQUIRED');
  const result = new Map();
  for (const file of inventory.manifest) {
    const prefix = file.key.split('/').slice(0, 4).join('/') + '/';
    validateDocumentPrefix(prefix);
    if (!file.key.startsWith(prefix) || (proof
      ? prefix !== proof.prefix || !sameNamespace(proof.namespace, file.namespace)
      : prefix.split('/')[3] !== inventory.document.document_number)) throw pending('FOLDER_OWNERSHIP_AMBIGUOUS');
    const identity = JSON.stringify([file.namespace.id, prefix]);
    if (!result.has(identity)) result.set(identity, { namespace: file.namespace, prefix, fileKeys: [],
      ...(file.localIdentity ? { rootIdentity: file.localIdentity.rootIdentity } : {}) });
    const target = result.get(identity);
    if (!sameNamespace(target.namespace, file.namespace) || target.rootIdentity !== file.localIdentity?.rootIdentity) throw pending('FOLDER_OWNERSHIP_AMBIGUOUS');
    target.fileKeys.push(file.key);
  }
  return [...result.values()].sort((a, b) => JSON.stringify([a.namespace.id, a.prefix]).localeCompare(JSON.stringify([b.namespace.id, b.prefix])));
};

module.exports = { validateDocumentPrefix, documentPrefixOf, resolveDocumentFolder, deriveFolderTargets };
