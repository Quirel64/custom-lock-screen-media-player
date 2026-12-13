import { useEffect, useRef, useState } from "react";
import { Mp3Encoder } from "@breezystack/lamejs";
import {
  ALL_FORMATS,
  AudioBufferSource,
  BlobSource,
  BufferTarget,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  type InputVideoTrack,
  type VideoCodec,
} from "mediabunny";

/**
 * Audio adjuster tool: bakes a gain into a file entirely on-device.
 *
 * Path: File -> decodeAudioData (offline) -> scale samples -> AAC/MP4 or MP3.
 * No MediaElementAudioSource, so it avoids the Safari 27 playback bug.
 *
 * Safety limits learned from device testing (2026-12-10):
 * - decodeAudioData holds the whole decoded PCM buffer in memory. The test
 *   iPhone silently truncated a 5.5 h file at ~500 MB decoded, and a full
 *   attempt crashed the tab. A 28:00 file truncated at 24:36 — again ~497 MB.
 *   The cliff is the decoder's peak memory, not a number we can control, so we
 *   estimate decoded size from metadata and skip anything above the
 *   (adjustable) decoded-MB limit before decoding.
 * - Decoded size depends on duration and channel count, not on file size or
 *   compressed bitrate. Our OfflineAudioContext runs at 44.1 kHz, so
 *   decodeAudioData resamples into 44.1 kHz float32 PCM even for 48/96 kHz
 *   sources; multichannel files keep all channels in the buffer (so 5.1 is
 *   ~3x the memory of stereo at the same duration).
 * - A truncation check compares the decoded duration against metadata; if it
 *   is short, the decode was interrupted (backgrounded / memory) and the job is
 *   reported as an error instead of exporting a silently shortened file.
 *
 * AAC output uses WebCodecs + Mediabunny. When keeping video, the original
 * encoded video packets are copied into the MP4 unchanged (no video re-encode),
 * while the audio track is decoded, gained, and re-encoded to AAC-LC.
 */

const DEFAULT_MAX_DECODED_MB = 350;
// Must match the OfflineAudioContext used by decodeAudioData. The decoder
// resamples every source to this rate, so it defines the decoded PCM size.
const DECODE_SAMPLE_RATE = 44100;
const LIMIT_STORAGE_KEY = "audio-adjuster-max-decoded-mb";
const AAC_KBPS = 192;
const MP3_KBPS = 192;
const MAX_LOGS = 400;

type OutputFormat = "aac" | "mp3";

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
  sampleRate: number | null;
  channels: number | null;
  hasVideo: boolean;
  videoCodec: string | null;
  gain: number;
  status: JobStatus;
  message: string;
  progress: number;
  outUrl: string | null;
  outSize: number | null;
  outDuration: number | null;
  outGain: number | null;
  outExtension: string | null;
  outKeptVideo: boolean;
}

interface Preview {
  url: string;
  name: string;
  gain: number;
  keptVideo: boolean;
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

function minutesForLimit(mb: number, channels: number | null = 2): number {
  const ch = channels && channels > 0 ? channels : 2;
  return Math.floor(
    (mb * 1024 * 1024) / (DECODE_SAMPLE_RATE * ch * 4 * 60),
  );
}

function loadDecodedLimit(): number {
  try {
    const raw = window.localStorage.getItem(LIMIT_STORAGE_KEY);
    const value = raw ? Number(raw) : NaN;
    if (Number.isFinite(value) && value >= 50 && value <= 2000) {
      return Math.round(value);
    }
  } catch {
    /* storage may be blocked */
  }
  return DEFAULT_MAX_DECODED_MB;
}

function estimatePcmMb(durationSeconds: number, channels: number | null): number {
  // decodeAudioData returns float32 at the context rate (44.1 kHz here) with the
  // source's channel count preserved. Duration and channels are the only
  // variables; source sample rate and compressed bitrate do not matter.
  const ch = Math.min(8, Math.max(1, Math.round(channels ?? 2)));
  return (durationSeconds * DECODE_SAMPLE_RATE * ch * 4) / (1024 * 1024);
}

function describeSourceAudio(
  sampleRate: number | null,
  channels: number | null,
): string {
  if (sampleRate === null && channels === null) return "";
  const khz = sampleRate === null ? "?" : `${(sampleRate / 1000).toFixed(1)} kHz`;
  return `${khz} · ${channels ?? "?"} ch`;
}

function stem(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

function isKeepableVideoCodec(codec: string | null): boolean {
  // AVC/H.264 and HEVC are the two video codecs we can safely copy into MP4
  // and expect iOS to play. Anything else falls back to audio-only.
  return codec === "avc" || codec === "hevc";
}

interface MediaInfo {
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec: string | null;
  sampleRate: number | null;
  channels: number | null;
}

async function probeMedia(file: File): Promise<MediaInfo> {
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });
  try {
    if (!(await input.canRead())) throw new Error("unsupported container");
    const metadataDuration = await input.getDurationFromMetadata();
    const duration = metadataDuration ?? (await input.computeDuration());
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await input.getPrimaryAudioTrack();
    return {
      duration,
      hasVideo: Boolean(videoTrack),
      hasAudio: Boolean(audioTrack),
      videoCodec: videoTrack ? await videoTrack.getCodec() : null,
      sampleRate: audioTrack ? await audioTrack.getSampleRate() : null,
      channels: audioTrack ? await audioTrack.getNumberOfChannels() : null,
    };
  } finally {
    input.dispose();
  }
}

function applyGainInPlace(buffer: AudioBuffer, gain: number): void {
  if (gain === 1) return;
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < data.length; i += 1) {
      const scaled = data[i] * gain;
      data[i] = scaled > 1 ? 1 : scaled < -1 ? -1 : scaled;
    }
  }
}

function scaleBlockToInt16(
  data: Float32Array,
  start: number,
  length: number,
): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    const sample = data[start + i];
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function encodeMp3(
  buffer: AudioBuffer,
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
    const left = scaleBlockToInt16(leftData, start, length);
    const right = rightData
      ? scaleBlockToInt16(rightData, start, length)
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

interface AacResult {
  blob: Blob;
  extension: string;
  keptVideo: boolean;
  note: string;
}

/**
 * Mux AAC-LC audio (and, optionally, the original encoded video packets) into
 * an MP4/M4A file. Video is copied, never re-encoded, so keeping it is fast and
 * lossless; only the audio is decoded, gained, and encoded again.
 */
async function encodeAacMp4(
  file: File,
  buffer: AudioBuffer,
  keepVideo: boolean,
  onProgress: (fraction: number) => void,
  log: (message: string) => void,
): Promise<AacResult> {
  if (typeof AudioEncoder === "undefined") {
    throw new Error("AudioEncoder is unavailable");
  }

  const channels = Math.min(2, buffer.numberOfChannels);
  const sampleRate = buffer.sampleRate > 48000 ? 48000 : buffer.sampleRate;
  const bitrate = channels === 1 ? 96_000 : AAC_KBPS * 1000;
  const support = await AudioEncoder.isConfigSupported({
    codec: "mp4a.40.2",
    sampleRate,
    numberOfChannels: channels,
    bitrate,
  });
  if (!support.supported) {
    throw new Error("AAC-LC encoding is not supported here");
  }

  let input: Input | null = null;
  let videoTrack: InputVideoTrack | null = null;
  let videoCodec: VideoCodec | null = null;
  let decoderConfig: VideoDecoderConfig | null = null;
  let rotation: 0 | 90 | 180 | 270 = 0;

  if (keepVideo) {
    input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
    videoTrack = await input.getPrimaryVideoTrack();
    if (videoTrack) {
      const codec = await videoTrack.getCodec();
      decoderConfig = await videoTrack.getDecoderConfig();
      rotation = await videoTrack.getRotation();
      if (codec && decoderConfig && isKeepableVideoCodec(codec)) {
        videoCodec = codec as VideoCodec;
      } else {
        log(
          `video codec ${
            codec ?? "unknown"
          } can't be copied into MP4 — exporting audio only`,
        );
      }
    }
  }

  const output = new Output({
    format: new Mp4OutputFormat(),
    target: new BufferTarget(),
  });
  const videoSource = videoCodec
    ? new EncodedVideoPacketSource(videoCodec)
    : null;
  if (videoSource) {
    output.addVideoTrack(videoSource, { rotation });
  }

  let encodedSeconds = 0;
  let lastPct = -1;
  let audioStart = 0;
  if (videoSource && input) {
    const audioTrack = await input.getPrimaryAudioTrack();
    if (audioTrack) {
      // decodeAudioData starts the buffer at the audio track's content zero;
      // shifting it to the track's first presentation timestamp preserves the
      // original A/V offset when video packets are copied unchanged.
      audioStart = Math.max(0, await audioTrack.getFirstTimestamp());
    }
  }
  const audioSource = new AudioBufferSource(
    {
      codec: "aac",
      quality: new Quality({ bitrate }),
      transform: { numberOfChannels: channels, sampleRate },
      onEncodedPacket: (packet) => {
        encodedSeconds += packet.duration;
        const pct = Math.min(
          50,
          Math.floor((encodedSeconds / buffer.duration) * 50),
        );
        if (pct !== lastPct) {
          lastPct = pct;
          onProgress(pct / 100);
        }
      },
    },
    { startTimestamp: audioStart },
  );
  output.addAudioTrack(audioSource);

  try {
    await output.start();
    await audioSource.add(buffer);
    audioSource.close();

    if (videoSource && videoTrack && decoderConfig) {
      const sink = new EncodedPacketSink(videoTrack);
      const videoDuration = await videoTrack.computeDuration();
      let first = true;
      let reached = 0;
      for await (const packet of sink.packets()) {
        await videoSource.add(
          packet,
          first ? { decoderConfig } : undefined,
        );
        first = false;
        reached = Math.max(
          reached,
          Math.min(videoDuration, packet.timestamp + packet.duration),
        );
        const pct = Math.min(
          100,
          50 +
            Math.floor((reached / Math.max(videoDuration, 0.001)) * 50),
        );
        if (pct !== lastPct) {
          lastPct = pct;
          onProgress(pct / 100);
        }
      }
      videoSource.close();
    }

    await output.finalize();
    const bytes = output.target.buffer;
    if (!bytes) throw new Error("muxer produced no output");
    const keptVideo = Boolean(videoSource);
    return {
      blob: new Blob([bytes], {
        type: keptVideo ? "video/mp4" : "audio/mp4",
      }),
      extension: keptVideo ? "mp4" : "m4a",
      keptVideo,
      note: keptVideo
        ? "AAC audio + original video"
        : "AAC audio only",
    };
  } catch (error) {
    try {
      await output.cancel();
    } catch {
      /* already torn down */
    }
    throw error;
  } finally {
    input?.dispose();
  }
}

export default function AudioAdjusterTool() {
  const jobsRef = useRef<Job[]>([]);
  const outputUrlsRef = useRef<Set<string>>(new Set());
  const decodeContextRef = useRef<OfflineAudioContext | null>(null);
  const wakeLockRef = useRef<WakeLock | null>(null);
  const gainRef = useRef(1);
  const formatRef = useRef<OutputFormat>("aac");
  const keepVideoRef = useRef(true);

  const [jobs, setJobsState] = useState<Job[]>([]);
  const [gain, setGain] = useState(1);
  const [format, setFormat] = useState<OutputFormat>("aac");
  const [keepVideo, setKeepVideo] = useState(true);
  const [maxDecodedMb, setMaxDecodedMb] = useState<number>(() =>
    loadDecodedLimit(),
  );
  const [limitDraft, setLimitDraft] = useState<string>(() =>
    String(loadDecodedLimit()),
  );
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
        sampleRate: null,
        channels: null,
        hasVideo: false,
        videoCodec: null,
        gain: gainRef.current,
        status: "pending",
        message: "Reading metadata…",
        progress: 0,
        outUrl: null,
        outSize: null,
        outDuration: null,
        outGain: null,
        outExtension: null,
        outKeptVideo: false,
      };
      commit([...jobsRef.current, job]);

      try {
        const info = await probeMedia(file);
        const est = estimatePcmMb(info.duration, info.channels);
        const tooBig = est > maxDecodedMb;
        patch(id, {
          metaDuration: info.duration,
          estPcmMb: est,
          sampleRate: info.sampleRate,
          channels: info.channels,
          hasVideo: info.hasVideo,
          videoCodec: info.videoCodec,
          status: info.hasAudio ? (tooBig ? "skipped" : "pending") : "error",
          message: !info.hasAudio
            ? "No audio track — nothing to adjust."
            : tooBig
              ? `Skipped — ~${est.toFixed(
                  0,
                )} MB decoded exceeds the ${maxDecodedMb} MB (~${minutesForLimit(
                  maxDecodedMb,
                  info.channels,
                )} min at ${info.channels ?? 2} ch) on-device limit.`
              : "Ready",
        });
        log(
          `${file.name}: ${secondsToClock(info.duration)}, ${describeSourceAudio(
            info.sampleRate,
            info.channels,
          )}, ~${est.toFixed(0)} MB decoded${
            info.hasVideo ? ` (video: ${info.videoCodec ?? "?"})` : ""
          }${
            !info.hasAudio
              ? " — NO AUDIO TRACK"
              : tooBig
                ? " — SKIPPED (too large)"
                : ""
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

    // Apply the gain once, before either encoder. Clamping to [-1, 1] keeps
    // boosted peaks from overflowing the encoders.
    applyGainInPlace(buffer, appliedGain);

    const outputFormat = formatRef.current;
    const wantsVideo = keepVideoRef.current && job.hasVideo;
    const keepableVideo = wantsVideo && isKeepableVideoCodec(job.videoCodec);

    patch(job.id, {
      status: "encoding",
      message:
        outputFormat === "aac"
          ? `Encoding AAC-LC (${AAC_KBPS} kbps)${
              keepableVideo ? " + copying video" : ""
            }…`
          : `Encoding MP3 (${MP3_KBPS} kbps)…`,
      progress: 0,
    });
    const encodeStarted = performance.now();
    try {
      const onProgress = (fraction: number) =>
        patch(job.id, { progress: fraction });
      let blob: Blob;
      let extension = "mp3";
      let keptVideo = false;
      let note = "MP3 audio only";

      if (outputFormat === "aac") {
        try {
          const result = await encodeAacMp4(
            job.file,
            buffer,
            wantsVideo,
            onProgress,
            log,
          );
          blob = result.blob;
          extension = result.extension;
          keptVideo = result.keptVideo;
          note = result.note;
        } catch (error) {
          log(
            `${job.file.name}: AAC export failed (${String(
              error,
            )}) — falling back to MP3`,
          );
          blob = await encodeMp3(buffer, onProgress);
          note = "MP3 fallback";
        }
      } else {
        blob = await encodeMp3(buffer, onProgress);
      }

      const encodeMs = Math.round(performance.now() - encodeStarted);
      const url = URL.createObjectURL(blob);
      outputUrlsRef.current.add(url);
      patch(job.id, {
        status: "done",
        message: `Done — ${bytesToMb(blob.size)} in ${encodeMs}ms (${note})`,
        progress: 1,
        outUrl: url,
        outSize: blob.size,
        outDuration: buffer.duration,
        outGain: appliedGain,
        outExtension: extension,
        outKeptVideo: keptVideo,
      });
      setPreview({
        url,
        name: job.file.name,
        gain: appliedGain,
        keptVideo,
      });
      log(
        `${job.file.name}: .${extension} ready in ${encodeMs}ms — ${bytesToMb(
          blob.size,
        )} (gain ${Math.round(appliedGain * 100)}%, ${note})`,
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
      `processing ${pending.length} file(s) as ${formatRef.current.toUpperCase()}${
        keepVideoRef.current ? " (keep video when possible)" : " (audio only)"
      }: ${pending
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

  const applyDecodedLimit = (mb: number) => {
    if (!Number.isFinite(mb)) {
      log("decoded limit must be a number in MB");
      return;
    }
    const clamped = Math.max(50, Math.min(2000, Math.round(mb)));
    setMaxDecodedMb(clamped);
    setLimitDraft(String(clamped));
    try {
      window.localStorage.setItem(LIMIT_STORAGE_KEY, String(clamped));
    } catch {
      /* storage may be blocked */
    }
    commit(
      jobsRef.current.map((job) => {
        if (job.estPcmMb === null) return job;
        const tooBig = job.estPcmMb > clamped;
        if (job.status === "skipped" && !tooBig) {
          return { ...job, status: "pending", message: "Ready" };
        }
        if (job.status === "pending" && tooBig) {
          return {
            ...job,
            status: "skipped",
            message: `Skipped — ~${job.estPcmMb.toFixed(
              0,
            )} MB decoded exceeds the ${clamped} MB (~${minutesForLimit(
              clamped,
              job.channels,
            )} min at ${job.channels ?? 2} ch) limit.`,
          };
        }
        return job;
      }),
    );
    log(
      `decoded limit set to ${clamped} MB (~${minutesForLimit(
        clamped,
      )} min at 44.1 kHz stereo)`,
    );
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
    <div className="grid min-w-0 grid-cols-1 gap-6 overflow-x-hidden lg:grid-cols-[1.05fr_0.95fr]">
      <div className="min-w-0 space-y-5">
        <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <h2 className="text-sm font-semibold text-white/80">
            1. Bake a level into files
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-white/50">
            Decodes each file offline, applies its gain, and re-encodes the
            audio with the level permanently baked in. No{" "}
            <code>createMediaElementSource</code>, so it avoids the Safari 27
            playback bug. Each queued file keeps its own level, so one batch can
            mix different adjustments.
          </p>

          <div className="mt-4 rounded-xl border border-white/10 bg-black/20 p-3">
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-xs text-white/50" htmlFor="output-format">
                Output
              </label>
              <select
                id="output-format"
                value={format}
                disabled={running}
                onChange={(event) => {
                  const next = event.target.value as OutputFormat;
                  formatRef.current = next;
                  setFormat(next);
                }}
                className="rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-xs text-white/80 disabled:opacity-40"
              >
                <option value="aac">AAC-LC — M4A / MP4</option>
                <option value="mp3">MP3 — audio only</option>
              </select>
              <label className="flex items-center gap-2 text-xs text-white/60">
                <input
                  type="checkbox"
                  checked={keepVideo}
                  disabled={running || format === "mp3"}
                  onChange={(event) => {
                    keepVideoRef.current = event.target.checked;
                    setKeepVideo(event.target.checked);
                  }}
                  className="accent-cyan-400 disabled:opacity-40"
                />
                Keep video (copy original)
              </label>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-white/40">
              AAC uses WebCodecs and is stored in an MP4 container (.m4a for
              audio-only). For video files, the original video track is copied
              untouched into .mp4 — no video re-encode, no quality loss there.
              MP3 always drops video.
            </p>
          </div>

          <p className="mt-4 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-100">
            On-device limit: <strong>{maxDecodedMb} MB decoded PCM</strong> (~{
              minutesForLimit(maxDecodedMb)
            } min at 44.1 kHz stereo). The whole file is held in memory while
            decoding, so longer files are skipped rather than crashing or
            truncating. Decoded size is duration × channels — a 5.1 file uses
            ~3× the memory of stereo at the same length, and a 96 kHz source
            still decodes at 44.1 kHz because that is the context rate.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-white/50">
            <label htmlFor="decoded-limit">Decoded limit (MB)</label>
            <input
              id="decoded-limit"
              type="number"
              min={50}
              max={2000}
              step={25}
              value={limitDraft}
              disabled={running}
              onChange={(event) => setLimitDraft(event.target.value)}
              className="w-20 rounded-md border border-white/10 bg-black/40 px-2 py-1 text-white/80 disabled:opacity-40"
            />
            <button
              type="button"
              onClick={() => applyDecodedLimit(Number(limitDraft))}
              disabled={running}
              className={buttonClass}
            >
              Apply
            </button>
            <button
              type="button"
              onClick={() => applyDecodedLimit(DEFAULT_MAX_DECODED_MB)}
              disabled={running}
              className={buttonClass}
            >
              Reset 350
            </button>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-white/35">
            Calibration: raise in steps (400, 450, 500…) and re-add a big file.
            If the tab crashes or the decode truncates, step back down. The
            value is stored only on this device.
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
                        {job.sampleRate !== null || job.channels !== null
                          ? ` · ${describeSourceAudio(
                              job.sampleRate,
                              job.channels,
                            )}`
                          : ""}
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
                        <p
                          className={`mt-1 text-[11px] ${
                            format === "aac" &&
                            keepVideo &&
                            isKeepableVideoCodec(job.videoCodec)
                              ? "text-emerald-300"
                              : "text-amber-300"
                          }`}
                        >
                          {format === "aac" &&
                          keepVideo &&
                          isKeepableVideoCodec(job.videoCodec)
                            ? `Video (${job.videoCodec}) is copied unchanged into the MP4.`
                            : format === "aac" && keepVideo
                              ? `Video codec ${
                                  job.videoCodec ?? "unknown"
                                } can't be kept — this will be an audio-only M4A.`
                              : "Video track detected — this export keeps audio only."}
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
                          )}pct.${job.outExtension ?? "mp3"}`}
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
                {preview.keptVideo ? " (with video)" : ""}
              </div>
              {preview.keptVideo ? (
                <video
                  controls
                  src={preview.url}
                  className="w-full rounded-lg"
                />
              ) : (
                <audio controls src={preview.url} className="w-full" />
              )}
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
              Try a file above ~{minutesForLimit(maxDecodedMb)} min (44.1 kHz
              stereo): it should be{" "}
              <strong className="text-amber-300">skipped</strong> with the
              estimated size, not crash. The decoded limit is adjustable above
              for calibration — raise it in small steps, then re-add the file.
            </li>
            <li>
              Background the app mid-run. Processing pauses, the active timer
              stops, and returning resumes the queue. If the decode came back
              short, the truncation check reports an error instead of exporting a
              shortened file. The run itself is still a success if the output
              duration matches the source.
            </li>
            <li>
              AAC is the default: audio becomes .m4a, or .mp4 when a keepable
              video track (AVC/HEVC) is present. The video is copied unchanged,
              so there is no video re-encode. MP3 remains available as a
              compatibility fallback and always drops video.
            </li>
            <li>
              Test on iPhone Safari <em>and</em> the installed PWA. If the AAC
              encoder is unavailable, the job logs it and falls back to MP3
              automatically.
            </li>
          </ol>
        </section>
      </div>

      <div className="flex min-h-[520px] min-w-0 flex-col rounded-2xl border border-white/10 bg-black/40">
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
              <div
                key={`${index}-${line}`}
                className="whitespace-pre-wrap break-words"
              >
                {line}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
