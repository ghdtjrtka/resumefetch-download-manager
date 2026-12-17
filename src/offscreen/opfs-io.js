/**
 * OPFS safe synchronous I/O wrapper (Phase 03).
 *
 * HARD CONSTRAINT: this module may ONLY be imported by the Dedicated Worker
 * (`dl-worker.js`) or modules imported by it. `createSyncAccessHandle()` is
 * only available inside a Worker context. NEVER use `createWritable()`.
 *
 * `offscreen.js` must only call `fileHandle.getFile()` after receiving
 * `WORKER_MSG.FILE_CLOSED`, which guarantees `flushAndClose()` completed.
 */

/**
 * Return the OPFS root directory handle.
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
async function getOpfsRoot() {
  const root = await navigator.storage.getDirectory();
  return root;
}

/**
 * Open a synchronous writer for `opfsFileName`.
 *
 * The returned object exposes:
 *   writeAt(offset, uint8Array)  - partial-write-safe random access write
 *   append(uint8Array)           - cursor-based sequential write
 *   getSize()                      - current file size in bytes
 *   truncate(size)               - resize the file
 *   flushAndClose()              - idempotent flush + close
 *
 * @param {string} opfsFileName
 * @returns {Promise<{
 *   writeAt: (offset: number, uint8Array: Uint8Array) => Promise<number>,
 *   append: (uint8Array: Uint8Array) => Promise<number>,
 *   getSize: () => number,
 *   truncate: (size: number) => Promise<void>,
 *   flushAndClose: () => Promise<void>
 * }>}
 */
export async function openOpfsSyncWriter(opfsFileName) {
  const root = await getOpfsRoot();
  const fileHandle = await root.getFileHandle(opfsFileName, { create: true });
  const accessHandle = await fileHandle.createSyncAccessHandle();

  let closed = false;
  let cursor = accessHandle.getSize();

  const assertOpen = () => {
    if (closed) {
      throw new Error('OPFS writer already closed');
    }
  };

  /**
   * Write `uint8Array` at `offset`, looping until 100% of the buffer is
   * written. Throws instead of spinning forever on a zero-length write.
   * @param {number} offset
   * @param {Uint8Array} uint8Array
   * @returns {Promise<number>} number of bytes written
   */
  const writeAt = async (offset, uint8Array) => {
    assertOpen();

    const view = uint8Array instanceof Uint8Array
      ? uint8Array
      : new Uint8Array(uint8Array.buffer, uint8Array.byteOffset, uint8Array.byteLength);

    const safeOffset = Math.max(0, Math.floor(offset));
    let written = 0;

    while (written < view.byteLength) {
      const n = accessHandle.write(view.subarray(written), { at: safeOffset + written });
      if (n <= 0) {
        throw new Error(
          `OPFS write stalled at offset ${safeOffset + written} after ${written}/${view.byteLength} bytes`,
        );
      }
      written += n;
    }

    return written;
  };

  /**
   * Sequential append using an internal cursor seeded from the current size.
   * @param {Uint8Array} uint8Array
   * @returns {Promise<number>} new cursor position
   */
  const append = async (uint8Array) => {
    assertOpen();

    const view = uint8Array instanceof Uint8Array
      ? uint8Array
      : new Uint8Array(uint8Array.buffer, uint8Array.byteOffset, uint8Array.byteLength);

    await writeAt(cursor, view);
    cursor += view.byteLength;
    return cursor;
  };

  /**
   * @returns {number}
   */
  const getSize = () => {
    assertOpen();
    return accessHandle.getSize();
  };

  /**
   * @param {number} size
   * @returns {Promise<void>}
   */
  const truncate = async (size) => {
    assertOpen();
    accessHandle.truncate(Math.max(0, Math.floor(size)));
    cursor = accessHandle.getSize();
  };

  /**
   * Idempotent flush + close. Safe to call from a `finally` block even if the
   * engine already closed the handle.
   * @returns {Promise<void>}
   */
  const flushAndClose = async () => {
    if (closed) {
      return;
    }
    closed = true;
    // `flush()` resolves only once every buffered byte is durable; awaiting
    // it is what makes the FILE_CLOSED -> getFile() handoff race-free.
    await accessHandle.flush();
    await accessHandle.close();
  };

  return { writeAt, append, getSize, truncate, flushAndClose };
}

/**
 * Delete an OPFS file. Returns `false` when the entry does not exist.
 * @param {string} opfsFileName
 * @returns {Promise<boolean>}
 */
export async function deleteOpfsFile(opfsFileName) {
  const root = await getOpfsRoot();
  try {
    await root.removeEntry(opfsFileName);
    return true;
  } catch (err) {
    if (err && err.name === 'NotFoundError') {
      return false;
    }
    throw err;
  }
}

/**
 * List every file name in the OPFS root.
 * @returns {Promise<string[]>}
 */
export async function listOpfsFiles() {
  const root = await getOpfsRoot();
  const names = [];

  for await (const [name, handle] of root.entries()) {
    if (handle && handle.kind === 'file') {
      names.push(name);
    }
  }

  return names;
}
