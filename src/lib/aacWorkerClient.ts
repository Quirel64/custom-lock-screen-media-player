import AacPartWorker from "../workers/aacPartWorker?worker&inline";
import type {
  AacPartWorkerRequest,
  AacPartWorkerResponse,
} from "../workers/aacPartWorker";

export type WorkerFailureStage = "setup" | "encode";

export class AacWorkerError extends Error {
  readonly stage: WorkerFailureStage;

  constructor(stage: WorkerFailureStage, message: string) {
    super(message);
    this.name = "AacWorkerError";
    this.stage = stage;
  }
}

export type AacWorkerPartRequest = Omit<AacPartWorkerRequest, "type">;

export interface AacWorkerPartResult {
  duration: number;
  size: number;
  /** Worker-side JS heap after the part, when the browser reports it. */
  heapUsed?: number;
  heapLimit?: number;
}

interface ActivePart {
  onProgress: (fraction: number) => void;
  onPhase?: (phase: string) => void;
  resolve: (value: AacWorkerPartResult) => void;
  reject: (error: AacWorkerError) => void;
  sawProgress: boolean;
}

/**
 * One inline worker handles every part of one job.
 *
 * Creating and terminating a worker per part made memory ratchet up on iOS
 * across parts (each worker re-parsed the multi-hour input and its terminated
 * heap was never returned), while keeping one worker for the whole page
 * session kept a run's heap alive into the next run and made the second long
 * run crash even earlier. The worker is therefore created lazily per job and
 * reused across the parts of that job, then terminated when the job finishes
 * (`releaseAacWorker`). That keeps the job's input index cached but gives the
 * next job (including a second file in the same queue) a fresh worker heap.
 *
 * Only a broken worker (error event) is discarded and recreated on demand.
 */
let sharedWorker: Worker | null = null;
let activePart: ActivePart | null = null;

const stageFor = (part: ActivePart | null): WorkerFailureStage =>
  part?.sawProgress ? "encode" : "setup";

function discardWorker(stage: WorkerFailureStage, message: string): void {
  releaseAacWorker();
  const part = activePart;
  activePart = null;
  part?.reject(new AacWorkerError(stage, message));
}

/**
 * Terminate the shared worker and drop its heap. Called when a run finishes so
 * the next run starts from a clean worker process instead of inheriting the
 * previous run's retained demuxer index, muxer metadata and codec state.
 */
export function releaseAacWorker(): boolean {
  const worker = sharedWorker;
  sharedWorker = null;
  if (!worker) return false;
  worker.onmessage = null;
  worker.onerror = null;
  worker.onmessageerror = null;
  worker.terminate();
  return true;
}

function handleWorkerMessage(event: MessageEvent<AacPartWorkerResponse>) {
  const message = event.data;
  const part = activePart;
  if (!part || !message || typeof message !== "object") return;
  if (message.type === "progress") {
    part.sawProgress = true;
    part.onProgress(message.fraction);
    return;
  }
  if (message.type === "phase") {
    // Phase lines also arrive during setup (input index opening), so they must
    // not mark the part as encoding — a setup failure still falls back to the
    // in-page encoder.
    part.onPhase?.(message.phase);
    return;
  }
  activePart = null;
  if (message.type === "done") {
    part.resolve({
      duration: message.duration,
      size: message.size,
      heapUsed: message.heapUsed,
      heapLimit: message.heapLimit,
    });
  } else if (message.type === "error") {
    part.reject(new AacWorkerError(message.stage, message.message));
  }
}

function ensureWorker(): Worker {
  if (sharedWorker) return sharedWorker;
  const worker = new AacPartWorker();
  worker.onmessage = handleWorkerMessage;
  worker.onerror = (event) => {
    event.preventDefault();
    discardWorker(
      stageFor(activePart),
      event.message || "the background encoder failed to load",
    );
  };
  worker.onmessageerror = () => {
    discardWorker(stageFor(activePart), "worker message was not delivered");
  };
  sharedWorker = worker;
  return worker;
}

/**
 * Encode one AAC part in the shared inline worker. The worker is reused across
 * the parts of a job (its parsed Input is cached until the last part), and is
 * terminated when the job finishes, so a later job starts with a clean heap.
 */
export function encodeAacPartInWorker(
  request: AacWorkerPartRequest,
  onProgress: (fraction: number) => void,
  onPhase?: (phase: string) => void,
): Promise<AacWorkerPartResult> {
  if (activePart) {
    return Promise.reject(
      new AacWorkerError("setup", "an AAC part is already being encoded"),
    );
  }
  let worker: Worker;
  try {
    worker = ensureWorker();
  } catch (error) {
    return Promise.reject(
      new AacWorkerError("setup", `worker could not start: ${String(error)}`),
    );
  }

  return new Promise((resolve, reject) => {
    activePart = {
      onProgress,
      onPhase,
      resolve,
      reject,
      sawProgress: false,
    };
    try {
      worker.postMessage({
        type: "start",
        ...request,
      } satisfies AacPartWorkerRequest);
    } catch (error) {
      activePart = null;
      reject(
        new AacWorkerError(
          "setup",
          `worker could not receive the file: ${String(error)}`,
        ),
      );
    }
  });
}
