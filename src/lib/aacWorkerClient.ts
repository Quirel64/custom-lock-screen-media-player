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

interface ActivePart {
  onProgress: (fraction: number) => void;
  resolve: (value: { duration: number; size: number }) => void;
  reject: (error: AacWorkerError) => void;
  sawProgress: boolean;
}

/**
 * One long-lived inline worker handles every AAC part for the page session.
 * Creating and terminating a worker per part made memory ratchet up on iOS
 * across parts and runs (terminated worker heaps and native state were not
 * returned), so the worker is kept alive and its heap is recycled by the GC.
 * Only a broken worker (error event) is discarded and recreated on demand.
 */
let sharedWorker: Worker | null = null;
let activePart: ActivePart | null = null;

const stageFor = (part: ActivePart | null): WorkerFailureStage =>
  part?.sawProgress ? "encode" : "setup";

function discardWorker(stage: WorkerFailureStage, message: string): void {
  const worker = sharedWorker;
  sharedWorker = null;
  if (worker) {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  }
  const part = activePart;
  activePart = null;
  part?.reject(new AacWorkerError(stage, message));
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
  activePart = null;
  if (message.type === "done") {
    part.resolve({ duration: message.duration, size: message.size });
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
 * Encode one AAC part in the shared inline worker. The worker stays alive
 * after the part is committed (only its per-job Input is released on the last
 * part), so subsequent parts and runs reuse the same worker and its heap.
 */
export function encodeAacPartInWorker(
  request: AacWorkerPartRequest,
  onProgress: (fraction: number) => void,
): Promise<{ duration: number; size: number }> {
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
