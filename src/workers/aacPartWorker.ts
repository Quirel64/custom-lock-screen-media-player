import {
  ALL_FORMATS,
  BlobSource,
  Input,
  StreamTarget,
  type InputAudioTrack,
  type InputVideoTrack,
  type StreamTargetChunk,
  type VideoCodec,
} from "mediabunny";
import {
  encodeAacPart,
  partFileName,
  type PlannedPart,
} from "../lib/aacEncode";

/**
 * All AAC parts of one run are encoded by one dedicated worker. It is created
 * lazily on the first part and reused for the remaining parts of that run, then
 * terminated by the page when the queue drains. Creating a worker per part
 * re-parsed the multi-hour input for every part, and keeping one worker for the
 * whole page session carried a run's retained heap into the next run, which
 * made the second long run crash earlier on iOS. One worker per run keeps the
 * index cache without inheriting memory across runs.
 *
 * The worker also remembers the opened Input (the parsed sample tables of a
 * multi-hour file are tens of MB) across the parts of the same job, so the
 * whole-file index is built once per run instead of once per part. It is
 * released after the last part or after any failure.
 *
 * The worker also owns the OPFS file through createSyncAccessHandle(), so the
 * main thread never holds a writable stream or part-sized buffer.
 */

const PARTS_ROOT = "audio-adjuster-parts";
// 4 MB chunks: memory stays bounded to a few chunks while OPFS is not hit with
// tiny writes (the same chunk size the main-thread StreamTarget used).
const WRITE_CHUNK_SIZE = 4 * 1024 * 1024;

export interface AacPartWorkerRequest {
  type: "start";
  file: File;
  jobId: string;
  sessionId: string;
  part: PlannedPart;
  partIndex: number;
  extension: string;
  totalDuration: number;
  gain: number;
  channels: number;
  sampleRate: number;
  sourceChannels: number;
  sourceRate: number;
  bitrate: number;
  videoCodec: VideoCodec | null;
  decoderConfig: VideoDecoderConfig | null;
  rotation: 0 | 90 | 180 | 270;
  /** True for the last part of a job: release the cached Input afterwards. */
  finalPart: boolean;
}

export type AacPartWorkerResponse =
  | { type: "progress"; fraction: number }
  | {
      type: "done";
      duration: number;
      size: number;
      heapUsed?: number;
      heapLimit?: number;
    }
  | { type: "error"; stage: "setup" | "encode"; message: string };

/**
 * `performance.memory` is non-standard but WebKit exposes it on iOS, which is
 * the only way to see how much JS heap the encoder worker is holding.
 */
function heapSnapshot(): { heapUsed?: number; heapLimit?: number } {
  const memory = (
    performance as unknown as {
      memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
    }
  ).memory;
  if (!memory) return {};
  return {
    heapUsed: memory.usedJSHeapSize,
    heapLimit: memory.jsHeapSizeLimit,
  };
}

/** OPFS sync access handles are not in the bundled DOM typings yet. */
interface SyncAccessHandle {
  write(buffer: BufferSource, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

interface SyncCapableFileHandle extends FileSystemFileHandle {
  createSyncAccessHandle?: () => Promise<SyncAccessHandle>;
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<AacPartWorkerRequest>) => void) | null;
  postMessage: (message: AacPartWorkerResponse) => void;
}

const scope = self as unknown as WorkerScope;

const post = (message: AacPartWorkerResponse) => scope.postMessage(message);

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

interface CachedInput {
  jobId: string;
  videoCodec: VideoCodec | null;
  input: Input;
  audioTrack: InputAudioTrack;
  videoTrack: InputVideoTrack | null;
}

let cachedInput: CachedInput | null = null;

function releaseCachedInput(): void {
  const current = cachedInput;
  cachedInput = null;
  if (!current) return;
  try {
    current.input.dispose();
  } catch {
    /* already disposed */
  }
}

async function openCachedInput(
  request: AacPartWorkerRequest,
): Promise<CachedInput> {
  if (
    cachedInput &&
    cachedInput.jobId === request.jobId &&
    cachedInput.videoCodec === request.videoCodec
  ) {
    return cachedInput;
  }
  releaseCachedInput();
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(request.file),
  });
  try {
    if (!(await input.canRead())) throw new Error("unsupported container");
    const audioTrack = await input.getPrimaryAudioTrack();
    if (!audioTrack) throw new Error("no audio track");
    const videoTrack = request.videoCodec
      ? await input.getPrimaryVideoTrack()
      : null;
    if (request.videoCodec && !videoTrack) {
      throw new Error("video track is missing from the worker's input");
    }
    const opened: CachedInput = {
      jobId: request.jobId,
      videoCodec: request.videoCodec,
      input,
      audioTrack,
      videoTrack,
    };
    cachedInput = opened;
    return opened;
  } catch (error) {
    try {
      input.dispose();
    } catch {
      /* already disposed */
    }
    throw error;
  }
}

async function run(request: AacPartWorkerRequest): Promise<void> {
  const fileName = partFileName({
    index: request.partIndex,
    extension: request.extension,
  });
  let stage: "setup" | "encode" = "setup";
  let dir: FileSystemDirectoryHandle | null = null;
  let access: SyncAccessHandle | null = null;
  let maxSize = 0;

  const closeAccess = () => {
    const handle = access;
    access = null;
    if (handle) {
      try {
        handle.truncate(maxSize);
        handle.flush();
      } finally {
        handle.close();
      }
    }
  };

  try {
    if (
      typeof AudioEncoder === "undefined" ||
      typeof AudioDecoder === "undefined"
    ) {
      throw new Error("WebCodecs audio codecs are unavailable in workers");
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== "function"
    ) {
      throw new Error("OPFS is unavailable in workers");
    }
    const root = await navigator.storage.getDirectory();
    const parts = await root.getDirectoryHandle(PARTS_ROOT, { create: true });
    const session = await parts.getDirectoryHandle(request.sessionId, {
      create: true,
    });
    dir = await session.getDirectoryHandle(request.jobId, { create: true });
    const fileHandle = (await dir.getFileHandle(fileName, {
      create: true,
    })) as SyncCapableFileHandle;
    if (typeof fileHandle.createSyncAccessHandle !== "function") {
      throw new Error("OPFS sync access handles are unavailable");
    }
    access = await fileHandle.createSyncAccessHandle();

    const target = new StreamTarget(
      new WritableStream<StreamTargetChunk>({
        write: (chunk) => {
          const handle = access;
          if (!handle) throw new Error("OPFS part writer is already closed");
          const data = chunk.data as BufferSource;
          const written = handle.write(data, { at: chunk.position });
          if (written !== chunk.data.byteLength) {
            throw new Error("short write to the device file");
          }
          maxSize = Math.max(maxSize, chunk.position + chunk.data.byteLength);
        },
        close: () => {
          closeAccess();
        },
        abort: () => {
          const handle = access;
          access = null;
          try {
            handle?.close();
          } catch {
            /* stream already failed */
          }
        },
      }),
      { chunked: true, chunkSize: WRITE_CHUNK_SIZE },
    );

    // Reuse the parsed input across parts of the same job so the multi-hour
    // file's sample tables are allocated once per run, not once per part.
    const opened = await openCachedInput(request);

    stage = "encode";
    let lastProgressAt = 0;
    const result = await encodeAacPart({
      audioTrack: opened.audioTrack,
      videoTrack: opened.videoTrack,
      videoCodec: request.videoCodec,
      decoderConfig: request.decoderConfig,
      rotation: request.rotation,
      part: request.part,
      totalDuration: request.totalDuration,
      gain: request.gain,
      channels: request.channels,
      sampleRate: request.sampleRate,
      sourceChannels: request.sourceChannels,
      sourceRate: request.sourceRate,
      bitrate: request.bitrate,
      target,
      onProgress: (fraction) => {
        const now = Date.now();
        if (fraction >= 1 || now - lastProgressAt >= 150) {
          lastProgressAt = now;
          post({ type: "progress", fraction });
        }
      },
    });

    // output.finalize() closes the stream target, whose close() commits the
    // sync handle. Only an unexpected broken stream leaves it open here.
    closeAccess();
    if (request.finalPart) releaseCachedInput();
    post({
      type: "done",
      duration: result.duration,
      size: maxSize,
      ...heapSnapshot(),
    });
  } catch (error) {
    // Drop the cached input on any failure: the next job/run reopens it fresh
    // instead of continuing with possibly bad decoder state.
    releaseCachedInput();
    try {
      closeAccess();
    } catch {
      /* handle may already be closed */
    }
    if (dir) {
      try {
        await dir.removeEntry(fileName);
      } catch {
        /* no partial file left, or it cannot be removed */
      }
    }
    post({ type: "error", stage, message: errorText(error) });
  }
}

scope.onmessage = (event) => {
  const message = event.data;
  if (!message || message.type !== "start") return;
  void run(message);
};
