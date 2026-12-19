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
import { encodeAacPart, type PlannedPart } from "../lib/aacEncode";
import { IndexedPartWriter, PARTS_CHUNK_BYTES } from "../lib/partStore";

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
 * Parts are streamed straight into IndexedDB in 4 MB chunks (see partStore),
 * so the main thread never holds a part-sized buffer. OPFS was used before,
 * but WebKit did not release OPFS disk space after the session wipe, so parts
 * are kept in IndexedDB like the main media player's files.
 */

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
  | { type: "phase"; phase: string }
  | {
      type: "done";
      duration: number;
      size: number;
      heapUsed?: number;
      heapLimit?: number;
    }
  | { type: "error"; stage: "setup" | "encode"; message: string };

/**
 * `performance.memory` is non-standard. Some WebKit/Chromium builds expose it
 * (iOS Safari currently does not), in which case the part log shows the heap.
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
  let stage: "setup" | "encode" = "setup";
  const writer = new IndexedPartWriter(
    request.sessionId,
    request.jobId,
    request.partIndex,
  );

  try {
    if (
      typeof AudioEncoder === "undefined" ||
      typeof AudioDecoder === "undefined"
    ) {
      throw new Error("WebCodecs audio codecs are unavailable in workers");
    }
    if (typeof indexedDB === "undefined") {
      throw new Error("IndexedDB is unavailable in workers");
    }

    const target = new StreamTarget(
      new WritableStream<StreamTargetChunk>({
        write: (chunk) =>
          writer.write(chunk.position, chunk.data as Uint8Array),
        abort: () => writer.abort(),
      }),
      { chunked: true, chunkSize: PARTS_CHUNK_BYTES },
    );

    // Reuse the parsed input across parts of the same job so the multi-hour
    // file's sample tables are allocated once per run, not once per part.
    const cached = Boolean(
      cachedInput &&
        cachedInput.jobId === request.jobId &&
        cachedInput.videoCodec === request.videoCodec,
    );
    post({
      type: "phase",
      phase: cached ? "using cached input index" : "opening input index",
    });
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
      onPhase: (phase) => post({ type: "phase", phase }),
    });

    // output.finalize() already closed the stream target; finish() flushes the
    // tail chunks to IndexedDB, closes the database handle and reports size.
    post({ type: "phase", phase: "flushing stored chunks" });
    const size = await writer.finish();
    post({ type: "phase", phase: "all chunks stored" });
    if (request.finalPart) releaseCachedInput();
    post({
      type: "done",
      duration: result.duration,
      size,
      ...heapSnapshot(),
    });
  } catch (error) {
    // Drop the cached input on any failure: the next run reopens it fresh
    // instead of continuing with possibly bad decoder state. Remove any
    // chunks this part already committed so no partial part is left behind.
    releaseCachedInput();
    await writer.abort();
    post({ type: "error", stage, message: errorText(error) });
  }
}

scope.onmessage = (event) => {
  const message = event.data;
  if (!message || message.type !== "start") return;
  void run(message);
};
