const RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i;
const invalid = () => Object.assign(new Error('Nomor dokumen tidak dapat digunakan sebagai lokasi penyimpanan.'), {
  code: 'DOCUMENT_FOLDER_NAME_INVALID', statusCode: 422,
});

const validateDocumentFolderSegment = (value) => {
  if (typeof value !== 'string' || value.length > 255) throw invalid();
  const [base, positions, extra] = value.split('~');
  if (extra !== undefined || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(base) || base.endsWith('.')
      || base.includes('..') || RESERVED_DEVICE.test(base)) throw invalid();
  if (positions !== undefined) {
    if (!/^[1-9]\d*(?:-[1-9]\d*)*$/.test(positions)) throw invalid();
    const count = [...base].filter(c => c === '_').length;
    let previous = 0;
    for (const position of positions.split('-').map(Number)) {
      if (!Number.isSafeInteger(position) || position <= previous || position > count) throw invalid();
      previous = position;
    }
  }
  return value;
};

const buildDocumentFolderSegment = (documentNumber) => {
  if (typeof documentNumber !== 'string' || !/^[A-Za-z0-9._ -]+$/.test(documentNumber)
      || documentNumber !== documentNumber.trim()) throw invalid();
  let ordinal = 0;
  const originals = [];
  const base = documentNumber.replace(/[ _]/g, (character) => {
    ordinal += 1;
    if (character === '_') originals.push(ordinal);
    return '_';
  });
  return validateDocumentFolderSegment(base + (originals.length ? `~${originals.join('-')}` : ''));
};

module.exports = { buildDocumentFolderSegment, validateDocumentFolderSegment };
