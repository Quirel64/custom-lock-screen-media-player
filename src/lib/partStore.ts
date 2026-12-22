/**
 * Device-storage store for finished export parts, shared by the page and the
 * AAC worker.
 *
 * Parts used to be written to OPFS (createSyncAccessHandle in the worker). On
 * iPhone, OPFS files written by this tool were never returned to Safari's
 * "Documents & Data" even after the session wipe removed them — WebKit's OPFS
 * deletion did not release the disk space until the whole browser was
 * reinstalled. IndexedDB (which the main media player already uses for its
 * file blobs) does release its space when the database is deleted, so parts
 * are streamed there instead in bounded chunks.
 *
 * Each part is stored as ordered 4 MB chunks (Blobs) under the array key
 * [sessionId, jobId, partIndex, chunkIndex]. Storing ArrayBuffer records was
 * tried as a workaround for iOS memory growth, but it put half a gigabyte of
 * binary data inside the IndexedDB SQLite database (where it stayed charged
 * to Safari's storage process while a part was read back or written) and made
 * read-back load every chunk into JS memory. Blob values are kept as files on
 * disk by WebKit, and a part read back is just a composite Blob of those
 * chunk Blobs with no byte copies.
 *
 * The active session id is shared through localStorage (falling back to
 * sessionStorage). A page reload — including iOS Safari's automatic reload
 * after a crash — and a new tab both reopen the same session, so stored parts
 * and the queue survive without one tab wiping another tab's saved export.
 * Older sessions left behind by previous installs are pruned when the database
 * opens; explicit Remove / Clear finished delete a job's chunks.
 */

export const PARTS_DB_NAME = "audio-adjuster-parts";

/** Chunk size for StreamTarget, so a part is never held whole in memory. */
export const PARTS_CHUNK_BYTES = 4 * 1024 * 1024;

const CHUNKS_STORE = "chunks";
const META_STORE = "meta";
const DB_VERSION = 2;

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export function openPartsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable"));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(PARTS_DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
        db.createObjectStore(CHUNKS_STORE);
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("could not open part storage"));
    request.onblocked = () => reject(new Error("part storage is blocked"));
  });
}

/**
 * Delete the entire parts database (all sessions), then recreate an empty one
 * with the schema. Returns false when IndexedDB is unavailable.
 */
export async function wipePartsDb(): Promise<boolean> {
  if (typeof indexedDB === "undefined") return false;
  await new Promise<void>((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(PARTS_DB_NAME);
      const done = () => resolve();
      request.onsuccess = done;
      request.onerror = done;
      request.onblocked = done;
    } catch {
      resolve();
    }
  });
  try {
    const db = await openPartsDb();
    db.close();
    return true;
  } catch {
    return false;
  }
}

function partRange(
  sessionId: string,
  jobId: string,
  partIndex: number,
): IDBKeyRange {
  return IDBKeyRange.bound(
    [sessionId, jobId, partIndex],
    [sessionId, jobId, partIndex, []],
  );
}

function jobRange(sessionId: string, jobId: string): IDBKeyRange {
  return IDBKeyRange.bound([sessionId, jobId], [sessionId, jobId, []]);
}

interface PendingChunk {
  buffer: Uint8Array;
  /** Merged, sorted byte ranges written so far (relative to chunk start). */
  ranges: { start: number; end: number }[];
}

/**
 * Streams one part into IndexedDB as fixed 4 MB chunks. Writes may arrive at
 * any byte position and out of order (the MP4 muxer backfills boxes and
 * interleaves tracks), so bytes are placed on a 4 MB grid and a grid chunk is
 * committed only once it is completely filled (or at finish for the tail).
 * At most a few grid chunks are buffered in RAM at a time; each committed
 * chunk is put into IndexedDB as a Blob so WebKit writes it to a file and only
 * the small reference stays in the database. ArrayBuffer records were tried
 * first and made the second run crash just as reliably, while also forcing
 * read-back to load whole parts into JS memory (which crashed downloads and
 * previews after a few taps).
 */
export class IndexedPartWriter {
  private db: IDBDatabase | null = null;
  private pending = new Map<number, PendingChunk>();
  private stored = new Set<number>();
  private totalSize = 0;
  private aborted = false;
  private cleared = false;

  /**
   * Delete chunks an earlier, interrupted attempt left for this part. A crash
   * or reload mid-part never reaches abort(), so without this a retry could
   * append its chunks to the dead attempt's leftovers and read-back would hand
   * out a corrupt part.
   */
  private async ensureCleared(): Promise<void> {
    if (this.cleared) return;
    this.cleared = true;
    try {
      const db = await openPartsDb();
      try {
        await deleteChunks(
          db,
          partRange(this.sessionId, this.jobId, this.partIndex),
        );
      } finally {
        db.close();
      }
    } catch {
      /* nothing stored yet or storage is gone */
    }
  }

  constructor(
    private readonly sessionId: string,
    private readonly jobId: string,
    private readonly partIndex: number,
  ) {}

  get size(): number {
    return this.totalSize;
  }

  async write(position: number, data: Uint8Array): Promise<void> {
    if (this.aborted) throw new Error("part writer was aborted");
    if (data.byteLength === 0) return;
    if (!Number.isFinite(position) || position < 0) {
      throw new Error("invalid write position");
    }
    await this.ensureCleared();
    this.totalSize = Math.max(this.totalSize, position + data.byteLength);

    let offset = 0;
    while (offset < data.byteLength) {
      const absolute = position + offset;
      const chunkIndex = Math.floor(absolute / PARTS_CHUNK_BYTES);
      const within = absolute - chunkIndex * PARTS_CHUNK_BYTES;
      const take = Math.min(
        PARTS_CHUNK_BYTES - within,
        data.byteLength - offset,
      );
      let chunk = this.pending.get(chunkIndex);
      if (!chunk) {
        chunk = await this.loadOrCreateChunk(chunkIndex);
        this.pending.set(chunkIndex, chunk);
      }
      chunk.buffer.set(data.subarray(offset, offset + take), within);
      addRange(chunk.ranges, within, within + take);
      offset += take;
    }

    // Commit any grid chunk that is now completely filled, except chunk 0:
    // the MP4 muxer rewrites the box header at the start of the file during
    // finalize, so keeping the first 4 MB in RAM until finish() avoids reading
    // a committed Blob back from IndexedDB. On iOS that read-back can fail
    // with "The I/O read operation failed." under memory pressure.
    for (const [chunkIndex, chunk] of [...this.pending]) {
      if (chunkIndex === 0) continue;
      if (
        chunk.ranges.length === 1 &&
        chunk.ranges[0].start === 0 &&
        chunk.ranges[0].end === PARTS_CHUNK_BYTES
      ) {
        this.pending.delete(chunkIndex);
        await this.storeChunk(chunkIndex, chunk.buffer);
      }
    }
  }

  /** Flush the remaining (partial) chunks, close the database, return size. */
  async finish(): Promise<number> {
    if (this.aborted) throw new Error("part writer was aborted");
    // Even an empty part must clear leftovers from a dead attempt.
    await this.ensureCleared();
    if (this.totalSize > 0) {
      const lastChunk = Math.floor((this.totalSize - 1) / PARTS_CHUNK_BYTES);
      for (let chunkIndex = 0; chunkIndex <= lastChunk; chunkIndex += 1) {
        const length = Math.min(
          PARTS_CHUNK_BYTES,
          this.totalSize - chunkIndex * PARTS_CHUNK_BYTES,
        );
        const chunk = this.pending.get(chunkIndex);
        if (chunk) {
          this.pending.delete(chunkIndex);
          await this.storeChunk(chunkIndex, chunk.buffer.subarray(0, length));
        } else if (!this.stored.has(chunkIndex)) {
          // A grid chunk that was never written is a zero-filled hole.
          await this.storeChunk(chunkIndex, new Uint8Array(length));
        }
      }
    }
    this.pending.clear();
    this.closeDb();
    return this.totalSize;
  }

  /** Remove every chunk of this part (failure or cancellation). */
  async abort(): Promise<void> {
    this.aborted = true;
    this.pending.clear();
    this.stored.clear();
    this.closeDb();
    try {
      const db = await openPartsDb();
      try {
        await deleteChunks(
          db,
          partRange(this.sessionId, this.jobId, this.partIndex),
        );
      } finally {
        db.close();
      }
    } catch {
      /* nothing was stored or storage is gone */
    }
  }

  /**
   * A chunk that was already committed can still receive later writes: the MP4
   * muxer writes the media data sequentially and backfills box headers at their
   * earlier positions at the end. Reload the committed bytes so an overwrite
   * merges with them instead of replacing the chunk with an almost-empty buffer.
   */
  private async loadOrCreateChunk(chunkIndex: number): Promise<PendingChunk> {
    const buffer = new Uint8Array(PARTS_CHUNK_BYTES);
    if (!this.stored.has(chunkIndex)) return { buffer, ranges: [] };
    if (!this.db) this.db = await openPartsDb();
    if (this.aborted) throw new Error("part writer was aborted");
    const tx = this.db.transaction(CHUNKS_STORE, "readonly");
    const existing = await requestResult<ArrayBuffer | Blob | undefined>(
      tx.objectStore(CHUNKS_STORE).get([
        this.sessionId,
        this.jobId,
        this.partIndex,
        chunkIndex,
      ]),
    );
    if (!existing) {
      this.stored.delete(chunkIndex);
      return { buffer, ranges: [] };
    }
    const bytes =
      existing instanceof Blob
        ? new Uint8Array(await existing.arrayBuffer())
        : new Uint8Array(existing);
    const length = Math.min(bytes.byteLength, PARTS_CHUNK_BYTES);
    buffer.set(bytes.subarray(0, length));
    return { buffer, ranges: [{ start: 0, end: length }] };
  }

  private async storeChunk(
    chunkIndex: number,
    bytes: Uint8Array,
  ): Promise<void> {
    // A Blob is written to a file by WebKit's blob store and only the tiny
    // reference is indexed. Partial tail chunks are views into a full 4 MB
    // grid buffer; the Blob constructor copies exactly the view.
    const blob = new Blob([bytes as unknown as BlobPart], {
      type: "application/octet-stream",
    });
    if (!this.db) this.db = await openPartsDb();
    if (this.aborted) throw new Error("part writer was aborted");
    const tx = this.db.transaction(CHUNKS_STORE, "readwrite");
    tx.objectStore(CHUNKS_STORE).put(blob, [
      this.sessionId,
      this.jobId,
      this.partIndex,
      chunkIndex,
    ]);
    await transactionDone(tx);
    this.stored.add(chunkIndex);
  }

  private closeDb(): void {
    try {
      this.db?.close();
    } catch {
      /* already closed */
    }
    this.db = null;
  }
}

function addRange(
  ranges: { start: number; end: number }[],
  start: number,
  end: number,
): void {
  // Merge the new range into the sorted, non-overlapping range list, absorbing
  // any ranges it overlaps or touches (including ones that contain it).
  const merged: { start: number; end: number }[] = [];
  let nextStart = start;
  let nextEnd = end;
  let inserted = false;
  for (const range of ranges) {
    if (range.end < nextStart) {
      merged.push(range);
    } else if (range.start > nextEnd) {
      if (!inserted) {
        merged.push({ start: nextStart, end: nextEnd });
        inserted = true;
      }
      merged.push(range);
    } else {
      nextStart = Math.min(nextStart, range.start);
      nextEnd = Math.max(nextEnd, range.end);
    }
  }
  if (!inserted) merged.push({ start: nextStart, end: nextEnd });
  ranges.length = 0;
  ranges.push(...merged);
}

async function deleteChunks(db: IDBDatabase, range: IDBKeyRange): Promise<void> {
  const readTx = db.transaction(CHUNKS_STORE, "readonly");
  const keys = await requestResult(readTx.objectStore(CHUNKS_STORE).getAllKeys(range));
  if (keys.length === 0) return;
  const writeTx = db.transaction(CHUNKS_STORE, "readwrite");
  const store = writeTx.objectStore(CHUNKS_STORE);
  for (const key of keys) store.delete(key);
  await transactionDone(writeTx);
}

/**
 * Read every chunk of a part, in order, as one Blob. Chunk values are Blobs
 * on disk, so this hands back a composite Blob and never pulls the part into
 * JS memory. ArrayBuffer chunks from older records are converted one at a time
 * so no single chunk exceeds 4 MB of extra memory.
 */
export async function readPartBlob(
  sessionId: string,
  jobId: string,
  partIndex: number,
  type = "application/octet-stream",
  expectedBytes?: number,
): Promise<Blob | null> {
  const db = await openPartsDb();
  try {
    const tx = db.transaction(CHUNKS_STORE, "readonly");
    const chunks = (await requestResult(
      tx.objectStore(CHUNKS_STORE).getAll(partRange(sessionId, jobId, partIndex)),
    )) as (ArrayBuffer | Blob | Uint8Array)[];
    if (chunks.length === 0) return null;
    const parts: Blob[] = [];
    for (const chunk of chunks) {
      if (chunk instanceof Blob) {
        parts.push(chunk);
      } else if (chunk instanceof ArrayBuffer) {
        parts.push(
          new Blob([chunk], { type: "application/octet-stream" }),
        );
      } else {
        const copy = chunk.buffer.slice(
          chunk.byteOffset,
          chunk.byteOffset + chunk.byteLength,
        ) as ArrayBuffer;
        parts.push(new Blob([copy], { type: "application/octet-stream" }));
      }
    }
    const blob = new Blob(parts, { type });
    if (expectedBytes !== undefined && expectedBytes >= 0) {
      // Guard against leftover chunks from an interrupted attempt making the
      // part longer than its recorded size (Safari rejects such a file with
      // WebKitBlobResource errors); a missing chunk means it is unreadable.
      if (blob.size < expectedBytes) return null;
      if (blob.size > expectedBytes) {
        return blob.slice(0, expectedBytes, type);
      }
    }
    return blob;
  } finally {
    db.close();
  }
}

export async function hasPartChunks(
  sessionId: string,
  jobId: string,
  partIndex: number,
): Promise<boolean> {
  const db = await openPartsDb();
  try {
    const tx = db.transaction(CHUNKS_STORE, "readonly");
    const count = await requestResult(
      tx.objectStore(CHUNKS_STORE).count(partRange(sessionId, jobId, partIndex)),
    );
    return count > 0;
  } finally {
    db.close();
  }
}

export async function deleteJobChunks(
  sessionId: string,
  jobId: string,
): Promise<void> {
  const db = await openPartsDb();
  try {
    await deleteChunks(db, jobRange(sessionId, jobId));
  } finally {
    db.close();
  }
}

/**
 * Save the small JSON metadata snapshot for a session (job ids, filenames and
 * which parts are complete). It lives in the same database as the chunks, so
 * wiping the database also removes it.
 */
export async function saveSessionState(
  sessionId: string,
  state: unknown,
): Promise<void> {
  const db = await openPartsDb();
  try {
    const tx = db.transaction(META_STORE, "readwrite");
    tx.objectStore(META_STORE).put(state, sessionId);
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

export async function loadSessionState(
  sessionId: string,
): Promise<unknown | null> {
  const db = await openPartsDb();
  try {
    const tx = db.transaction(META_STORE, "readonly");
    const value = await requestResult<unknown>(
      tx.objectStore(META_STORE).get(sessionId),
    );
    return value ?? null;
  } finally {
    db.close();
  }
}

/**
 * Delete metadata and chunks belonging to any session other than the active
 * one. The database may contain old session ids from earlier versions or from
 * a previous browser profile state; those are no longer reachable and would
 * otherwise keep occupying device storage forever.
 */
export async function pruneOtherSessions(
  activeSessionId: string,
): Promise<void> {
  const db = await openPartsDb();
  try {
    const tx = db.transaction([CHUNKS_STORE, META_STORE], "readwrite");
    const done = transactionDone(tx);
    const meta = tx.objectStore(META_STORE);
    const chunks = tx.objectStore(CHUNKS_STORE);
    const pruneMeta = new Promise<void>((resolve, reject) => {
      const request = meta.openCursor();
      request.onerror = () =>
        reject(request.error ?? new Error("metadata prune failed"));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        if (cursor.key !== activeSessionId) cursor.delete();
        cursor.continue();
      };
    });
    const pruneChunks = new Promise<void>((resolve, reject) => {
      const request = chunks.openCursor();
      request.onerror = () =>
        reject(request.error ?? new Error("chunk prune failed"));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        const key = cursor.key;
        const sessionId = Array.isArray(key) ? key[0] : key;
        if (sessionId !== activeSessionId) cursor.delete();
        cursor.continue();
      };
    });
    await Promise.all([pruneMeta, pruneChunks]);
    await done;
  } finally {
    db.close();
  }
}

/**
 * Delete chunks that are not referenced by the restored metadata: a part that
 * was still being written when the page crashed, or chunks from a job whose
 * metadata was never recorded. Completed parts listed in `keep` survive.
 */
export async function pruneSessionChunks(
  sessionId: string,
  keep: Record<string, number[]>,
): Promise<void> {
  const db = await openPartsDb();
  try {
    const readTx = db.transaction(CHUNKS_STORE, "readonly");
    const keys = await requestResult(
      readTx
        .objectStore(CHUNKS_STORE)
        .getAllKeys(IDBKeyRange.bound([sessionId], [sessionId, []])),
    );
    if (keys.length === 0) return;
    const allowed = new Map<string, Set<number>>();
    for (const [jobId, indices] of Object.entries(keep)) {
      allowed.set(jobId, new Set(indices));
    }
    const remove = keys.filter((key) => {
      const [sid, jobId, partIndex] = key as [
        string,
        string,
        number,
        ...unknown[],
      ];
      if (sid !== sessionId) return false;
      const jobParts = allowed.get(jobId);
      return !jobParts || !jobParts.has(partIndex);
    });
    if (remove.length === 0) return;
    const writeTx = db.transaction(CHUNKS_STORE, "readwrite");
    const store = writeTx.objectStore(CHUNKS_STORE);
    for (const key of remove) store.delete(key);
    await transactionDone(writeTx);
  } finally {
    db.close();
  }
}
