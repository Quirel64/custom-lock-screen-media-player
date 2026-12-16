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

/**
 * Encode one AAC part in a fresh inline worker and terminate it once the part
 * has been committed to OPFS. Termination is the memory fix: the worker's JS
 * heap (including the muxer's per-sample metadata) and its native WebCodecs
 * AudioDecoder/AudioEncoder are released together after every part.
 */
export function encodeAacPartInWorker(
  request: AacWorkerPartRequest,
  onProgress: (fraction: number) => void,
): Promise<{ duration: number; size: number }> {
  let worker: Worker;
  try {
    worker = new AacPartWorker();
  } catch (error) {
    return Promise.reject(
      new AacWorkerError("setup", `worker could not start: ${String(error)}`),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let sawProgress = false;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      complete();
    };

    worker.onmessage = (event: MessageEvent<AacPartWorkerResponse>) => {
      const message = event.data;
      if (!message || typeof message !== "object") return;
      if (message.type === "progress") {
        sawProgress = true;
        onProgress(message.fraction);
      } else if (message.type === "done") {
        finish(() =>
          resolve({ duration: message.duration, size: message.size }),
        );
      } else if (message.type === "error") {
        finish(() =>
          reject(new AacWorkerError(message.stage, message.message)),
        );
      }
    };
    worker.onerror = (event) => {
      event.preventDefault();
      const stage: WorkerFailureStage = sawProgress ? "encode" : "setup";
      finish(() =>
        reject(
          new AacWorkerError(
            stage,
            event.message || "the background encoder failed to load",
          ),
        ),
      );
    };
    worker.onmessageerror = () => {
      const stage: WorkerFailureStage = sawProgress ? "encode" : "setup";
      finish(() =>
        reject(new AacWorkerError(stage, "worker message was not delivered")),
      );
    };

    try {
      worker.postMessage({ type: "start", ...request } satisfies AacPartWorkerRequest);
    } catch (error) {
      finish(() =>
        reject(
          new AacWorkerError(
            "setup",
            `worker could not receive the file: ${String(error)}`,
          ),
        ),
      );
    }
  });
}
