import yauzl from 'yauzl';

const MiB = 1024 * 1024;

export const WORKBOOK_LIMITS = Object.freeze({
  compressedBytes: 20 * MiB,
  expandedBytes: 64 * MiB,
  entryBytes: 12 * MiB,
  entries: 2000,
  worksheets: 200,
});

export async function validateWorkbookArchive(
  buffer,
  limits = WORKBOOK_LIMITS
) {
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length === 0 ||
    buffer.length > limits.compressedBytes
  ) {
    throw new Error(
      'Excel workbook exceeds the allowed file size or is empty.'
    );
  }

  let zip;

  try {
    zip = await yauzl.fromBufferPromise(buffer, {
      validateEntrySizes: true,
      strictFileNames: true,
    });
  } catch {
    throw new Error(
      'Invalid, encrypted or unsupported Excel workbook.'
    );
  }

  const names = new Set();

  let entryCount = 0;
  let worksheetCount = 0;
  let declaredBytes = 0;
  let expandedBytes = 0;

  try {
    if (zip.entryCount > limits.entries) {
      throw new Error(
        'Excel workbook contains too many archive entries.'
      );
    }

    for await (const entry of zip.eachEntry()) {
      entryCount += 1;

      if (entryCount > limits.entries) {
        throw new Error(
          'Excel workbook contains too many archive entries.'
        );
      }

      const name = entry.fileName.toLowerCase();

      if (names.has(name)) {
        throw new Error(
          'Excel workbook contains duplicate archive entries.'
        );
      }

      names.add(name);

      if ((entry.generalPurposeBitFlag & 1) !== 0) {
        throw new Error(
          'Password-protected Excel workbooks are not supported.'
        );
      }

      if (
        !Number.isSafeInteger(entry.uncompressedSize) ||
        entry.uncompressedSize < 0 ||
        entry.uncompressedSize > limits.entryBytes
      ) {
        throw new Error(
          'An Excel workbook entry exceeds the allowed size.'
        );
      }

      declaredBytes += entry.uncompressedSize;

      if (declaredBytes > limits.expandedBytes) {
        throw new Error(
          'Excel workbook exceeds the expanded size limit.'
        );
      }

      if (
        /^xl\/worksheets\/[^/]+\.xml$/i.test(name)
      ) {
        worksheetCount += 1;

        if (worksheetCount > limits.worksheets) {
          throw new Error(
            'Excel workbook contains too many worksheets.'
          );
        }
      }

      if (name.endsWith('/')) {
        if (entry.uncompressedSize !== 0) {
          throw new Error(
            'Invalid Excel workbook directory entry.'
          );
        }

        continue;
      }

      // Stream and discard decompressed data.
      // Never write archive contents to disk.
      const stream =
        await zip.openReadStreamPromise(entry);

      let actualEntryBytes = 0;

      for await (const chunk of stream) {
        actualEntryBytes += chunk.length;
        expandedBytes += chunk.length;

        if (
          actualEntryBytes > limits.entryBytes ||
          expandedBytes > limits.expandedBytes
        ) {
          throw new Error(
            'Excel workbook exceeds the expanded size limit.'
          );
        }
      }

      if (actualEntryBytes !== entry.uncompressedSize) {
        throw new Error(
          'Excel workbook entry size does not reconcile.'
        );
      }
    }

    if (
      entryCount !== zip.entryCount ||
      expandedBytes !== declaredBytes
    ) {
      throw new Error(
        'Excel workbook archive does not reconcile.'
      );
    }

    if (
      !names.has('[content_types].xml') ||
      !names.has('xl/workbook.xml') ||
      worksheetCount === 0
    ) {
      throw new Error(
        'The uploaded file is not a valid Excel workbook.'
      );
    }

    return {
      entries: entryCount,
      worksheets: worksheetCount,
      compressedBytes: buffer.length,
      expandedBytes,
    };

  } finally {
    zip.close();
  }
}