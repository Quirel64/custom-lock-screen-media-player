import { useEffect, useRef, useState } from "react";
import { Mp3Encoder } from "@breezystack/lamejs";

/**
 * Audio adjuster tool: bakes a gain into a file entirely on-device.
 *
 * Path: File -> decodeAudioData (offline) -> scale samples -> MP3 -> download.
 * No MediaElementAudioSource, so it avoids the Safari 27 playback bug.
 *
 * Safety limits learned from device testing (2026-12-10):
 * - decodeAudioData holds the whole decoded PCM buffer in memory. The test
 *   iPhone silently truncated a 5.5 h file at ~500 MB decoded (~23 min), and a
 *   full attempt crashed the tab. We estimate decoded size from metadata and
 *   skip anything above MAX_DECODED_MB before touching the decoder.
 * - A truncation check compares the decoded duration against metadata; if it
 *   is short, the decode was interrupted (backgrounded / memory) and the job is
 *   reported as an error instead of exporting a silently shortened file.
 */

const MAX_DECODED_MB = 350;
const MP3_KBPS = 192;
const MAX_LOGS = 400;

const buttonClass =
  "rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs font-semibold text-white/80 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40";

type JobStatus =
  | "pending"
  | "decoding"
  | "encoding"
  | "done"
  | "error"
  | "skipped";

interface Job {
  id: string;
  file: File;
  metaDuration: number | null;
  estPcmMb: number | null;
  hasVideo: boolean;
  gain: number;
  status: JobStatus;
  message: string;
  progress: number;
  outUrl: string | null;
  outSize: number | null;
  outDuration: number | null;
  outGain: number | null;
}

interface Preview {
  url: string;
  name: string;
  gain: number;
}

function bytesToMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function secondsToClock(seconds: number): string {
  if (!Number.isFinite(seconds)) return "?";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const limitMinutes = Math.floor(
  (MAX_DECODED_MB * 1024 * 1024) / (44100 * 2 * 4 * 60),
);

function estimatePcmMb(durationSeconds: number): number {
  // Conservative: assume 44.1 kHz stereo Float32 regardless of actual counts.
  return (durationSeconds * 44100 * 2 * 4) / (1024 * 1024);
}

function stem(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

interface MediaInfo {
  duration: number;
  hasVideo: boolean;
}

function probeMedia(file: File): Promise<MediaInfo> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    // A <video> element still loads audio-only files; videoWidth > 0 tells us
    // whether encoding to MP3 would drop a real video track.
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.src = url;
    video.onloadedmetadata = () => {
      const duration = video.duration;
      const hasVideo = video.videoWidth > 0 || video.videoHeight > 0;
      URL.revokeObjectURL(url);
      if (Number.isFinite(duration) && duration > 0) {
        resolve({ duration, hasVideo });
      } else {
        reject(new Error("invalid duration"));
      }
    };
    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("metadata load failed"));
    };
  });
}

function scaleBlockToInt16(
  data: Float32Array,
  start: number,
  length: number,
  gain: number,
): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    let sample = data[start + i] * gain;
    if (sample > 1) sample = 1;
    else if (sample < -1) sample = -1;
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function encodeMp3(
  buffer: AudioBuffer,
  gain: number,
  onProgress: (fraction: number) => void,
): Promise<Blob> {
  const channels = Math.min(2, buffer.numberOfChannels);
  const leftData = buffer.getChannelData(0);
  const rightData = channels > 1 ? buffer.getChannelData(1) : null;
  const encoder = new Mp3Encoder(channels, buffer.sampleRate, MP3_KBPS);
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const blockFrames = 1152 * 20;
  const total = buffer.length;

  for (let start = 0; start < total; start += blockFrames) {
    const length = Math.min(total - start, blockFrames);
    const left = scaleBlockToInt16(leftData, start, length, gain);
    const right = rightData
      ? scaleBlockToInt16(rightData, start, length, gain)
      : undefined;
    const chunk = encoder.encodeBuffer(left, right);
    if (chunk.length) parts.push(Uint8Array.from(chunk));
    onProgress(Math.min(1, (start + length) / total));
    if (start % (blockFrames * 25) === 0) await yieldToUi();
  }

  const flush = encoder.flush();
  if (flush.length) parts.push(Uint8Array.from(flush));
  return new Blob(parts, { type: "audio/mpeg" });
}

type WakeLock = { release: () => Promise<void> };

export default function AudioAdjusterTool() {
  const jobsRef = useRef<Job[]>([]);
  const outputUrlsRef = useRef<Set<string>>(new Set());
  const decodeContextRef = useRef<OfflineAudioContext | null>(null);
  const wakeLockRef = useRef<WakeLock | null>(null);
  const gainRef = useRef(1);

  const [jobs, setJobsState] = useState<Job[]>([]);
  const [gain, setGain] = useState(1);
  const [running, setRunning] = useState(false);
  const [activeSeconds, setActiveSeconds] = useState(0);
  const [backgrounded, setBackgrounded] = useState(
    typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  const [preview, setPreview] = useState<Preview | null>(null);
  const [logs, setLogs] = useState<string[]>([]);

  const log = (message: string) => {
    const line = `[${new Date().toLocaleTimeString()}] ${message}`;
    setLogs((prev) => [...prev.slice(-(MAX_LOGS - 1)), line]);
  };

  const commit = (next: Job[]) => {
    jobsRef.current = next;
    setJobsState(next);
  };

  const patch = (id: string, change: Partial<Job>) => {
    commit(
      jobsRef.current.map((job) =>
        job.id === id ? { ...job, ...change } : job,
      ),
    );
  };

  const getDecodeContext = () => {
    if (!decodeContextRef.current) {
      decodeContextRef.current = new OfflineAudioContext(1, 1, 44100);
    }
    return decodeContextRef.current;
  };

  const acquireWakeLock = async () => {
    const wakeLock = (
      navigator as unknown as {
        wakeLock?: { request: (type: string) => Promise<WakeLock> };
      }
    ).wakeLock;
    if (!wakeLock) {
      log(
        "Screen Wake Lock unavailable — keep the app in the foreground; backgrounding can interrupt a decode.",
      );
      return;
    }
    try {
      wakeLockRef.current = await wakeLock.request("screen");
      log("Screen Wake Lock held — keep the app open until the queue finishes.");
    } catch (error) {
      log(
        `Screen Wake Lock failed (${String(
          error,
        )}) — keep the app in the foreground.`,
      );
    }
  };

  const releaseWakeLock = async () => {
    try {
      await wakeLockRef.current?.release();
    } catch {
      /* ignore */
    }
    wakeLockRef.current = null;
  };

  useEffect(() => {
    if (!running) {
      setActiveSeconds(0);
      return;
    }
    setActiveSeconds(0);
    const timer = window.setInterval(() => {
      // Only count seconds where the tab is actually visible; iOS freezes
      // background tabs, so wall-clock time overstates the work done.
      if (document.visibilityState === "visible") {
        setActiveSeconds((value) => value + 1);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  useEffect(() => {
    const onVisibility = () => {
      const hidden = document.visibilityState === "hidden";
      setBackgrounded(hidden);
      if (!running) return;
      if (hidden) {
        log("App backgrounded — iOS pauses processing until you return.");
      } else {
        log("Foreground again — resuming the queue.");
        void acquireWakeLock();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [running]);

  useEffect(() => {
    return () => {
      outputUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      outputUrlsRef.current.clear();
      void wakeLockRef.current?.release();
    };
  }, []);

  const addFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const incoming = Array.from(fileList);
    log(`queued ${incoming.length} file(s)`);

    for (const file of incoming) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const job: Job = {
        id,
        file,
        metaDuration: null,
        estPcmMb: null,
        hasVideo: false,
        gain: gainRef.current,
        status: "pending",
        message: "Reading metadata…",
        progress: 0,
        outUrl: null,
        outSize: null,
        outDuration: null,
        outGain: null,
      };
      commit([...jobsRef.current, job]);

      try {
        const info = await probeMedia(file);
        const est = estimatePcmMb(info.duration);
        const tooBig = est > MAX_DECODED_MB;
        patch(id, {
          metaDuration: info.duration,
          estPcmMb: est,
          hasVideo: info.hasVideo,
          status: tooBig ? "skipped" : "pending",
          message: tooBig
            ? `Skipped — ~${est.toFixed(
                0,
              )} MB decoded exceeds the ${MAX_DECODED_MB} MB (~${limitMinutes} min) on-device limit.`
            : "Ready",
        });
        log(
          `${file.name}: ${secondsToClock(info.duration)}, ~${est.toFixed(
            0,
          )} MB decoded${info.hasVideo ? " (has video)" : ""}${
            tooBig ? " — SKIPPED (too large)" : ""
          }`,
        );
      } catch (error) {
        patch(id, {
          status: "error",
          message: "Could not read metadata.",
        });
        log(`${file.name}: metadata failed — ${String(error)}`);
      }
    }
  };

  const processJob = async (job: Job) => {
    const appliedGain = job.gain;
    const decodeStarted = performance.now();
    patch(job.id, {
      status: "decoding",
      message: "Decoding… (whole file is held in memory)",
      progress: 0,
    });

    let buffer: AudioBuffer;
    try {
      const arrayBuffer = await job.file.arrayBuffer();
      log(
        `${job.file.name}: read ${bytesToMb(
          arrayBuffer.byteLength,
        )}, decoding…`,
      );
      buffer = await getDecodeContext().decodeAudioData(arrayBuffer);
    } catch (error) {
      patch(job.id, {
        status: "error",
        message: `Decode failed — ${String(error)}`,
      });
      log(`${job.file.name}: decode FAILED — ${String(error)}`);
      return;
    }

    const decodeMs = Math.round(performance.now() - decodeStarted);
    const meta = job.metaDuration;
    if (meta && buffer.duration < meta - 2) {
      const message = `Decode truncated — got ${secondsToClock(
        buffer.duration,
      )} of ${secondsToClock(
        meta,
      )}. The tab was likely suspended or hit the memory limit. Keep it open and retry.`;
      patch(job.id, { status: "error", message });
      log(`${job.file.name}: ${message}`);
      return;
    }
    log(
      `${job.file.name}: decoded ${buffer.duration.toFixed(
        1,
      )}s in ${decodeMs}ms`,
    );

    patch(job.id, {
      status: "encoding",
      message: `Encoding MP3 (${MP3_KBPS} kbps)…`,
      progress: 0,
    });
    const encodeStarted = performance.now();
    try {
      const blob = await encodeMp3(buffer, appliedGain, (fraction) =>
        patch(job.id, { progress: fraction }),
      );
      const encodeMs = Math.round(performance.now() - encodeStarted);
      const url = URL.createObjectURL(blob);
      outputUrlsRef.current.add(url);
      patch(job.id, {
        status: "done",
        message: `Done — ${bytesToMb(blob.size)} in ${encodeMs}ms`,
        progress: 1,
        outUrl: url,
        outSize: blob.size,
        outDuration: buffer.duration,
        outGain: appliedGain,
      });
      setPreview({ url, name: job.file.name, gain: appliedGain });
      log(
        `${job.file.name}: MP3 ready in ${encodeMs}ms — ${bytesToMb(
          blob.size,
        )} (gain ${Math.round(appliedGain * 100)}%)`,
      );
    } catch (error) {
      patch(job.id, {
        status: "error",
        message: `Encode failed — ${String(error)}`,
      });
      log(`${job.file.name}: encode FAILED — ${String(error)}`);
    }
  };

  const runAll = async () => {
    if (running) return;
    const pending = jobsRef.current.filter((job) => job.status === "pending");
    if (pending.length === 0) {
      log("nothing pending — add files or clear finished ones");
      return;
    }
    setRunning(true);
    log(
      `processing ${pending.length} file(s): ${pending
        .map((job) => `${stem(job.file.name)} @ ${Math.round(job.gain * 100)}%`)
        .join(", ")}`,
    );
    await acquireWakeLock();
    try {
      for (const job of pending) {
        await processJob(job);
      }
    } finally {
      await releaseWakeLock();
      setRunning(false);
      log("queue finished");
    }
  };

  const applyGainToPending = () => {
    const next = gainRef.current;
    commit(
      jobsRef.current.map((job) =>
        job.status === "pending" ? { ...job, gain: next } : job,
      ),
    );
    log(`set all pending files to ${Math.round(next * 100)}%`);
  };

  const setJobGain = (id: string, percent: number) => {
    const clamped = Math.max(0, Math.min(200, Math.round(percent))) / 100;
    patch(id, { gain: clamped });
  };

  const removeJob = (id: string) => {
    const job = jobsRef.current.find((item) => item.id === id);
    if (job?.outUrl) {
      URL.revokeObjectURL(job.outUrl);
      outputUrlsRef.current.delete(job.outUrl);
      if (preview?.url === job.outUrl) setPreview(null);
    }
    commit(jobsRef.current.filter((item) => item.id !== id));
  };

  const clearFinished = () => {
    const keep: Job[] = [];
    for (const job of jobsRef.current) {
      if (job.status === "done" || job.status === "error" || job.status === "skipped") {
        if (job.outUrl) {
          URL.revokeObjectURL(job.outUrl);
          outputUrlsRef.current.delete(job.outUrl);
          if (preview?.url === job.outUrl) setPreview(null);
        }
      } else {
        keep.push(job);
      }
    }
    commit(keep);
  };

  const probeCodecs = async () => {
    const Encoder = (
      window as unknown as {
        AudioEncoder?: {
          isConfigSupported: (
            config: unknown,
          ) => Promise<{ supported?: boolean }>;
        };
      }
    ).AudioEncoder;
    if (!Encoder) {
      log("WebCodecs AudioEncoder: not available");
      return;
    }
    const configs = [
      {
        label: "AAC-LC (mp4a.40.2)",
        config: {
          codec: "mp4a.40.2",
          sampleRate: 44100,
          numberOfChannels: 2,
          bitrate: 192000,
        },
      },
      {
        label: "Opus",
        config: {
          codec: "opus",
          sampleRate: 48000,
          numberOfChannels: 2,
          bitrate: 128000,
        },
      },
      {
        label: "MP3",
        config: {
          codec: "mp3",
          sampleRate: 44100,
          numberOfChannels: 2,
          bitrate: 192000,
        },
      },
    ];
    for (const entry of configs) {
      try {
        const result = await Encoder.isConfigSupported(entry.config);
        log(
          `AudioEncoder ${entry.label}: ${
            result.supported ? "supported" : "unsupported"
          }`,
        );
      } catch (error) {
        log(`AudioEncoder ${entry.label}: error ${String(error)}`);
      }
    }
  };

  const copyLog = async () => {
    try {
      await navigator.clipboard.writeText(logs.join("\n"));
      log("log copied to clipboard");
    } catch (error) {
      log(`copy failed: ${String(error)}`);
    }
  };

  const pendingCount = jobs.filter((job) => job.status === "pending").length;

  return (
    <div className="grid gap-6 lg:grid-cols-[1.05fr_0.95fr]">
      <div className="space-y-5">
        <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <h2 className="text-sm font-semibold text-white/80">
            1. Bake a level into files
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-white/50">
            Decodes each file offline, applies its gain, and exports an MP3 with
            the level permanently baked in. No{" "}
            <code>createMediaElementSource</code>, so it avoids the Safari 27
            playback bug. Each queued file keeps its own level, so one batch can
            mix different adjustments.
          </p>
          <p className="mt-2 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-100">
            On-device limit: <strong>{MAX_DECODED_MB} MB decoded PCM</strong>{" "}
            (~{limitMinutes} min at 44.1 kHz stereo). The whole file is held in
            memory while decoding, so longer files are skipped rather than
            crashing or truncating.
          </p>

          <div className="mt-4">
            <div className="flex items-center justify-between text-xs text-white/60">
              <span>Default gain for new files</span>
              <span className="font-mono text-white/80">
                {Math.round(gain * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={200}
              step={5}
              value={Math.round(gain * 100)}
              onChange={(event) => {
                const next = Number(event.target.value) / 100;
                gainRef.current = next;
                setGain(next);
              }}
              className="mt-1 w-full accent-cyan-400"
            />
            <div className="mt-2 flex flex-wrap gap-2">
              {[0.25, 0.5, 0.75, 1, 1.5].map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => {
                    gainRef.current = value;
                    setGain(value);
                  }}
                  className={buttonClass}
                >
                  {Math.round(value * 100)}%
                </button>
              ))}
              <button
                type="button"
                onClick={applyGainToPending}
                disabled={running || pendingCount === 0}
                className={buttonClass}
              >
                Apply to pending
              </button>
            </div>
            <p className="mt-2 text-[11px] text-white/40">
              New files inherit this value. Each queued row keeps its own slider,
              and “Apply to pending” copies the default onto every pending file.
            </p>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-cyan-400/40 bg-cyan-500/20 px-3 py-2 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/30">
              Add audio file(s)
              <input
                type="file"
                multiple
                accept="audio/*,video/*,.mp4,.m4a,.mp3,.wav,.ogg,.flac"
                className="hidden"
                onChange={(event) => {
                  void addFiles(event.target.files);
                  event.target.value = "";
                }}
              />
            </label>
            <button
              type="button"
              onClick={() => void runAll()}
              disabled={running || pendingCount === 0}
              className={buttonClass}
            >
              {running
                ? `Processing… ${activeSeconds}s active`
                : `Process queue (${pendingCount})`}
            </button>
            <button
              type="button"
              onClick={clearFinished}
              disabled={running}
              className={buttonClass}
            >
              Clear finished
            </button>
            <button
              type="button"
              onClick={() => void probeCodecs()}
              disabled={running}
              className={buttonClass}
            >
              Probe codecs
            </button>
          </div>

          {running && backgrounded ? (
            <p className="mt-3 rounded-lg border border-amber-400/40 bg-amber-500/15 px-3 py-2 text-[11px] leading-relaxed text-amber-100">
              The app is in the background, so iOS has paused processing. The
              active timer stops too. Return to this tab and the queue resumes
              where it left off — nothing is lost, but a suspended decode can
              still come back short and will be reported as an error.
            </p>
          ) : running ? (
            <p className="mt-3 text-[11px] text-white/40">
              Keep this app open and unlocked until the queue finishes. The timer
              counts foreground time only, so it reflects real work rather than
              time spent suspended.
            </p>
          ) : null}
        </section>

        <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white/80">Queue</h2>
            <span className="text-xs text-white/40">
              {jobs.length} file{jobs.length === 1 ? "" : "s"}
            </span>
          </div>
          {jobs.length === 0 ? (
            <p className="mt-2 text-xs text-white/40">
              No files yet. Add one or more audio files above.
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {jobs.map((job) => (
                <li
                  key={job.id}
                  className="rounded-lg border border-white/10 bg-black/30 p-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-white/80">
                        {job.file.name}
                      </p>
                      <p className="mt-0.5 text-[11px] text-white/40">
                        {job.metaDuration !== null
                          ? secondsToClock(job.metaDuration)
                          : "duration ?"}
                        {job.estPcmMb !== null
                          ? ` · ~${job.estPcmMb.toFixed(0)} MB decoded`
                          : ""}
                        {job.outSize !== null
                          ? ` · out ${bytesToMb(job.outSize)}`
                          : ""}
                        {job.status === "pending"
                          ? ` · gain ${Math.round(job.gain * 100)}%`
                          : job.outGain !== null
                            ? ` · baked ${Math.round(job.outGain * 100)}%`
                            : ""}
                      </p>
                      {job.status === "pending" ? (
                        <div className="mt-2 flex items-center gap-2">
                          <input
                            type="range"
                            min={0}
                            max={200}
                            step={5}
                            value={Math.round(job.gain * 100)}
                            disabled={running}
                            onChange={(event) =>
                              setJobGain(job.id, Number(event.target.value))
                            }
                            className="w-28 accent-cyan-400 disabled:opacity-40"
                            aria-label={`Gain for ${job.file.name}`}
                          />
                          <span className="font-mono text-[11px] text-white/50">
                            {Math.round(job.gain * 100)}%
                          </span>
                        </div>
                      ) : null}
                      {job.hasVideo ? (
                        <p className="mt-1 text-[11px] text-amber-300">
                          Has a video track — the MP3 export keeps audio only.
                        </p>
                      ) : null}
                      <p
                        className={`mt-1 text-[11px] ${
                          job.status === "error"
                            ? "text-red-300"
                            : job.status === "skipped"
                              ? "text-amber-300"
                              : job.status === "done"
                                ? "text-emerald-300"
                                : "text-white/50"
                        }`}
                      >
                        {job.message}
                      </p>
                      {job.status === "encoding" ? (
                        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                          <div
                            className="h-full bg-cyan-400 transition-[width]"
                            style={{ width: `${Math.round(job.progress * 100)}%` }}
                          />
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      {job.outUrl ? (
                        <a
                          href={job.outUrl}
                          download={`adjusted-${stem(job.file.name)}-${Math.round(
                            (job.outGain ?? 1) * 100,
                          )}pct.mp3`}
                          className="rounded-md bg-emerald-500/20 px-2 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/30"
                        >
                          Download
                        </a>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => removeJob(job.id)}
                        disabled={running}
                        className="text-[11px] text-white/40 hover:text-white/80 disabled:opacity-40"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {preview ? (
            <div className="mt-4 space-y-2 rounded-lg border border-emerald-400/30 bg-emerald-500/10 p-3">
              <div className="text-xs text-emerald-100">
                Preview — {preview.name} at{" "}
                {Math.round(preview.gain * 100)}%
              </div>
              <audio controls src={preview.url} className="w-full" />
            </div>
          ) : null}
        </section>

        <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <h2 className="text-sm font-semibold text-white/80">
            2. How to test it
          </h2>
          <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-xs leading-relaxed text-white/60">
            <li>
              Add one or more files. Each row has its own gain slider (new files
              inherit the master slider); adjust them, then press{" "}
              <strong className="text-white/80">Process queue</strong> and keep
              the app in the foreground. The Screen Wake Lock should help keep it
              awake.
            </li>
            <li>
              Confirm the download preview is actually quieter/louder and that
              seeking it is clean — there is no Web Audio tap.
            </li>
            <li>
              Try a file above ~{limitMinutes} min: it should be{" "}
              <strong className="text-amber-300">skipped</strong> with the
              estimated size, not crash.
            </li>
            <li>
              Background the app mid-run. Processing pauses, the active timer
              stops, and returning resumes the queue. If the decode came back
              short, the truncation check reports an error instead of exporting a
              shortened file. The run itself is still a success if the output
              duration matches the source.
            </li>
            <li>
              Files with a video track show a warning: the export is MP3, so only
              audio is kept. Video-preserving output needs the later AAC/MP4
              muxer.
            </li>
            <li>
              Test on iPhone Safari <em>and</em> the installed PWA. MP3 is the
              shipped format; AAC-LC is supported on Safari 27 but needs a muxer,
              so it is a later optimization.
            </li>
          </ol>
        </section>
      </div>

      <div className="flex min-h-[520px] flex-col rounded-2xl border border-white/10 bg-black/40">
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <h2 className="text-sm font-semibold text-white/80">Tool log</h2>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void copyLog()}
              className="rounded-md px-2 py-1 text-xs text-white/50 transition hover:bg-white/10 hover:text-white"
            >
              Copy
            </button>
            <button
              type="button"
              onClick={() => setLogs([])}
              className="rounded-md px-2 py-1 text-xs text-white/50 transition hover:bg-white/10 hover:text-white"
            >
              Clear
            </button>
          </div>
        </div>
        <div className="flex-1 space-y-1 overflow-auto px-4 py-3 font-mono text-[11px] leading-relaxed text-white/60">
          {logs.length === 0 ? (
            <p className="text-white/30">Waiting for a run…</p>
          ) : (
            logs.map((line, index) => (
              <div key={`${index}-${line}`} className="whitespace-pre-wrap">
                {line}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
