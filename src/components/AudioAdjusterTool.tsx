import { useEffect, useRef, useState } from "react";
import { Mp3Encoder } from "@breezystack/lamejs";
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  EncodedPacketSink,
  Input,
  StreamTarget,
  type EncodedPacket,
  type InputAudioTrack,
  type InputVideoTrack,
  type StreamTargetChunk,
  type VideoCodec,
} from "mediabunny";
import { encodeAacPart, type PlannedPart } from "../lib/aacEncode";
import VisualSplitEditor, {
  type VisualSplitEditorHandle,
} from "./VisualSplitEditor";
import {
  IndexedPartWriter,
  PARTS_CHUNK_BYTES,
  deleteJobChunks,
  hasPartChunks,
  loadSessionState,
  openPartsDb,
  pruneOtherSessions,
  pruneSessionChunks,
  readPartBlob,
  saveSessionState,
} from "../lib/partStore";
import {
  AacWorkerError,
  encodeAacPartInWorker,
  releaseAacWorker,
} from "../lib/aacWorkerClient";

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
 *
 * Segmented processing (2026-12-13): the AAC path no longer uses decodeAudioData.
 * It streams the compressed input through AudioSampleSink, applies gain to each
 * small decoded block, and feeds it to AudioSampleSource, so only a few decoded
 * blocks are alive at once. Long inputs are written as ~60-minute MP4 parts,
 * split at video keyframes when video is copied. This removes the ~17-minute
 * decoded-PCM ceiling.
 *
 * Part streaming (2026-12-14): parts were still muxed into a BufferTarget, so
 * each one briefly held 60-90 MB (plus a copy for the storage write) and the
 * tab crashed on repeated 5.5 h runs. Parts now go through a StreamTarget into
 * device storage in 4 MB chunks with fastStart disabled, so memory stays flat
 * per part. The previous run's preview element is also torn down before a new
 * run, because a mounted <video> keeps a decoder and read-ahead alive.
 *
 * Per-job worker (2026-12-18): a worker per part re-parsed the multi-hour
 * input for every part; one worker kept for the whole page session carried its
 * heap into the second run and crashed earlier. Now one worker is reused for
 * all parts of one job and terminated when that job finishes, so the next job
 * (even in the same queue) gets a fresh worker heap. The page also drops its
 * own parsed index before the part loop (reopening it lazily only for the
 * in-page fallback), and per-part logs include the reported JS heap
 * (`performance.memory`; not exposed by iOS Safari) plus the storage estimate.
 *
 * IndexedDB parts + persistent log (2026-12-18): parts moved from OPFS to
 * IndexedDB chunks (see partStore.ts) because iPhone never released OPFS disk
 * space after the session wipe (Safari "Documents & Data" stayed inflated until
 * reinstall), whereas IndexedDB space is released when its database is
 * deleted, like the main media player's files. The tool log is mirrored to
 * sessionStorage and restored after a reload, so the lines before a crash
 * reload remain visible.
 *
 * Read-back and per-job reset (2026-12-19): after a 5.5 h run survived, the
 * next failures were all read-backs: a 4th back-to-back download, a 2nd
 * preview, and a 2nd job in the same queue. Chunks are Blobs on disk again
 * (ArrayBuffer records put ~350 MB inside the IDB SQLite database and forced
 * whole parts into JS memory on read). Only one stored part is materialised at
 * a time: reading another part first drops the mounted preview (media element
 * detached, URL revoked) and the previous download URL. Each job in a queue
 * also releases the worker when it finishes instead of carrying that worker's
 * heap into the next job. A page reload cannot be prevented from resetting
 * Safari's process memory when JS references are released, so the parts
 * database and job/part metadata now survive a reload in the same tab: finished
 * parts are restored for preview/download, and re-adding the source file
 * resumes an interrupted export from its next unfinished part.
 */

const DEFAULT_MAX_DECODED_MB = 350;
// Must match the OfflineAudioContext used by decodeAudioData. The decoder
// resamples every source to this rate, so it defines the decoded PCM size.
const DECODE_SAMPLE_RATE = 44100;
const LIMIT_STORAGE_KEY = "audio-adjuster-max-decoded-mb";
const AAC_KBPS = 192;
const MP3_KBPS = 192;
const MAX_LOGS = 400;
const LOG_SESSION_KEY = "audio-adjuster-log-v1";
const LOG_RELOAD_MARKER = "— restored log from before the page reloaded —";
const PART_MINUTES_KEY = "audio-adjuster-part-minutes";

/**
 * The tool log is mirrored to sessionStorage on every line so that the lines
 * written just before a crash reload (iOS Safari reloads the page when the
 * WebContent process dies) are still on screen afterwards. sessionStorage is
 * per-tab and survives reloads but not a new tab or browser restart.
 */
function loadPersistedLogs(): string[] {
  try {
    const raw = window.sessionStorage.getItem(LOG_SESSION_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const lines = parsed
      .filter(
        (line): line is string =>
          typeof line === "string" && line !== LOG_RELOAD_MARKER,
      )
      .slice(-(MAX_LOGS - 1));
    if (lines.length === 0) return [];
    return [...lines, LOG_RELOAD_MARKER];
  } catch {
    return [];
  }
}

function savePersistedLogs(lines: string[]): void {
  try {
    window.sessionStorage.setItem(LOG_SESSION_KEY, JSON.stringify(lines));
  } catch {
    /* sessionStorage may be unavailable */
  }
}
const DEFAULT_PART_MINUTES = 60;
// Output parts are a memory guard for the compressed result, not the decoder.
// Audio is streamed in small blocks, so decoding memory stays flat regardless
// of part length. Parts are also capped by bytes because the in-memory mux
// target briefly holds the whole part; on iPhone a 60-minute video part blew
// the tab's memory once earlier parts were also retained.
const MIN_PART_SECONDS = 30;
const TARGET_PART_BYTES = 96 * 1024 * 1024;
const MAX_CUSTOM_PARTS = 200;
// Longest lifetime of the last read-back download URL. The part's chunks stay
// as disk-backed Blobs, so this is a lightweight reference, but it is still
// revoked once Safari has had time to save the file.
const TRANSIENT_URL_MS = 5 * 60 * 1000;
// Auto-preview is only for small results. Previewing reads the whole part back
// from device storage and hands it to a <video>/<audio>, which starts a decoder
// and read-ahead; at the end of a multi-part run that extra spike crashed iOS
// Safari immediately after "queue finished". Larger results wait for an
// explicit Preview tap so the user can download first.
const AUTO_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

type OutputFormat = "aac" | "mp3";

const buttonClass =
  "rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs font-semibold text-white/80 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40";

type JobStatus =
  | "pending"
  | "decoding"
  | "encoding"
  | "done"
  | "partial"
  | "error"
  | "skipped";

interface OutputPart {
  url: string | null;
  stored: boolean;
  size: number;
  duration: number;
  extension: string;
  keptVideo: boolean;
  index: number;
  count: number;
}

interface PartOutcome {
  duration: number;
  size: number;
  stored: boolean;
  url: string | null;
}

interface Job {
  id: string;
  file: File;
  /** False for a job restored from storage until the source file is re-added. */
  fileAttached: boolean;
  /** Original source identity, kept so a re-added file can resume a partial job. */
  fileSize: number;
  fileLastModified: number;
  metaDuration: number | null;
  estPcmMb: number | null;
  sampleRate: number | null;
  channels: number | null;
  hasVideo: boolean;
  videoCodec: string | null;
  /** Average video bitrate in bits/s, used for per-part size warnings. */
  videoBitrate: number | null;
  gain: number;
  status: JobStatus;
  message: string;
  progress: number;
  outParts: OutputPart[];
  outGain: number | null;
  /**
   * Explicit custom durations (seconds) for parts 1..N-1; the final part is
   * always whatever remains of the media. Null means use the global part
   * length. Frozen once parts are stored; read-only for partial/done jobs.
   */
  customDurations: number[] | null;
  /** Boundaries computed for this run, used to validate a resumed job. */
  plannedParts: PlannedPart[] | null;
  /** Keyframe snap / clamping notices for the frozen plan above. */
  planNotices: string[] | null;
}

interface PersistedPart {
  index: number;
  count: number;
  extension: string;
  size: number;
  duration: number;
  keptVideo: boolean;
}

interface PersistedJob {
  id: string;
  fileName: string;
  fileSize: number;
  fileLastModified: number;
  metaDuration: number | null;
  estPcmMb: number | null;
  sampleRate: number | null;
  channels: number | null;
  hasVideo: boolean;
  videoCodec: string | null;
  videoBitrate: number | null;
  gain: number;
  status: JobStatus;
  message: string;
  progress: number;
  outParts: PersistedPart[];
  outGain: number | null;
  customDurations: number[] | null;
  plannedParts: PlannedPart[] | null;
  planNotices: string[] | null;
}

interface PersistedSession {
  version: 2;
  jobs: PersistedJob[];
}

interface PlanPreview {
  key: string;
  parts: PlannedPart[];
  notices: string[];
  loading?: boolean;
  error?: string;
}

interface Preview {
  url: string;
  name: string;
  gain: number;
  keptVideo: boolean;
  jobId: string;
  partIndex: number;
}

function bytesToMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * WebKit (including iOS Safari) exposes the non-standard `performance.memory`
 * object; Chromium does too, Firefox does not. Reading it lets a part log show
 * the JS heap before and after encoding so a memory ceiling can be spotted
 * before it becomes a tab reload.
 */
function readHeap(): { used: number; limit: number } | null {
  const memory = (
    performance as unknown as {
      memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
    }
  ).memory;
  if (!memory) return null;
  const used = memory.usedJSHeapSize;
  const limit = memory.jsHeapSizeLimit;
  if (!Number.isFinite(used) || !Number.isFinite(limit)) return null;
  return { used, limit };
}

function heapLabel(heap: { used: number; limit: number } | null): string {
  if (!heap) return "";
  return ` · heap ${bytesToMb(heap.used)}${
    heap.limit > 0 ? `/${bytesToMb(heap.limit)}` : ""
  }`;
}

function workerHeapLabel(used?: number, limit?: number): string {
  if (typeof used !== "number" || !Number.isFinite(used)) return "";
  return ` · worker heap ${bytesToMb(used)}${
    typeof limit === "number" && limit > 0 ? `/${bytesToMb(limit)}` : ""
  }`;
}

function outputSummary(parts: OutputPart[]): string | null {
  if (parts.length === 0) return null;
  const total = parts.reduce((sum, part) => sum + part.size, 0);
  if (parts.length === 1) return bytesToMb(total);
  return `${parts.length} parts, ${bytesToMb(total)}`;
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

function formatDurationInput(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  return secondsToClock(Math.round(seconds));
}

/**
 * Parse a part duration box. Accepts `mm:ss`, `h:mm:ss`, and a bare number
 * (interpreted as minutes, matching the global Part length setting).
 */
function parseDurationInput(raw: string): number | null {
  const text = raw.trim().replace(",", ".");
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) {
    const minutes = Number(text);
    if (!Number.isFinite(minutes) || minutes <= 0) return null;
    return Math.round(minutes * 60);
  }
  const pieces = text.split(":");
  if (pieces.length !== 2 && pieces.length !== 3) return null;
  if (!pieces.every((piece) => /^\d+(\.\d+)?$/.test(piece.trim()))) {
    return null;
  }
  const numbers = pieces.map((piece) => Number(piece.trim()));
  const seconds =
    pieces.length === 2
      ? numbers[0] * 60 + numbers[1]
      : numbers[0] * 3600 + numbers[1] * 60 + numbers[2];
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.round(seconds);
}

interface CustomSplitRow {
  index: number;
  /** Desired start/end based on the entered durations (before keyframe snaps). */
  start: number;
  end: number;
  duration: number;
  isLast: boolean;
  error: string | null;
}

interface CustomSplitCheck {
  rows: CustomSplitRow[];
  valid: boolean;
  error: string | null;
}

/**
 * Validate a custom split list. `explicit` holds the editable durations for
 * parts 1..N-1; the final part is always `duration - sum(explicit)`. Every
 * part (including the final remainder) must be at least MIN_PART_SECONDS long
 * and end inside the media duration.
 */
function analyzeCustomSplit(
  duration: number | null,
  explicit: number[],
): CustomSplitCheck {
  const dur =
    duration !== null && Number.isFinite(duration) && duration > 0
      ? duration
      : null;
  const rows: CustomSplitRow[] = [];
  let cursor = 0;
  let firstError: string | null = null;
  for (let index = 0; index < explicit.length; index += 1) {
    const raw = explicit[index];
    const value = Number.isFinite(raw) && raw > 0 ? raw : 0;
    let error: string | null = null;
    if (!(raw > 0)) {
      error = "Enter a positive duration";
    } else if (raw < MIN_PART_SECONDS - 0.05) {
      error = `Minimum part length is ${MIN_PART_SECONDS}s`;
    }
    if (dur !== null && cursor + value > dur + 0.05) {
      error = error ?? `Ends past the media duration (${secondsToClock(dur)})`;
    }
    if (error && firstError === null) firstError = error;
    rows.push({
      index,
      start: cursor,
      end: cursor + value,
      duration: value,
      isLast: false,
      error,
    });
    cursor += value;
  }
  const remainder = dur !== null ? dur - cursor : 0;
  let lastError: string | null = null;
  if (dur !== null && remainder <= 0.05) {
    lastError =
      cursor > dur + 0.05
        ? `Parts end ${secondsToClock(
            cursor - dur,
          )} past the media duration (${secondsToClock(dur)})`
        : "No time left for the final part — reduce a part or remove one";
  } else if (
    dur !== null &&
    dur >= MIN_PART_SECONDS - 0.05 &&
    remainder < MIN_PART_SECONDS - 0.05
  ) {
    lastError = `Final part is only ${formatDurationInput(
      Math.max(0, remainder),
    )} — minimum is ${MIN_PART_SECONDS}s per part`;
  }
  if (lastError && firstError === null) firstError = lastError;
  rows.push({
    index: explicit.length,
    start: cursor,
    end: dur ?? cursor,
    duration: Math.max(0, remainder),
    isLast: true,
    error: lastError,
  });
  return { rows, valid: dur !== null && firstError === null, error: firstError };
}

function initializeCustomDurations(
  duration: number,
  fixedSeconds: number,
): number[] {
  if (!(duration > 0) || !(fixedSeconds > 0)) return [];
  const count = Math.max(
    1,
    Math.ceil(Math.max(0, duration - 0.5) / fixedSeconds),
  );
  let explicitCount = Math.min(
    MAX_CUSTOM_PARTS - 1,
    Math.max(0, count - 1),
  );
  // Fixed-length parts may leave a short tail; fold that tail into the final
  // custom part instead of starting with an invalid split.
  while (
    explicitCount > 0 &&
    duration - explicitCount * fixedSeconds < MIN_PART_SECONDS - 0.05
  ) {
    explicitCount -= 1;
  }
  return Array<number>(explicitCount).fill(Math.round(fixedSeconds));
}

function estimatePartBytes(
  job: Pick<
    Job,
    "channels" | "videoBitrate" | "hasVideo" | "videoCodec" | "fileSize" | "metaDuration"
  >,
  seconds: number,
  videoKept: boolean,
): number {
  const channels = job.channels ?? 2;
  const audioBitrate = channels === 1 ? 96_000 : AAC_KBPS * 1000;
  let bitrate = audioBitrate;
  if (videoKept) {
    let videoBitrate = job.videoBitrate;
    if (
      (videoBitrate === null || videoBitrate <= 0) &&
      job.metaDuration &&
      job.metaDuration > 0 &&
      job.fileSize > 0
    ) {
      // Fall back to the source container bitrate (audio + video) if the
      // demuxer did not expose a video average bitrate.
      videoBitrate = Math.max(
        0,
        (job.fileSize * 8) / job.metaDuration - audioBitrate,
      );
    }
    bitrate += videoBitrate ?? 0;
  }
  return (Math.max(0, seconds) * bitrate) / 8;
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

function loadPartMinutes(): number {
  try {
    const raw = window.localStorage.getItem(PART_MINUTES_KEY);
    const value = raw ? Number(raw) : NaN;
    if (Number.isFinite(value) && value >= 1 && value <= 1440) {
      return Math.round(value);
    }
  } catch {
    /* storage may be blocked */
  }
  return DEFAULT_PART_MINUTES;
}

// The active parts session id lives in localStorage (mirrored to
// sessionStorage, and migrated from older builds that only had the
// sessionStorage key). That keeps the same session across reloads, iOS crash
// auto-reloads, and new tabs — opening another tab no longer wipes saved parts.
// Explicit Remove / Clear finished delete chunks; unreachable old sessions are
// pruned once when the database opens.
const PARTS_SESSION_KEY = "audio-adjuster-parts-session-v1";

function createSessionId(): string {
  return `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function loadPartsSession(): string {
  let existing: string | null = null;
  try {
    existing = window.localStorage.getItem(PARTS_SESSION_KEY);
  } catch {
    /* localStorage may be unavailable */
  }
  if (!existing) {
    try {
      existing = window.sessionStorage.getItem(PARTS_SESSION_KEY);
    } catch {
      /* sessionStorage may be unavailable */
    }
  }
  const id = existing ?? createSessionId();
  try {
    window.localStorage.setItem(PARTS_SESSION_KEY, id);
  } catch {
    /* storage may be blocked */
  }
  try {
    window.sessionStorage.setItem(PARTS_SESSION_KEY, id);
  } catch {
    /* storage may be blocked */
  }
  return id;
}

const PARTS_SESSION_ID = loadPartsSession();

let partsStorageReady: Promise<boolean> | null = null;

/**
 * Finished parts live in IndexedDB (see partStore.ts) instead of being kept
 * alive as object URLs or written to OPFS. IndexedDB is what the main media
 * player uses for its file blobs: unlike OPFS on iPhone, deleting its database
 * actually returns the disk space. The database is reused across reloads,
 * crash auto-reloads and new tabs; stale sessions from older builds are pruned.
 */
function initPartsStorage(): Promise<boolean> {
  if (partsStorageReady) return partsStorageReady;
  partsStorageReady = (async () => {
    const db = await openPartsDb();
    db.close();
    try {
      await pruneOtherSessions(PARTS_SESSION_ID);
    } catch {
      /* pruning old sessions is best-effort */
    }
    return true;
  })().catch(() => false);
  return partsStorageReady;
}

/** Small JSON metadata written to the same IndexedDB as the part chunks. */
function serializeJobs(jobs: Job[]): PersistedSession {
  return {
    version: 2,
    jobs: jobs
      .filter(
        (job) =>
          job.outParts.some((part) => part.stored) ||
          job.customDurations !== null,
      )
      .map((job) => ({
        id: job.id,
        fileName: job.file.name,
        fileSize: job.fileSize,
        fileLastModified: job.fileLastModified,
        metaDuration: job.metaDuration,
        estPcmMb: job.estPcmMb,
        sampleRate: job.sampleRate,
        channels: job.channels,
        hasVideo: job.hasVideo,
        videoCodec: job.videoCodec,
        videoBitrate: job.videoBitrate,
        gain: job.gain,
        status: job.status,
        message: job.message,
        progress: job.progress,
        outParts: job.outParts
          .filter((part) => part.stored)
          .map((part) => ({
            index: part.index,
            count: part.count,
            extension: part.extension,
            size: part.size,
            duration: part.duration,
            keptVideo: part.keptVideo,
          })),
        outGain: job.outGain,
        customDurations: job.customDurations
          ? [...job.customDurations]
          : null,
        plannedParts: job.plannedParts
          ? job.plannedParts.map(({ start, end }) => ({ start, end }))
          : null,
        planNotices: job.planNotices ? [...job.planNotices] : null,
      })),
  };
}

let partsPersistenceQueue: Promise<void> = Promise.resolve();

/**
 * Queue a metadata snapshot write. Progress updates do not trigger this; it is
 * called when parts are added, a part finishes, a job ends, or a job is
 * removed, so an interrupted run still has all previously finished parts
 * recorded on disk.
 */
function persistJobsSnapshot(jobs: Job[]): Promise<void> {
  const state = serializeJobs(jobs);
  partsPersistenceQueue = partsPersistenceQueue
    .then(() => saveSessionState(PARTS_SESSION_ID, state))
    .catch(() => {
      /* storage unavailable — nothing to persist */
    });
  return partsPersistenceQueue;
}

function parsePlannedParts(value: unknown): PlannedPart[] | null {
  if (!Array.isArray(value)) return null;
  const parts: PlannedPart[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as { start?: unknown; end?: unknown };
    if (
      typeof record.start !== "number" ||
      typeof record.end !== "number" ||
      !Number.isFinite(record.start) ||
      !Number.isFinite(record.end)
    ) {
      continue;
    }
    parts.push({ start: record.start, end: record.end });
  }
  return parts.length > 0 ? parts : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseCustomDurations(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const durations: number[] = [];
  for (const item of value.slice(0, MAX_CUSTOM_PARTS - 1)) {
    if (typeof item !== "number" || !Number.isFinite(item) || item <= 0) {
      continue;
    }
    durations.push(item);
  }
  return durations;
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const lines = value.filter((item): item is string => typeof item === "string");
  return lines.length > 0 ? lines : null;
}

function isSplitLocked(job: Job, running: boolean): boolean {
  return (
    running ||
    job.status !== "pending" ||
    job.outParts.length > 0 ||
    job.plannedParts !== null
  );
}

function customPlanPreviewKey(job: Job, videoKeyframes: boolean): string {
  return [
    job.id,
    job.fileSize,
    job.fileLastModified,
    job.metaDuration ?? "",
    job.customDurations ? job.customDurations.join(",") : "",
    videoKeyframes ? "v" : "a",
  ].join("|");
}

/**
 * Rebuild queue rows for stored parts from the metadata snapshot. Only parts
 * whose chunks actually exist are restored; a job with only some of its parts
 * comes back as `partial` so the saved parts stay usable and re-adding the same
 * source file can resume the remaining parts.
 */
async function restoreSessionJobs(raw: unknown): Promise<Job[]> {
  if (!raw || typeof raw !== "object") return [];
  const state = raw as { jobs?: unknown };
  if (!Array.isArray(state.jobs)) return [];
  const restored: Job[] = [];
  for (const item of state.jobs) {
    if (!item || typeof item !== "object") continue;
    const record = item as Partial<PersistedJob>;
    if (typeof record.id !== "string" || typeof record.fileName !== "string") {
      continue;
    }
    if (!Array.isArray(record.outParts)) continue;
    const parts: OutputPart[] = [];
    for (const rawPart of record.outParts as unknown[]) {
      if (!rawPart || typeof rawPart !== "object") continue;
      const part = rawPart as Partial<PersistedPart>;
      if (
        typeof part.index !== "number" ||
        !Number.isInteger(part.index) ||
        part.index < 0 ||
        typeof part.extension !== "string" ||
        typeof part.size !== "number" ||
        typeof part.duration !== "number" ||
        typeof part.count !== "number" ||
        typeof part.keptVideo !== "boolean"
      ) {
        continue;
      }
      try {
        if (!(await hasPartChunks(PARTS_SESSION_ID, record.id, part.index))) {
          continue;
        }
      } catch {
        continue;
      }
      parts.push({
        url: null,
        stored: true,
        size: part.size,
        duration: part.duration,
        extension: part.extension,
        keptVideo: part.keptVideo,
        index: part.index,
        count: part.count,
      });
    }
    const customDurations = parseCustomDurations(record.customDurations);
    const fileLastModified = numberOrNull(record.fileLastModified) ?? 0;
    if (parts.length === 0) {
      // Keep saved split drafts (no encoded chunks yet) across a reload too;
      // the source file is re-attached when the user picks it again.
      if (customDurations === null) continue;
      restored.push({
        id: record.id,
        file: new File([], record.fileName, { lastModified: fileLastModified }),
        fileAttached: false,
        fileSize: numberOrNull(record.fileSize) ?? 0,
        fileLastModified,
        metaDuration: numberOrNull(record.metaDuration),
        estPcmMb: numberOrNull(record.estPcmMb),
        sampleRate: numberOrNull(record.sampleRate),
        channels: numberOrNull(record.channels),
        hasVideo: Boolean(record.hasVideo),
        videoCodec:
          typeof record.videoCodec === "string" ? record.videoCodec : null,
        videoBitrate: numberOrNull(record.videoBitrate),
        gain: numberOrNull(record.gain) ?? 1,
        status: "pending",
        message:
          "Split draft saved — re-add the original source file to process it.",
        progress: 0,
        outParts: [],
        outGain: null,
        customDurations,
        plannedParts: null,
        planNotices: null,
      });
      continue;
    }
    parts.sort((a, b) => a.index - b.index);
    const plannedParts = parsePlannedParts(record.plannedParts);
    const expectedCount =
      plannedParts?.length ??
      Math.max(...parts.map((part) => part.count), parts.length);
    const complete =
      record.status === "done" &&
      expectedCount > 0 &&
      parts.length >= expectedCount;
    const status: JobStatus = complete ? "done" : "partial";
    const saved = parts.length;
    const message = complete
      ? record.message ?? `Done — ${saved} part${saved === 1 ? "" : "s"} on device`
      : `Interrupted after part ${saved}${
          expectedCount > 0 ? `/${expectedCount}` : ""
        } — ${saved} saved part${
          saved === 1 ? "" : "s"
        } still on device. Re-add the same file to finish the rest.`;
    restored.push({
      id: record.id,
      // The source File cannot survive a reload without copying the whole
      // file; this placeholder keeps the name until the user re-adds it.
      file: new File([], record.fileName, { lastModified: fileLastModified }),
      fileAttached: false,
      fileSize: numberOrNull(record.fileSize) ?? 0,
      fileLastModified,
      metaDuration: numberOrNull(record.metaDuration),
      estPcmMb: numberOrNull(record.estPcmMb),
      sampleRate: numberOrNull(record.sampleRate),
      channels: numberOrNull(record.channels),
      hasVideo: Boolean(record.hasVideo),
      videoCodec:
        typeof record.videoCodec === "string" ? record.videoCodec : null,
      videoBitrate: numberOrNull(record.videoBitrate),
      gain: numberOrNull(record.gain) ?? 1,
      status,
      message,
      progress: complete ? 1 : numberOrNull(record.progress) ?? 0,
      outParts: parts,
      outGain: numberOrNull(record.outGain),
      customDurations,
      plannedParts,
      planNotices: parseStringArray(record.planNotices),
    });
  }
  return restored;
}

async function storePartOnDevice(
  jobId: string,
  part: { index: number; extension: string },
  bytes: Uint8Array,
): Promise<boolean> {
  if (!(await initPartsStorage())) return false;
  try {
    const writer = new IndexedPartWriter(PARTS_SESSION_ID, jobId, part.index);
    await writer.write(0, bytes);
    await writer.finish();
    return true;
  } catch {
    return false;
  }
}

interface StoredPartWriter {
  target: StreamTarget;
  /** Resolves once the part is committed, with its final byte length. */
  finish: () => Promise<number>;
  abort: () => Promise<void>;
}

/**
 * Stream a part straight into IndexedDB in 4 MB chunks instead of muxing it
 * into a RAM buffer first. The buffer target used to hold the whole finished
 * part (60-90 MB per hour of video) and hand a second copy to storage; on
 * iPhone that per-part spike is what pushed later runs in the same page
 * session into lag and crashes. With a stream target the muxer writes in small
 * chunks, so only a few MB are ever alive.
 */
async function openStoredPartWriter(
  jobId: string,
  part: { index: number; extension: string },
): Promise<StoredPartWriter | null> {
  if (!(await initPartsStorage())) return null;
  try {
    const probe = await openPartsDb();
    probe.close();
  } catch {
    return null;
  }
  const writer = new IndexedPartWriter(PARTS_SESSION_ID, jobId, part.index);
  const target = new StreamTarget(
    new WritableStream<StreamTargetChunk>({
      write: (chunk) => writer.write(chunk.position, chunk.data as Uint8Array),
      abort: () => writer.abort(),
    }),
    { chunked: true, chunkSize: PARTS_CHUNK_BYTES },
  );
  return {
    target,
    finish: () => writer.finish(),
    abort: async () => {
      try {
        await writer.abort();
      } catch {
        /* nothing was stored */
      }
    },
  };
}

/**
 * Rebuild one stored part as a composite Blob of its IndexedDB chunk Blobs.
 * No byte copies and no File wrapper: WebKit keeps the chunks as files and
 * only the composition is held in memory.
 */
async function readStoredPart(
  jobId: string,
  part: { index: number; extension: string; size: number },
): Promise<Blob | null> {
  try {
    const type = part.extension === "mp4" ? "video/mp4" : "audio/mp4";
    return await readPartBlob(
      PARTS_SESSION_ID,
      jobId,
      part.index,
      type,
      part.size,
    );
  } catch {
    return null;
  }
}

async function deleteStoredJob(jobId: string): Promise<void> {
  if (!(await initPartsStorage())) return;
  try {
    await deleteJobChunks(PARTS_SESSION_ID, jobId);
  } catch {
    /* already gone */
  }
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
  videoBitrate: number | null;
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
    let sampleRate: number | null = null;
    let channels: number | null = null;
    let videoBitrate: number | null = null;
    if (videoTrack) {
      try {
        const bitrate = await videoTrack.getAverageBitrate();
        if (bitrate && bitrate > 0) videoBitrate = bitrate;
      } catch {
        /* fall back to container bitrate for size estimates */
      }
    }
    if (audioTrack) {
      try {
        sampleRate = await audioTrack.getSampleRate();
      } catch {
        /* container may omit the rate */
      }
      try {
        channels = await audioTrack.getNumberOfChannels();
      } catch {
        /* container may omit the channel count */
      }
    }
    return {
      duration,
      hasVideo: Boolean(videoTrack),
      hasAudio: Boolean(audioTrack),
      videoCodec: videoTrack ? await videoTrack.getCodec() : null,
      videoBitrate,
      sampleRate,
      channels,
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

interface PlanOptions {
  duration: number;
  videoTrack: InputVideoTrack | null;
  /** Fixed part length in seconds (global mode). Ignored for custom splits. */
  targetSeconds?: number;
  /** Explicit custom durations for parts 1..N-1; final part is remainder. */
  customDurations?: number[] | null;
}

interface PlanResult {
  parts: PlannedPart[];
  notices: string[];
}

const PLAN_EPS = 0.05;

function snapNotice(label: string, target: number, candidate: number): string {
  const delta = candidate - target;
  const sign = delta > 0 ? "+" : "-";
  return `${label} ${secondsToClock(target)} snapped to keyframe ${secondsToClock(
    candidate,
  )} (${sign}${Math.abs(delta).toFixed(1)}s)`;
}

/**
 * Find the usable video keyframe closest to `target` within [lower, upper].
 * "Usable" means it keeps every part (including the final remainder) at least
 * MIN_PART_SECONDS long. Both directions are checked, so a boundary can snap
 * forwards or backwards, whichever keyframe is nearer. If the keyframe at or
 * before target is in the protected tail, step backwards; if it is before the
 * minimum part length, step forwards.
 */
async function findNearestUsableKeyframe(
  sink: EncodedPacketSink,
  target: number,
  lower: number,
  upper: number,
): Promise<number | null> {
  const usable = (time: number) =>
    time >= lower - PLAN_EPS && time <= upper + PLAN_EPS;

  let prev: EncodedPacket | null = await sink.getKeyPacket(target, {
    metadataOnly: true,
  });
  if (!prev) {
    // Target lies before the first keyframe: walk forward to the first usable
    // keyframe (there is nothing on the earlier side).
    let candidate: EncodedPacket | null = await sink.getFirstKeyPacket({
      metadataOnly: true,
    });
    while (candidate && candidate.timestamp < lower - PLAN_EPS) {
      candidate = await sink.getNextKeyPacket(candidate, {
        metadataOnly: true,
      });
    }
    return candidate && usable(candidate.timestamp)
      ? candidate.timestamp
      : null;
  }

  // When target lies in the final protected tail, getKeyPacket may return a
  // keyframe beyond `upper`; step backwards until we reach the allowed range.
  while (prev && prev.timestamp > upper + PLAN_EPS) {
    const earlier: number = prev.timestamp - 0.001;
    if (!(earlier > 0)) {
      prev = null;
      break;
    }
    prev = await sink.getKeyPacket(earlier, { metadataOnly: true });
  }
  if (!prev) return null;

  const before =
    prev.timestamp >= lower - PLAN_EPS ? prev.timestamp : null;

  // Nearest keyframe after the one at/before target. If prev is earlier than
  // the minimum part length, skip forward keyframes that are also too early.
  let next: EncodedPacket | null = await sink.getNextKeyPacket(prev, {
    metadataOnly: true,
  });
  while (
    prev.timestamp < lower - PLAN_EPS &&
    next &&
    next.timestamp < lower - PLAN_EPS
  ) {
    next = await sink.getNextKeyPacket(next, { metadataOnly: true });
  }
  const after = next && usable(next.timestamp) ? next.timestamp : null;

  if (before === null) return after;
  if (after === null) return before;
  // A tie snaps backwards (to the keyframe at/before the requested time).
  return Math.abs(after - target) < Math.abs(before - target) ? after : before;
}

/**
 * Split the input into output parts. Audio-only files use exact boundaries;
 * video files use keyframes so every copied video packet can be decoded from
 * the start of its part. Custom splits use their explicit durations (no 96 MB
 * automatic cap — the UI warns instead). Parts bound the compressed output
 * blob, not the decoder: audio streaming keeps decoded memory flat inside
 * every part.
 */
async function planParts(options: PlanOptions): Promise<PlanResult> {
  const { duration, videoTrack } = options;
  if (!(duration > 0)) {
    return { parts: [{ start: 0, end: 0 }], notices: [] };
  }
  const boundaries = [0];
  const notices: string[] = [];
  const sink = videoTrack ? new EncodedPacketSink(videoTrack) : null;
  const custom = options.customDurations ?? null;

  if (custom !== null) {
    let cursor = 0;
    for (let index = 0; index < custom.length; index += 1) {
      const raw = custom[index];
      const requested = Number.isFinite(raw) && raw > 0 ? raw : 0;
      if (!(requested > 0)) {
        notices.push(`Part ${index + 1} has no valid duration — skipped`);
        continue;
      }
      const target = cursor + requested;
      if (target >= duration - PLAN_EPS) {
        if (target > duration + PLAN_EPS) {
          notices.push(
            `Part ${index + 1} end ${secondsToClock(
              target,
            )} is past the media duration ${secondsToClock(
              duration,
            )} — clamped to ${secondsToClock(
              duration,
            )} (remaining media stays the final part)`,
          );
        } else {
          notices.push(
            `Part ${index + 1} reaches the end at ${secondsToClock(
              target,
            )} — no final part remains, merged into the previous part`,
          );
        }
        break;
      }
      if (sink) {
        const candidate = await findNearestUsableKeyframe(
          sink,
          target,
          cursor + MIN_PART_SECONDS,
          duration - MIN_PART_SECONDS,
        );
        if (candidate === null) {
          notices.push(
            `Part ${index + 1} split ${secondsToClock(
              target,
            )} skipped — no usable keyframe at least ${MIN_PART_SECONDS}s after ${secondsToClock(
              cursor,
            )} that leaves a final part of at least ${MIN_PART_SECONDS}s`,
          );
          break;
        }
        if (Math.abs(candidate - target) > PLAN_EPS) {
          notices.push(snapNotice(`Part ${index + 1} split`, target, candidate));
        }
        boundaries.push(candidate);
        cursor = candidate;
      } else {
        if (requested < MIN_PART_SECONDS - PLAN_EPS) {
          notices.push(
            `Part ${index + 1} duration ${secondsToClock(
              requested,
            )} skipped — minimum part length is ${MIN_PART_SECONDS}s`,
          );
          continue;
        }
        if (duration - target < MIN_PART_SECONDS - PLAN_EPS) {
          notices.push(
            `Part ${index + 1} split ${secondsToClock(
              target,
            )} skipped — the final part would be shorter than ${MIN_PART_SECONDS}s`,
          );
          break;
        }
        boundaries.push(target);
        cursor = target;
      }
    }
    const last = boundaries[boundaries.length - 1];
    if (duration - last > PLAN_EPS) boundaries.push(duration);
    else boundaries[boundaries.length - 1] = duration;
  } else {
    const requested = Math.max(1, options.targetSeconds ?? 3600);
    if (videoTrack && sink) {
      // Parts are bounded by both time and compressed bytes. A high-bitrate
      // video would otherwise produce a multi-gigabyte single part, which the
      // mux target cannot hold on a phone. Custom splits skip this cap and
      // only show an estimated-size warning in the UI.
      let maxPartSeconds = requested;
      try {
        const videoBitrate = await videoTrack.getAverageBitrate();
        if (videoBitrate && videoBitrate > 0) {
          const bytesPerSecond =
            videoBitrate / 8 + (AAC_KBPS * 1000) / 8;
          maxPartSeconds = Math.min(
            requested,
            Math.max(MIN_PART_SECONDS, TARGET_PART_BYTES / bytesPerSecond),
          );
        }
      } catch {
        /* no bitrate metadata — fall back to the duration cap */
      }

      let cursor = 0;
      while (cursor + maxPartSeconds < duration - 1) {
        const target = cursor + maxPartSeconds;
        const candidate = await findNearestUsableKeyframe(
          sink,
          target,
          cursor + MIN_PART_SECONDS,
          duration - 0.5,
        );
        if (candidate === null || candidate >= duration - 0.5) break;
        boundaries.push(candidate);
        cursor = candidate;
      }
    } else {
      // No video to keep: arbitrary audio boundaries are fine, so the chosen
      // part length is exact.
      for (
        let boundary = requested;
        boundary < duration - 0.5;
        boundary += requested
      ) {
        boundaries.push(boundary);
      }
    }
    boundaries.push(duration);
  }

  return {
    parts: boundaries.slice(0, -1).map((start, index) => ({
      start,
      end: boundaries[index + 1],
    })),
    notices,
  };
}

/**
 * Compute a preview of keyframe snapping for a pending custom-split video job
 * without touching persisted storage. Audio-only/track-dropped jobs resolve
 * exactly without opening the file.
 */
async function previewCustomPlan(
  file: File,
  duration: number,
  customDurations: number[],
  useVideoKeyframes: boolean,
): Promise<PlanResult> {
  if (!useVideoKeyframes) {
    return planParts({ duration, videoTrack: null, customDurations });
  }
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });
  try {
    if (!(await input.canRead())) {
      return planParts({ duration, videoTrack: null, customDurations });
    }
    let videoTrack: InputVideoTrack | null = null;
    try {
      videoTrack = await input.getPrimaryVideoTrack();
    } catch {
      videoTrack = null;
    }
    return await planParts({
      duration,
      videoTrack,
      customDurations,
    });
  } finally {
    input.dispose();
  }
}

function validSavedPlan(
  plan: PlannedPart[] | null,
  duration: number,
): plan is PlannedPart[] {
  if (!plan || plan.length === 0) return false;
  let cursor = 0;
  for (const part of plan) {
    if (
      !Number.isFinite(part.start) ||
      !Number.isFinite(part.end) ||
      part.end <= part.start + 0.1
    ) {
      return false;
    }
    if (Math.abs(part.start - cursor) > 1) return false;
    cursor = part.end;
  }
  return Math.abs(cursor - duration) <= 2;
}

export default function AudioAdjusterTool() {
  const jobsRef = useRef<Job[]>([]);
  const outputUrlsRef = useRef<Set<string>>(new Set());
  const previewUrlRef = useRef<string | null>(null);
  const previewMediaRef = useRef<HTMLMediaElement | null>(null);
  const downloadUrlRef = useRef<string | null>(null);
  const decodeContextRef = useRef<OfflineAudioContext | null>(null);
  const wakeLockRef = useRef<WakeLock | null>(null);
  const gainRef = useRef(1);
  const formatRef = useRef<OutputFormat>("aac");
  const keepVideoRef = useRef(true);
  const partMinutesRef = useRef<number>(loadPartMinutes());
  // Once the worker path fails during setup, keep this mount on the in-page
  // path instead of retrying a broken worker for every part.
  const workerPathUnavailableRef = useRef(false);

  const [jobs, setJobsState] = useState<Job[]>([]);
  const [gain, setGain] = useState(1);
  const [format, setFormat] = useState<OutputFormat>("aac");
  const [keepVideo, setKeepVideo] = useState(true);
  const [partMinutes, setPartMinutes] = useState<number>(() =>
    loadPartMinutes(),
  );
  const [partDraft, setPartDraft] = useState<string>(() =>
    String(loadPartMinutes()),
  );
  const [storageAvailable, setStorageAvailable] = useState<boolean | null>(
    null,
  );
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
  const [editorJobId, setEditorJobId] = useState<string | null>(null);
  const editorRef = useRef<VisualSplitEditorHandle | null>(null);

  const closeVisualEditor = () => {
    editorRef.current?.shutdown();
    setEditorJobId(null);
  };

  const shutdownVisualEditor = () => {
    editorRef.current?.shutdown();
  };
  const [logs, setLogs] = useState<string[]>(() => loadPersistedLogs());
  // In-progress text for the per-part mm:ss boxes, keyed by job id. Edits are
  // committed on blur/Enter (and saved to device storage immediately).
  const [durationDrafts, setDurationDrafts] = useState<Record<string, string[]>>(
    {},
  );
  const [splitHints, setSplitHints] = useState<Record<string, string>>({});
  const [planPreviews, setPlanPreviews] = useState<Record<string, PlanPreview>>(
    {},
  );
  const planPreviewRequestedRef = useRef<Record<string, string>>({});

  const log = (message: string) => {
    const line = `[${new Date().toLocaleTimeString()}] ${message}`;
    setLogs((prev) => {
      const next = [...prev.slice(-(MAX_LOGS - 1)), line];
      savePersistedLogs(next);
      return next;
    });
  };

  const clearLogs = () => {
    savePersistedLogs([]);
    setLogs([]);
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
    let alive = true;
    // A reload (or a new tab sharing the same localStorage session id)
    // reopens the parts database and restores stored parts, split drafts, and
    // partial jobs. A tab switch inside the app does not reload, so parts
    // survive it too.
    void initPartsStorage().then(async (ok) => {
      if (!alive) return;
      setStorageAvailable(ok);
      if (!ok) return;
      try {
        const raw = await loadSessionState(PARTS_SESSION_ID);
        if (!alive) return;
        const restored = await restoreSessionJobs(raw);
        if (!alive) return;
        // Remove any chunks left behind by a part that was still being written
        // when the page crashed; only completed parts listed in metadata stay.
        const keep: Record<string, number[]> = {};
        for (const job of restored) {
          keep[job.id] = job.outParts.map((part) => part.index);
        }
        try {
          await pruneSessionChunks(PARTS_SESSION_ID, keep);
        } catch {
          /* cleanup is best-effort */
        }
        if (!alive || restored.length === 0) return;
        const currentIds = new Set(jobsRef.current.map((job) => job.id));
        const fresh = restored.filter((job) => !currentIds.has(job.id));
        if (fresh.length === 0) return;
        commit([...fresh, ...jobsRef.current]);
        const doneCount = fresh.filter((job) => job.status === "done").length;
        const partialCount = fresh.length - doneCount;
        const savedParts = fresh.reduce(
          (sum, job) => sum + job.outParts.length,
          0,
        );
        log(
          `restored ${fresh.length} export${
            fresh.length === 1 ? "" : "s"
          } from device storage (${doneCount} finished, ${partialCount} interrupted, ${savedParts} saved part${
            savedParts === 1 ? "" : "s"
          }) — saved parts stay previewable and downloadable; re-add a source file to resume an interrupted export.`,
        );
      } catch {
        /* metadata missing or unreadable — nothing to restore */
      }
    });
    return () => {
      alive = false;
      outputUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      outputUrlsRef.current.clear();
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
      if (downloadUrlRef.current) {
        URL.revokeObjectURL(downloadUrlRef.current);
        downloadUrlRef.current = null;
      }
      void wakeLockRef.current?.release();
    };
  }, []);

  // Preview keyframe snapping for pending custom-split video jobs. A cache key
  // prevents recomputing while the same queue still has progress updates; a
  // short debounce keeps timeline drags from opening the video index on every
  // second step.
  useEffect(() => {
    const timers: number[] = [];
    for (const job of jobs) {
      if (
        job.status !== "pending" ||
        !job.fileAttached ||
        job.customDurations === null ||
        job.metaDuration === null ||
        !(job.metaDuration > 0)
      ) {
        continue;
      }
      if (!analyzeCustomSplit(job.metaDuration, job.customDurations).valid) {
        continue;
      }
      const videoKeyframes =
        format === "aac" &&
        keepVideo &&
        job.hasVideo &&
        isKeepableVideoCodec(job.videoCodec);
      const key = customPlanPreviewKey(job, videoKeyframes);
      if (planPreviewRequestedRef.current[job.id] === key) continue;
      const custom = [...job.customDurations];
      const duration = job.metaDuration;
      const requestKey = key;
      const start = () => {
        planPreviewRequestedRef.current[job.id] = requestKey;
        if (videoKeyframes) {
          setPlanPreviews((prev) => ({
            ...prev,
            [job.id]: { key: requestKey, parts: [], notices: [], loading: true },
          }));
          void previewCustomPlan(job.file, duration, custom, true)
            .then((result) => {
              if (planPreviewRequestedRef.current[job.id] !== requestKey) {
                return;
              }
              setPlanPreviews((prev) => ({
                ...prev,
                [job.id]: {
                  key: requestKey,
                  parts: result.parts,
                  notices: result.notices,
                },
              }));
            })
            .catch((error) => {
              if (planPreviewRequestedRef.current[job.id] !== requestKey) {
                return;
              }
              setPlanPreviews((prev) => ({
                ...prev,
                [job.id]: {
                  key: requestKey,
                  parts: [],
                  notices: [],
                  error: `Could not preview keyframe snapping: ${String(error)}`,
                },
              }));
            });
        } else {
          void planParts({ duration, videoTrack: null, customDurations: custom })
            .then((result) => {
              if (planPreviewRequestedRef.current[job.id] !== requestKey) {
                return;
              }
              setPlanPreviews((prev) => ({
                ...prev,
                [job.id]: {
                  key: requestKey,
                  parts: result.parts,
                  notices: result.notices,
                },
              }));
            })
            .catch(() => {
              /* audio-only preview cannot fail in practice */
            });
        }
      };
      if (videoKeyframes) {
        timers.push(window.setTimeout(start, 180));
      } else {
        start();
      }
    }
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [jobs, format, keepVideo]);

  // A running queue must not keep the original-source preview player mounted.
  useEffect(() => {
    if (running) {
      editorRef.current?.shutdown();
      setEditorJobId(null);
    }
  }, [running]);

  const addFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const incoming = Array.from(fileList);
    log(`queued ${incoming.length} file(s)`);

    for (const file of incoming) {
      // Re-adding the source file that belongs to an interrupted export or a
      // saved split draft reattaches it so pressing Process queue resumes at
      // the next unfinished part instead of overwriting saved work.
      const resumable = jobsRef.current.find(
        (job) =>
          !job.fileAttached &&
          (job.status === "partial" || job.status === "pending") &&
          job.file.name === file.name &&
          job.fileSize === file.size &&
          job.fileLastModified === file.lastModified,
      );
      if (resumable) {
        const saved = resumable.outParts.length;
        const hasStored = resumable.outParts.some((part) => part.stored);
        log(
          hasStored
            ? `${file.name}: reattached the file to the interrupted export — ${saved} saved part${
                saved === 1 ? "" : "s"
              } kept on device, press Process queue to continue`
            : `${file.name}: reattached the source file to the saved split draft — press Process queue to encode it`,
        );
        patch(resumable.id, {
          file,
          fileAttached: true,
          status: "pending",
          message: hasStored
            ? `Ready to resume — ${saved} saved part${
                saved === 1 ? "" : "s"
              } on device (gain ${Math.round(resumable.gain * 100)}%)`
            : `Ready — source file re-added; saved split settings kept (gain ${Math.round(
                resumable.gain * 100,
              )}%)`,
        });
        persistJobsSnapshot(jobsRef.current);
        continue;
      }
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const job: Job = {
        id,
        file,
        fileAttached: true,
        fileSize: file.size,
        fileLastModified: file.lastModified,
        metaDuration: null,
        estPcmMb: null,
        sampleRate: null,
        channels: null,
        hasVideo: false,
        videoCodec: null,
        videoBitrate: null,
        gain: gainRef.current,
        status: "pending",
        message: "Reading metadata…",
        progress: 0,
        outParts: [],
        outGain: null,
        customDurations: null,
        plannedParts: null,
        planNotices: null,
      };
      commit([...jobsRef.current, job]);

      try {
        const info = await probeMedia(file);
        const est = estimatePcmMb(info.duration, info.channels);
        // The AAC path streams audio in small blocks, so whole-file decoded
        // size is no longer a reason to skip. MP3 and the whole-file fallback
        // still decode everything at once and keep the guard.
        const wholeFileDecode = formatRef.current === "mp3";
        const tooBig = wholeFileDecode && est > maxDecodedMb;
        patch(id, {
          metaDuration: info.duration,
          estPcmMb: est,
          sampleRate: info.sampleRate,
          channels: info.channels,
          hasVideo: info.hasVideo,
          videoCodec: info.videoCodec,
          videoBitrate: info.videoBitrate,
          status: info.hasAudio ? (tooBig ? "skipped" : "pending") : "error",
          message: !info.hasAudio
            ? "No audio track — nothing to adjust."
            : tooBig
              ? `Skipped — ~${est.toFixed(
                  0,
                )} MB decoded exceeds the ${maxDecodedMb} MB (~${minutesForLimit(
                  maxDecodedMb,
                  info.channels,
                )} min at ${info.channels ?? 2} ch) whole-file decode limit.`
              : "Ready",
        });
        const latest = jobsRef.current.find((item) => item.id === id);
        if (latest && latest.customDurations !== null) {
          persistJobsSnapshot(jobsRef.current);
        }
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

  const processJobWholeFile = async (
    job: Job,
    appliedGain: number,
    fallbackNote?: string,
  ) => {
    const decodeStarted = performance.now();

    if (job.estPcmMb !== null && job.estPcmMb > maxDecodedMb) {
      const message = `Skipped — whole-file decode needs ~${job.estPcmMb.toFixed(
        0,
      )} MB, above the ${maxDecodedMb} MB limit.`;
      patch(job.id, { status: "skipped", message });
      log(`${job.file.name}: ${message}`);
      return;
    }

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

    // Apply the gain once, before the encoder. Clamping to [-1, 1] keeps
    // boosted peaks from overflowing the encoder.
    applyGainInPlace(buffer, appliedGain);

    patch(job.id, {
      status: "encoding",
      message: `Encoding MP3 (${MP3_KBPS} kbps)…`,
      progress: 0,
    });
    const encodeStarted = performance.now();
    try {
      const onProgress = (fraction: number) =>
        patch(job.id, { progress: fraction });
      const blob = await encodeMp3(buffer, onProgress);
      const encodeMs = Math.round(performance.now() - encodeStarted);
      const url = URL.createObjectURL(blob);
      outputUrlsRef.current.add(url);
      const note = fallbackNote ?? "MP3 audio only";
      patch(job.id, {
        status: "done",
        message: `Done — ${bytesToMb(blob.size)} in ${encodeMs}ms (${note})`,
        progress: 1,
        outParts: [
          {
            url,
            stored: false,
            size: blob.size,
            duration: buffer.duration,
            extension: "mp3",
            keptVideo: false,
            index: 0,
            count: 1,
          },
        ],
        outGain: appliedGain,
      });
      releasePreviewUrl();
      setPreview({
        url,
        name: job.file.name,
        gain: appliedGain,
        keptVideo: false,
        jobId: job.id,
        partIndex: 0,
      });
      log(
        `${job.file.name}: .mp3 ready in ${encodeMs}ms — ${bytesToMb(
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

  interface ProcessPlanSnapshot {
    customDurations: number[] | null;
    targetSeconds: number;
    partMinutes: number;
  }

  const processJob = async (job: Job, planSnapshot: ProcessPlanSnapshot) => {
    const appliedGain = job.gain;
    let storedCount = 0;
    // The part that was being encoded when an error was thrown, for logs and
    // the retry message. Empty before the first part starts.
    let activePartLabel = "";
    const hasStoredParts = () =>
      job.outParts.some((part) => part.stored) || storedCount > 0;

    const clearPersistedParts = async () => {
      if (!hasStoredParts()) return;
      try {
        await deleteStoredJob(job.id);
      } catch {
        /* no stored chunks to remove */
      }
      storedCount = 0;
      patch(job.id, {
        outParts: [],
        outGain: null,
        plannedParts: null,
        planNotices: null,
      });
      await persistJobsSnapshot(jobsRef.current);
    };

    if (formatRef.current === "mp3") {
      await clearPersistedParts();
      await processJobWholeFile(job, appliedGain);
      return;
    }

    const wantsVideo = keepVideoRef.current && job.hasVideo;
    const keepableVideo = wantsVideo && isKeepableVideoCodec(job.videoCodec);

    if (typeof AudioEncoder === "undefined") {
      log(`${job.file.name}: AudioEncoder unavailable — using MP3`);
      await clearPersistedParts();
      await processJobWholeFile(job, appliedGain, "MP3 fallback");
      return;
    }

    patch(job.id, {
      status: "decoding",
      message: "Opening media…",
      progress: 0,
    });
    const started = performance.now();
    const input = new Input({
      formats: ALL_FORMATS,
      source: new BlobSource(job.file),
    });
    const createdUrls: string[] = [];
    let storedBytes = 0;
    // Tracks opened in the page itself. The worker parses its own copy of the
    // file, so the page's index is dropped before the part loop (for a
    // multi-hour file it is tens of MB of sample tables) and reopened lazily
    // only if the in-page fallback actually runs.
    let pageInput: Input | null = input;
    let pageAudioTrack: InputAudioTrack | null = null;
    let pageVideoTrack: InputVideoTrack | null = null;

    const closePageTracks = () => {
      pageAudioTrack = null;
      pageVideoTrack = null;
      const current = pageInput;
      pageInput = null;
      if (current) {
        try {
          current.dispose();
        } catch {
          /* already disposed */
        }
      }
    };

    const openPageTracks = async (): Promise<{
      audioTrack: InputAudioTrack;
      videoTrack: InputVideoTrack | null;
    }> => {
      if (pageInput && pageAudioTrack) {
        return { audioTrack: pageAudioTrack, videoTrack: pageVideoTrack };
      }
      closePageTracks();
      const reopened = new Input({
        formats: ALL_FORMATS,
        source: new BlobSource(job.file),
      });
      try {
        if (!(await reopened.canRead())) {
          throw new Error("unsupported container");
        }
        const audio = await reopened.getPrimaryAudioTrack();
        if (!audio) throw new Error("no audio track");
        pageInput = reopened;
        pageAudioTrack = audio;
        pageVideoTrack = keepableVideo
          ? await reopened.getPrimaryVideoTrack()
          : null;
        return { audioTrack: audio, videoTrack: pageVideoTrack };
      } catch (error) {
        try {
          reopened.dispose();
        } catch {
          /* already disposed */
        }
        throw error;
      }
    };

    try {
      if (!(await input.canRead())) {
        throw new Error("unsupported container");
      }
      const audioTrack = await input.getPrimaryAudioTrack();
      if (!audioTrack) throw new Error("no audio track");
      pageAudioTrack = audioTrack;

      // Read the real track properties rather than trusting the add-time
      // probe: a container can omit them, and the encoder transform must know
      // the true source channel count to remix correctly.
      let sourceChannels = job.channels ?? 2;
      let sourceRate = job.sampleRate ?? 44100;
      try {
        sourceChannels = await audioTrack.getNumberOfChannels();
      } catch {
        /* keep the probe value */
      }
      try {
        sourceRate = await audioTrack.getSampleRate();
      } catch {
        /* keep the probe value */
      }
      const channels = Math.min(2, Math.max(1, sourceChannels));
      const sampleRate = Math.min(48000, Math.max(8000, sourceRate));
      const bitrate = channels === 1 ? 96_000 : AAC_KBPS * 1000;

      try {
        const support = await AudioEncoder.isConfigSupported({
          codec: "mp4a.40.2",
          sampleRate,
          numberOfChannels: channels,
          bitrate,
        });
        if (!support.supported) {
          throw new Error("AAC-LC encoding is not supported here");
        }
      } catch (error) {
        log(
          `${job.file.name}: AAC unavailable (${String(
            error,
          )}) — using MP3 fallback`,
        );
        await clearPersistedParts();
        await processJobWholeFile(job, appliedGain, "MP3 fallback");
        return;
      }

      const videoTrack = keepableVideo
        ? await input.getPrimaryVideoTrack()
        : null;
      pageVideoTrack = videoTrack;
      let videoCodec: VideoCodec | null = null;
      let decoderConfig: VideoDecoderConfig | null = null;
      let rotation: 0 | 90 | 180 | 270 = 0;
      if (videoTrack) {
        const codec = await videoTrack.getCodec();
        decoderConfig = await videoTrack.getDecoderConfig();
        rotation = await videoTrack.getRotation();
        if (codec && decoderConfig) {
          videoCodec = codec as VideoCodec;
        } else {
          log(
            `${job.file.name}: video codec ${
              codec ?? "unknown"
            } can't be copied — exporting audio only`,
          );
        }
      }

      const containerDuration =
        job.metaDuration ?? (await input.computeDuration());
      let audioDuration = 0;
      try {
        audioDuration = await audioTrack.computeDuration();
      } catch {
        /* fall back to the container duration */
      }
      const duration = Math.max(containerDuration, audioDuration);
      if (!(duration > 0)) throw new Error("no media duration");

      const existingStored = job.outParts.filter((part) => part.stored);
      const expectedExtension = videoCodec ? "mp4" : "m4a";
      const savedPlan = job.plannedParts;
      const settingsMatchStored =
        existingStored.length > 0 &&
        (job.outGain === null ||
          Math.abs(job.outGain - appliedGain) < 1e-9) &&
        existingStored.every(
          (part) =>
            part.extension === expectedExtension &&
            part.keptVideo === Boolean(videoCodec) &&
            part.index >= 0 &&
            part.count === (savedPlan ? savedPlan.length : part.count),
        );
      const reuseSavedPlan =
        settingsMatchStored &&
        validSavedPlan(savedPlan, duration) &&
        existingStored.every(
          (part) => part.index >= 0 && part.index < savedPlan.length,
        );

      let parts: PlannedPart[];
      let planNotices: string[];
      if (reuseSavedPlan) {
        // A resumed export continues from its frozen saved plan, regardless of
        // later global/custom split edits. Changing the split requires
        // removing the stored parts first.
        parts = savedPlan.map(({ start, end }) => ({ start, end }));
        planNotices = job.planNotices ? [...job.planNotices] : [];
        log(
          `${job.file.name}: resuming with the saved split plan (${parts.length} part${
            parts.length === 1 ? "" : "s"
          }${
            job.customDurations !== null ? ", custom split locked" : ""
          })`,
        );
      } else {
        if (existingStored.length > 0) {
          log(
            `${job.file.name}: saved parts don't match the current split, settings or gain — discarding them and starting fresh`,
          );
          await deleteStoredJob(job.id);
          patch(job.id, { outParts: [], outGain: null });
          persistJobsSnapshot(jobsRef.current);
        }
        const planned = await planParts({
          duration,
          videoTrack: videoCodec ? videoTrack : null,
          targetSeconds: planSnapshot.targetSeconds,
          customDurations: planSnapshot.customDurations,
        });
        parts = planned.parts;
        planNotices = planned.notices;
      }
      log(
        `${job.file.name}: streaming ${parts.length} part${
          parts.length === 1 ? "" : "s"
        }${
          planSnapshot.customDurations !== null && !reuseSavedPlan
            ? " (custom split)"
            : ""
        }${videoCodec ? " (video split at keyframes)" : ""}`,
      );
      planNotices.forEach((notice) => log(`${job.file.name}: ${notice}`));
      // Everything the page needs from the demuxer is now known (tracks,
      // codec config, duration, keyframe boundaries). Drop the page's parsed
      // sample tables before the part loop so only the worker holds an index;
      // the fallback reopens them if it is ever used.
      closePageTracks();
      // Finish opening the parts database before a worker writes a part, so
      // slow mount-time initialization can never race a live write.
      await initPartsStorage();

      const results: OutputPart[] = [];
      if (reuseSavedPlan) {
        results.push(
          ...existingStored
            .slice()
            .sort((a, b) => a.index - b.index)
            .map((part) => ({ ...part, url: null, stored: true })),
        );
        storedCount = results.length;
        storedBytes = results.reduce((sum, part) => sum + part.size, 0);
        log(
          `${job.file.name}: resuming with ${results.length} of ${
            parts.length
          } part${
            parts.length === 1 ? "" : "s"
          } already saved on device`,
        );
      }

      patch(job.id, {
        status: "encoding",
        plannedParts: parts,
        planNotices,
        message:
          parts.length === 1
            ? `Encoding AAC-LC (${bitrate / 1000} kbps)${
                videoCodec ? " + copying video" : ""
              }…`
            : `Encoding AAC-LC (${bitrate / 1000} kbps) in ${
                parts.length
              } parts…`,
        progress: results.length > 0 ? results.length / parts.length : 0,
      });

      let lastProgressAt = 0;
      let lastAudioEnd = 0;

      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const partLabel = `${job.file.name}: part ${index + 1}/${parts.length}`;
        activePartLabel = partLabel;
        const alreadySaved = results.find((existing) => existing.index === index);
        if (alreadySaved) {
          lastAudioEnd = Math.max(
            lastAudioEnd,
            part.start + alreadySaved.duration,
          );
          patch(job.id, {
            progress: Math.min(0.999, (index + 1) / parts.length),
            message: `AAC — part ${index + 1}/${parts.length} already on device…`,
          });
          log(`${partLabel} — already saved on device, skipping`);
          continue;
        }
        patch(job.id, {
          message: `${
            videoCodec ? "AAC + video copy" : "AAC"
          } — part ${index + 1}/${parts.length} (${secondsToClock(
            part.start,
          )}–${secondsToClock(part.end)})…`,
        });
        // "Started" and milestone lines mean a crash reload leaves the exact
        // progress reached (the tool log is persisted to sessionStorage).
        const partStartLog = performance.now();
        log(
          `${partLabel} started (${secondsToClock(
            part.start,
          )}–${secondsToClock(part.end)})`,
        );

        const extension = videoCodec ? "mp4" : "m4a";
        const partSpec = { index, extension };
        let lastLoggedPct = -1;
        const reportPhase = (phase: string) => {
          log(
            `${partLabel} · ${phase} (${Math.round(
              (performance.now() - partStartLog) / 1000,
            )}s)`,
          );
        };
        const reportProgress = (fraction: number) => {
          const now = performance.now();
          const pct = Math.floor(fraction * 100);
          if (
            fraction < 1 &&
            pct >= 20 &&
            (pct - lastLoggedPct >= 20 || (pct >= 95 && pct - lastLoggedPct >= 1))
          ) {
            lastLoggedPct = pct;
            log(
              `${partLabel} — ${pct}% after ${Math.round(
                (now - partStartLog) / 1000,
              )}s${heapLabel(readHeap())}`,
            );
          }
          if (now - lastProgressAt > 250 || fraction >= 1) {
            lastProgressAt = now;
            patch(job.id, {
              progress: Math.min(0.999, (index + fraction) / parts.length),
            });
          }
        };

        // Normally the job's background worker encodes every part: it streams
        // straight into IndexedDB chunks and the worker is terminated when the
        // file finishes, releasing its heap before the next job. If a browser
        // cannot run that path, encode in the page as before (chunked
        // IndexedDB write when supported, otherwise a RAM buffer / object URL).
        const encodeInPage = async (): Promise<PartOutcome> => {
          const pageTracks = await openPageTracks();
          const storedWriter = await openStoredPartWriter(job.id, partSpec);
          const bufferTarget = storedWriter ? null : new BufferTarget();
          let encoded: { duration: number };
          try {
            encoded = await encodeAacPart({
              audioTrack: pageTracks.audioTrack,
              videoTrack: videoCodec ? pageTracks.videoTrack : null,
              videoCodec,
              decoderConfig,
              rotation,
              part,
              totalDuration: duration,
              gain: appliedGain,
              channels,
              sampleRate,
              sourceChannels,
              sourceRate,
              bitrate,
              target: storedWriter?.target ?? bufferTarget!,
              onProgress: reportProgress,
              onPhase: reportPhase,
            });
          } catch (error) {
            if (storedWriter) await storedWriter.abort();
            throw error;
          }
          if (storedWriter) {
            return {
              duration: encoded.duration,
              size: await storedWriter.finish(),
              stored: true,
              url: null,
            };
          }
          const bytes = bufferTarget!.buffer;
          if (!bytes) throw new Error("muxer produced no output");
          const size = bytes.byteLength;
          const stored = await storePartOnDevice(
            job.id,
            partSpec,
            new Uint8Array(bytes),
          );
          let url: string | null = null;
          if (!stored) {
            // No device storage: fall back to the old in-memory object URL.
            const blob = new Blob([bytes], {
              type: videoCodec ? "video/mp4" : "audio/mp4",
            });
            url = URL.createObjectURL(blob);
            outputUrlsRef.current.add(url);
            createdUrls.push(url);
          }
          return { duration: encoded.duration, size, stored, url };
        };

        const partStartedAt = performance.now();
        let outcome: PartOutcome | null = null;
        let usedWorker = false;
        let workerHeapUsed: number | undefined;
        let workerHeapLimit: number | undefined;
        if (!workerPathUnavailableRef.current) {
          try {
            const workerResult = await encodeAacPartInWorker(
              {
                file: job.file,
                jobId: job.id,
                sessionId: PARTS_SESSION_ID,
                part,
                partIndex: index,
                extension,
                totalDuration: duration,
                gain: appliedGain,
                channels,
                sampleRate,
                sourceChannels,
                sourceRate,
                bitrate,
                videoCodec,
                decoderConfig,
                rotation,
                finalPart: index === parts.length - 1,
              },
              reportProgress,
              reportPhase,
            );
            outcome = {
              duration: workerResult.duration,
              size: workerResult.size,
              stored: true,
              url: null,
            };
            usedWorker = true;
            workerHeapUsed = workerResult.heapUsed;
            workerHeapLimit = workerResult.heapLimit;
          } catch (error) {
            if (error instanceof AacWorkerError && error.stage === "setup") {
              workerPathUnavailableRef.current = true;
              log(
                `${job.file.name}: background encoder unavailable (${error.message}) — encoding in the page instead`,
              );
            } else {
              throw error;
            }
          }
        }
        if (!outcome) outcome = await encodeInPage();

        const { duration: partDuration, size, stored, url } = outcome;
        lastAudioEnd = Math.max(lastAudioEnd, part.start + partDuration);
        if (stored) {
          storedBytes += size;
          storedCount += 1;
        }
        results.push({
          url,
          stored,
          size,
          duration: partDuration,
          extension,
          keptVideo: Boolean(videoCodec),
          index,
          count: parts.length,
        });
        // Record each finished part immediately so a crash reload keeps every
        // part completed so far and the next attempt can skip it.
        patch(job.id, {
          outParts: [...results],
          outGain: appliedGain,
          plannedParts: parts,
          planNotices,
        });
        // Wait for the metadata write before moving to the next part, so a
        // crash at any point during the next part cannot lose this one.
        await persistJobsSnapshot(jobsRef.current);
        if (usedWorker && index === 0) {
          log(
            `${job.file.name}: background encoder active — one worker for this file, released when it finishes`,
          );
        }
        log(
          `${job.file.name}: part ${index + 1}/${parts.length} — ${bytesToMb(
            size,
          )}${stored ? " (saved on device)" : " (kept in memory)"} in ${Math.round(
            performance.now() - partStartedAt,
          )}ms${heapLabel(readHeap())}${workerHeapLabel(
            workerHeapUsed,
            workerHeapLimit,
          )}`,
        );

        // Let the page paint and give the browser's allocator a chance to
        // reclaim the finished part's buffers before the next one starts.
        if (index < parts.length - 1) {
          await yieldToUi();
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      }

      if (storedCount > 0) {
        log(
          `${job.file.name}: ${storedCount} part${
            storedCount === 1 ? "" : "s"
          } (${bytesToMb(storedBytes)}) saved to device storage — preview or download reads one part at a time.`,
        );
      }

      const expectedEnd = audioDuration > 0 ? audioDuration : duration;
      if (expectedEnd > lastAudioEnd + 2) {
        throw new Error(
          `Decode truncated — last audio at ${secondsToClock(
            lastAudioEnd,
          )} of ${secondsToClock(expectedEnd)}`,
        );
      }

      const encodeMs = Math.round(performance.now() - started);
      const totalBytes = results.reduce((sum, part) => sum + part.size, 0);
      const note = videoCodec
        ? "AAC audio + original video"
        : "AAC audio only";
      patch(job.id, {
        status: "done",
        message: `Done — ${
          results.length === 1
            ? bytesToMb(totalBytes)
            : `${results.length} parts, ${bytesToMb(totalBytes)}`
        } in ${encodeMs}ms (${note})`,
        progress: 1,
        outParts: results,
        outGain: appliedGain,
        plannedParts: parts,
        planNotices,
      });
      await persistJobsSnapshot(jobsRef.current);
      const first = results[0];
      if (first && totalBytes <= AUTO_PREVIEW_MAX_BYTES) {
        void showPreview(job, first);
      } else if (first) {
        log(
          `${job.file.name}: ready — tap Preview or Download on a part (auto-preview skipped to keep the finished run stable)`,
        );
      }
      log(
        `${job.file.name}: AAC ready in ${encodeMs}ms — ${bytesToMb(
          totalBytes,
        )} (gain ${Math.round(appliedGain * 100)}%, ${note})`,
      );
    } catch (error) {
      const failure =
        error instanceof AacWorkerError
          ? `${error.name} (${error.stage}): ${error.message}`
          : String(error);
      const current = jobsRef.current.find((item) => item.id === job.id);
      const savedParts = current?.outParts.length ?? 0;
      if (savedParts > 0) {
        // Never run the whole-file fallback (which deletes stored parts) after
        // some parts are already safe on device. A failed later part used to
        // wipe the whole export and start an MP3 encode that a multi-hour file
        // usually cannot finish on iOS. Keep the parts, leave the job pending,
        // and let Process queue retry only the missing parts.
        const total = current?.plannedParts?.length ?? savedParts;
        patch(job.id, {
          status: "pending",
          progress: Math.min(0.999, savedParts / Math.max(1, total)),
          message: `${failure}. ${savedParts} saved part${
            savedParts === 1 ? " is" : "s are"
          } safe on device; press Process queue to retry the remaining part${
            total - savedParts === 1 ? "" : "s"
          }.`,
        });
        await persistJobsSnapshot(jobsRef.current);
        log(
          `${activePartLabel || job.file.name}: ${failure} — keeping ${savedParts} saved part${
            savedParts === 1 ? "" : "s"
          } on device; press Process queue to retry the rest`,
        );
        return;
      }
      createdUrls.forEach((url) => {
        URL.revokeObjectURL(url);
        outputUrlsRef.current.delete(url);
      });
      if (hasStoredParts()) {
        try {
          await deleteStoredJob(job.id);
        } catch {
          /* nothing was stored */
        }
      }
      const plannedCount = current?.plannedParts?.length ?? 0;
      storedCount = 0;
      patch(job.id, {
        outParts: [],
        outGain: null,
        plannedParts: null,
        planNotices: null,
      });
      persistJobsSnapshot(jobsRef.current);
      if (/truncated/i.test(failure)) {
        patch(job.id, {
          status: "error",
          message: `${failure}. The input may be damaged, or the tab was suspended.`,
        });
        log(`${job.file.name}: ${failure}`);
        return;
      }
      if (plannedCount > 1) {
        // A split export failed before its first part landed. The whole-file
        // MP3 fallback decodes the entire source in one go — exactly what
        // splitting exists to avoid — so keep the job pending and let the
        // user retry AAC instead of replacing it with a decode that a
        // multi-hour file cannot survive on iPhone.
        patch(job.id, {
          status: "pending",
          progress: 0,
          message: `${failure}. Nothing was saved yet; press Process queue to retry the split export.`,
        });
        await persistJobsSnapshot(jobsRef.current);
        log(
          `${activePartLabel || job.file.name}: ${failure} — no parts saved; MP3 fallback skipped for a split export, press Process queue to retry`,
        );
        return;
      }
      log(
        `${job.file.name}: AAC export failed (${failure}) — no saved parts yet, trying MP3 fallback`,
      );
      await processJobWholeFile(job, appliedGain, "MP3 fallback");
    } finally {
      closePageTracks();
    }
  };

  const runAll = async () => {
    if (running) return;
    const pending = jobsRef.current.filter(
      (job) => job.status === "pending" && job.fileAttached,
    );
    if (pending.length === 0) {
      log("nothing pending — add files or clear finished ones");
      return;
    }
    const invalidJob =
      formatRef.current === "aac"
        ? pending.find(
            (job) =>
              job.customDurations !== null &&
              job.metaDuration !== null &&
              !analyzeCustomSplit(job.metaDuration, job.customDurations).valid,
          )
        : undefined;
    if (invalidJob) {
      log(
        `${invalidJob.file.name}: custom split is invalid — fix the highlighted part before processing`,
      );
      return;
    }
    // Freeze the split plan at Process queue. The controls are also disabled
    // while running, and stored parts keep the persisted frozen plan on resume.
    const targetSeconds = partMinutesRef.current * 60;
    const planSnapshots = new Map<string, ProcessPlanSnapshot>();
    for (const job of pending) {
      planSnapshots.set(job.id, {
        customDurations: job.customDurations ? [...job.customDurations] : null,
        targetSeconds,
        partMinutes: partMinutesRef.current,
      });
    }
    // Drop the previous run's preview and download URLs before exporting. A
    // mounted <video>/<audio> keeps a decoder, an open file and its read-ahead
    // alive; releasePreviewUrl detaches the media source explicitly (src
    // removed + load()) so iOS Safari tears the player down now instead of
    // holding the part and its decoder buffers as extra baseline memory for
    // the next run.
    releasePreviewUrl();
    releaseTransientDownloadUrl();
    setPreview(null);
    shutdownVisualEditor();
    setEditorJobId(null);
    setRunning(true);
    // Terminate any worker left over from a previous run and let React unmount
    // the old preview element before the first part is encoded, so the new run
    // starts from a clean worker heap and no stale media decoder is mounted.
    releaseAacWorker();
    workerPathUnavailableRef.current = false;
    await new Promise((resolve) => setTimeout(resolve, 300));
    log(
      `processing ${pending.length} file(s) as ${formatRef.current.toUpperCase()}${
        keepVideoRef.current ? " (keep video when possible)" : " (audio only)"
      }: ${pending
        .map((job) => `${stem(job.file.name)} @ ${Math.round(job.gain * 100)}%`)
        .join(", ")}`,
    );
    try {
      const estimate = await navigator.storage?.estimate?.();
      if (
        estimate &&
        typeof estimate.usage === "number" &&
        typeof estimate.quota === "number"
      ) {
        log(
          `device storage: ${bytesToMb(estimate.usage)} used of ${bytesToMb(
            estimate.quota,
          )}`,
        );
      }
    } catch {
      /* storage estimate unavailable */
    }
    await acquireWakeLock();
    try {
      for (let index = 0; index < pending.length; index += 1) {
        const job = pending[index];
        const snapshot =
          planSnapshots.get(job.id) ??
          ({
            customDurations: job.customDurations
              ? [...job.customDurations]
              : null,
            targetSeconds,
            partMinutes: partMinutesRef.current,
          } satisfies ProcessPlanSnapshot);
        await processJob(job, snapshot);
        // One worker per job, not one per queue click: a queue can hold the
        // same file twice (e.g. 100% and 150%), and carrying the first job's
        // encoder worker, cached input index and native codec state into the
        // second job made the later job crash mid-run on iOS. Terminating
        // between jobs gives each one a fresh worker and a fresh parse.
        const hasNext = index < pending.length - 1;
        if (releaseAacWorker()) {
          log(
            hasNext
              ? `${job.file.name}: encoder worker released before the next job — heap freed`
              : "background encoder worker terminated — heap released",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    } finally {
      // End of run: drop the worker (and everything its heap retained for this
      // run's cached input index and muxer) before the next run can start.
      if (releaseAacWorker()) {
        log("background encoder worker terminated — heap released");
      }
      await releaseWakeLock();
      setRunning(false);
      log("queue finished");
    }
  };

  const applyGainToPending = () => {
    const next = gainRef.current;
    commit(
      jobsRef.current.map((job) =>
        job.status === "pending" &&
        job.fileAttached &&
        job.outParts.length === 0
          ? { ...job, gain: next }
          : job,
      ),
    );
    log(`set all pending files to ${Math.round(next * 100)}%`);
  };

  const setJobGain = (id: string, percent: number) => {
    const clamped = Math.max(0, Math.min(200, Math.round(percent))) / 100;
    patch(id, { gain: clamped });
  };

  const detachPreviewMedia = () => {
    const media = previewMediaRef.current;
    previewMediaRef.current = null;
    if (!media) return;
    try {
      media.pause();
      media.removeAttribute("src");
      // load() with no source aborts the current resource load and releases
      // the decoder/read-ahead immediately; unmounting alone can leave those
      // buffers alive until the next GC on iOS.
      media.load();
    } catch {
      /* element already gone */
    }
  };

  const releasePreviewUrl = () => {
    detachPreviewMedia();
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
  };

  const releaseTransientDownloadUrl = () => {
    const url = downloadUrlRef.current;
    downloadUrlRef.current = null;
    if (url) URL.revokeObjectURL(url);
  };

  /**
   * Drop the previous download URL after a grace period. iOS can still be
   * copying the blob into Files (or waiting in the "View" prompt) when the next
   * part is read; revoking immediately made Safari report
   * `WebKitBlobResource error 1/4` for the previous part. Keep only the newest
   * URL plus one short-lived previous one.
   */
  const releaseTransientDownloadUrlSoon = (delayMs = 20_000) => {
    const url = downloadUrlRef.current;
    downloadUrlRef.current = null;
    if (!url) return;
    window.setTimeout(() => {
      if (downloadUrlRef.current !== url) URL.revokeObjectURL(url);
    }, delayMs);
  };

  const releaseJobUrls = (job: Job) => {
    for (const part of job.outParts) {
      if (part.url) {
        URL.revokeObjectURL(part.url);
        outputUrlsRef.current.delete(part.url);
      }
    }
    if (preview?.jobId === job.id) {
      releasePreviewUrl();
      setPreview(null);
    }
  };

  const downloadNameFor = (job: Job, part: OutputPart) =>
    `adjusted-${stem(job.file.name)}-${Math.round(
      (job.outGain ?? 1) * 100,
    )}pct${
      part.count > 1
        ? `-part${String(part.index + 1).padStart(2, "0")}`
        : ""
    }.${part.extension}`;

  /**
   * Read one stored part on demand; never keep every finished part in memory.
   *
   * Only one stored part is allowed to be materialised in the browser at a
   * time. Before reading another one, drop the mounted preview (its media
   * element, decoder/read-ahead and blob URL) and the previous download URL.
   * Holding the old part through the next read is what made a second preview
   * and the fourth back-to-back download crash iOS Safari: each read-back
   * costs a part-sized spike in the storage/media processes that is not
   * returned until the reference is gone.
   */
  const resolvePartUrl = async (
    job: Job,
    part: OutputPart,
  ): Promise<{ url: string; transient: boolean } | null> => {
    if (part.url) return { url: part.url, transient: false };
    if (previewMediaRef.current || previewUrlRef.current) {
      log(
        `${job.file.name}: closing the open preview to free its part before reading another`,
      );
    }
    releasePreviewUrl();
    setPreview(null);
    shutdownVisualEditor();
    setEditorJobId(null);
    releaseTransientDownloadUrlSoon();
    const blob = await readStoredPart(job.id, part);
    if (!blob) {
      log(
        `${job.file.name}: part ${
          part.index + 1
        } could not be read back from device storage (iOS may have reclaimed it) — remove this file and re-add the source to export it again.`,
      );
      return null;
    }
    return { url: URL.createObjectURL(blob), transient: true };
  };

  const showPreview = async (job: Job, part: OutputPart) => {
    const previewLabel = `${job.file.name}: preview part ${part.index + 1}/${
      part.count
    }`;
    if (!part.url) {
      // Reading a stored part rebuilds it from IndexedDB chunks. Log both
      // sides so a crash leaves "reading from device storage" as the last
      // line when the read or the media element was the tipping point.
      log(`${previewLabel} — reading from device storage…`);
    }
    const resolved = await resolvePartUrl(job, part);
    if (!resolved) return;
    if (!part.url) log(`${previewLabel} — ready`);
    releasePreviewUrl();
    if (resolved.transient) previewUrlRef.current = resolved.url;
    setPreview({
      url: resolved.url,
      name: `${job.file.name}${
        part.count > 1 ? ` — part ${part.index + 1}/${part.count}` : ""
      }`,
      gain: job.outGain ?? job.gain,
      keptVideo: part.keptVideo,
      jobId: job.id,
      partIndex: part.index,
    });
  };

  const downloadPart = async (job: Job, part: OutputPart) => {
    const resolved = await resolvePartUrl(job, part);
    if (!resolved) return;
    const link = document.createElement("a");
    link.href = resolved.url;
    link.download = downloadNameFor(job, part);
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    log(
      `${job.file.name}: download started for part ${part.index + 1}/${
        part.count
      } — ${bytesToMb(part.size)}`,
    );
    if (resolved.transient) {
      const url = resolved.url;
      downloadUrlRef.current = url;
      // Give iOS time to finish saving the last part, then drop the URL. The
      // next download releases it earlier, before reading its own part.
      window.setTimeout(() => {
        if (downloadUrlRef.current === url) {
          releaseTransientDownloadUrl();
        }
      }, TRANSIENT_URL_MS);
    }
  };

  const refreshSizeGate = (limitMb: number, fmt: OutputFormat) => {
    commit(
      jobsRef.current.map((job) => {
        if (job.estPcmMb === null) return job;
        // Only the whole-file paths (MP3 and its fallback) need this guard.
        const tooBig = fmt === "mp3" && job.estPcmMb > limitMb;
        if (job.status === "skipped" && !tooBig) {
          return { ...job, status: "pending", message: "Ready" };
        }
        if (job.status === "pending" && tooBig) {
          return {
            ...job,
            status: "skipped",
            message: `Skipped — ~${job.estPcmMb.toFixed(
              0,
            )} MB decoded exceeds the ${limitMb} MB (~${minutesForLimit(
              limitMb,
              job.channels,
            )} min at ${job.channels ?? 2} ch) whole-file decode limit.`,
          };
        }
        return job;
      }),
    );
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
    refreshSizeGate(clamped, formatRef.current);
    log(
      `whole-file decode limit set to ${clamped} MB (~${minutesForLimit(
        clamped,
      )} min at 44.1 kHz stereo)`,
    );
  };

  const applyPartMinutes = (minutes: number) => {
    if (!Number.isFinite(minutes)) {
      log("part length must be a number of minutes");
      return;
    }
    const clamped = Math.max(1, Math.min(1440, Math.round(minutes)));
    partMinutesRef.current = clamped;
    setPartMinutes(clamped);
    setPartDraft(String(clamped));
    try {
      window.localStorage.setItem(PART_MINUTES_KEY, String(clamped));
    } catch {
      /* storage may be blocked */
    }
    log(
      `part length set to ${clamped} min — AAC output only; video parts snap to keyframes`,
    );
  };

  const toggleCustomSplit = (id: string) => {
    const job = jobsRef.current.find((item) => item.id === id);
    if (!job || isSplitLocked(job, running)) return;
    const enabling = job.customDurations === null;
    const next = enabling
      ? initializeCustomDurations(
          job.metaDuration ?? 0,
          partMinutesRef.current * 60,
        )
      : null;
    patch(id, { customDurations: next, plannedParts: null, planNotices: null });
    setDurationDrafts((prev) => {
      const copy = { ...prev };
      if (next) copy[id] = next.map(formatDurationInput);
      else delete copy[id];
      return copy;
    });
    setSplitHints((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    persistJobsSnapshot(jobsRef.current);
    log(
      enabling
        ? `${job.file.name}: custom split enabled — ${
            next && next.length > 0
              ? `${next.length} editable part${
                  next.length === 1 ? "" : "s"
                } + final remainder`
              : "one part (final remainder); use Add part to split it"
          }`
        : `${job.file.name}: custom split off — using global part length (${partMinutesRef.current} min)`,
    );
  };

  const setDurationDraft = (id: string, index: number, value: string) => {
    const job = jobsRef.current.find((item) => item.id === id);
    const custom = job?.customDurations;
    if (!job || custom === null || custom === undefined) return;
    setDurationDrafts((prev) => {
      const base = prev[id] ?? custom.map(formatDurationInput);
      const next = [...base];
      next[index] = value;
      return { ...prev, [id]: next };
    });
  };

  const commitCustomDuration = (
    id: string,
    index: number,
    rawOverride?: string,
  ) => {
    const job = jobsRef.current.find((item) => item.id === id);
    if (
      !job ||
      job.customDurations === null ||
      index < 0 ||
      index >= job.customDurations.length ||
      isSplitLocked(job, running)
    ) {
      return;
    }
    // Prefer the box's live value at blur/Enter; relying only on React state
    // could read the previous draft if input and blur happen in one task.
    const rawDraft = rawOverride ?? durationDrafts[id]?.[index];
    if (rawDraft === undefined) return;
    const parsed = parseDurationInput(rawDraft);
    if (parsed === null) {
      // Keep the previous committed value visible in the box instead of
      // leaving unparsed text that looks active while Process queue would use
      // the old duration.
      const fallback = formatDurationInput(job.customDurations[index]);
      setDurationDrafts((prev) => {
        const base =
          prev[id] ?? job.customDurations!.map(formatDurationInput);
        const copy = [...base];
        copy[index] = fallback;
        return { ...prev, [id]: copy };
      });
      setSplitHints((prev) => ({
        ...prev,
        [id]: `Part ${
          index + 1
        }: enter a duration like 45:00 or 1:30:00 (minimum ${MIN_PART_SECONDS}s) — kept ${fallback}.`,
      }));
      return;
    }
    const next = job.customDurations.map((value, partIndex) =>
      partIndex >= index ? parsed : value,
    );
    patch(id, { customDurations: next });
    setDurationDrafts((prev) => ({
      ...prev,
      [id]: next.map(formatDurationInput),
    }));
    setSplitHints((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    persistJobsSnapshot(jobsRef.current);
    log(
      `${job.file.name}: part ${index + 1} set to ${formatDurationInput(
        parsed,
      )}${
        next.length > index + 1
          ? ` — later part boxes updated (${index + 2}–${next.length})`
          : ""
      }; final part takes the remainder`,
    );
  };

  const addCustomPart = (id: string) => {
    const job = jobsRef.current.find((item) => item.id === id);
    if (!job || job.customDurations === null || isSplitLocked(job, running)) {
      return;
    }
    const current = job.customDurations;
    if (current.length >= MAX_CUSTOM_PARTS - 1) {
      setSplitHints((prev) => ({
        ...prev,
        [id]: `Maximum ${MAX_CUSTOM_PARTS} parts per file.`,
      }));
      return;
    }
    const dur = job.metaDuration;
    let newValue: number;
    if (dur !== null && Number.isFinite(dur) && dur > 0) {
      const cursor = current.reduce((sum, value) => sum + value, 0);
      const remaining = dur - cursor;
      if (remaining < 2 * MIN_PART_SECONDS - 0.05) {
        setSplitHints((prev) => ({
          ...prev,
          [id]:
            remaining <= 0.05
              ? "Cannot add a part: no time remains — shorten a part first."
              : `Cannot add a part: only ${formatDurationInput(
                  remaining,
                )} remains (minimum ${MIN_PART_SECONDS}s per part).`,
        }));
        return;
      }
      newValue = Math.max(MIN_PART_SECONDS, Math.floor(remaining / 2));
    } else {
      newValue =
        current.length > 0
          ? current[current.length - 1]
          : Math.round(partMinutesRef.current * 60);
    }
    const next = [...current, newValue];
    patch(id, { customDurations: next });
    setDurationDrafts((prev) => ({
      ...prev,
      [id]: next.map(formatDurationInput),
    }));
    setSplitHints((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    persistJobsSnapshot(jobsRef.current);
    log(
      `${job.file.name}: added part ${next.length} (${formatDurationInput(
        newValue,
      )}) — new final part takes the remaining duration`,
    );
  };

  const removeLastCustomPart = (id: string) => {
    const job = jobsRef.current.find((item) => item.id === id);
    if (
      !job ||
      job.customDurations === null ||
      job.customDurations.length === 0 ||
      isSplitLocked(job, running)
    ) {
      return;
    }
    const next = job.customDurations.slice(0, -1);
    patch(id, { customDurations: next });
    setDurationDrafts((prev) => ({
      ...prev,
      [id]: next.map(formatDurationInput),
    }));
    setSplitHints((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    persistJobsSnapshot(jobsRef.current);
    log(
      `${job.file.name}: removed last part — ${next.length + 1} part${
        next.length + 1 === 1 ? "" : "s"
      } remain; final part takes the remaining duration`,
    );
  };

  /**
   * Timeline edits (drag, set at playhead, insert, delete) replace the explicit
   * part lengths directly. Only the two parts around a moved boundary change;
   * later boundaries stay where they were placed. Live drag updates skip
   * logging and storage until the pointer is released.
   */
  const applyTimelineDurations = (
    id: string,
    next: number[],
    message: string | null,
    persist: boolean,
  ) => {
    const job = jobsRef.current.find((item) => item.id === id);
    if (
      !job ||
      job.customDurations === null ||
      isSplitLocked(job, running)
    ) {
      return;
    }
    patch(id, { customDurations: next });
    setDurationDrafts((prev) => ({
      ...prev,
      [id]: next.map(formatDurationInput),
    }));
    setSplitHints((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    if (message) log(`${job.file.name}: ${message}`);
    if (persist) persistJobsSnapshot(jobsRef.current);
  };

  const openVisualEditor = (id: string) => {
    const job = jobsRef.current.find((item) => item.id === id);
    if (
      !job ||
      running ||
      isSplitLocked(job, running) ||
      !job.fileAttached ||
      job.metaDuration === null ||
      !(job.metaDuration > 0)
    ) {
      return;
    }
    if (job.customDurations === null) {
      toggleCustomSplit(id);
    }
    if (previewMediaRef.current || previewUrlRef.current) {
      log(
        `${job.file.name}: closing the open preview to free its part before opening the timeline editor`,
      );
    }
    releasePreviewUrl();
    setPreview(null);
    releaseTransientDownloadUrlSoon();
    editorRef.current?.shutdown();
    setEditorJobId(id);
  };

  const removeJob = (id: string) => {
    const job = jobsRef.current.find((item) => item.id === id);
    if (job) {
      releaseJobUrls(job);
      void deleteStoredJob(job.id);
    }
    if (editorJobId === id) closeVisualEditor();
    commit(jobsRef.current.filter((item) => item.id !== id));
    setDurationDrafts((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setSplitHints((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    delete planPreviewRequestedRef.current[id];
    persistJobsSnapshot(jobsRef.current);
  };

  const clearFinished = () => {
    const keep: Job[] = [];
    for (const job of jobsRef.current) {
      if (
        job.status === "done" ||
        job.status === "partial" ||
        job.status === "error" ||
        job.status === "skipped"
      ) {
        releaseJobUrls(job);
        void deleteStoredJob(job.id);
      } else {
        keep.push(job);
      }
    }
    commit(keep);
    persistJobsSnapshot(jobsRef.current);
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

  const pendingAttachedJobs = jobs.filter(
    (job) => job.status === "pending" && job.fileAttached,
  );
  const pendingCount = pendingAttachedJobs.length;
  // MP3 always exports one file, so custom split errors only block AAC runs.
  const invalidSplitJobs = pendingAttachedJobs.filter(
    (job) =>
      format === "aac" &&
      job.customDurations !== null &&
      job.metaDuration !== null &&
      !analyzeCustomSplit(job.metaDuration, job.customDurations).valid,
  );
  const splitBlocked = invalidSplitJobs.length > 0;
  const outputTotals = jobs.reduce(
    (acc, job) => {
      for (const part of job.outParts) {
        acc.bytes += part.size;
        acc.parts += 1;
        if (part.stored) acc.stored += part.size;
      }
      return acc;
    },
    { bytes: 0, parts: 0, stored: 0 },
  );
  const editorJob =
    editorJobId !== null
      ? jobs.find((job) => job.id === editorJobId) ?? null
      : null;
  const editorSplitCheck =
    editorJob && editorJob.customDurations !== null
      ? analyzeCustomSplit(editorJob.metaDuration, editorJob.customDurations)
      : null;
  const editorVideoKept =
    editorJob !== null &&
    format === "aac" &&
    keepVideo &&
    editorJob.hasVideo &&
    isKeepableVideoCodec(editorJob.videoCodec);
  const editorPreviewKey =
    editorJob &&
    editorJob.customDurations !== null &&
    editorJob.metaDuration !== null &&
    editorJob.metaDuration > 0
      ? customPlanPreviewKey(editorJob, editorVideoKept)
      : null;
  const editorPreview =
    editorJob && editorPreviewKey !== null
      ? planPreviews[editorJob.id]?.key === editorPreviewKey
        ? planPreviews[editorJob.id]
        : null
      : null;

  return (
    <>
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
                  refreshSizeGate(maxDecodedMb, next);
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
            AAC streams the input in small blocks, so decoded memory stays flat
            and long files are written as parts instead of being skipped. The
            global part length applies to files in global mode; each file can
            also enable a custom split with its own mm:ss duration boxes (editing
            a box copies that length to later boxes, and the final part takes the
            remaining time). Each file is encoded by one background worker that
            muxes straight into device storage (IndexedDB, in small chunks). The
            worker is released when the file finishes, and stored parts survive
            a page reload, crash auto-reload, and opening a new tab — so the
            finished parts stay previewable and downloadable, and re-adding the
            same source file resumes an interrupted export from its next
            unfinished part using its frozen saved split plan. Custom splits are
            locked once a job starts or has stored parts; use Remove or Clear
            finished to delete stored parts. Parts are read back one at a time
            for preview or download — no finished part is ever held whole in
            RAM. The last part log line before a crash reload stays in the log
            so you can copy it. The limit below applies only to whole-file
            decoding — MP3 and the automatic fallback:{" "}
            <strong>{maxDecodedMb} MB decoded PCM</strong> (~{minutesForLimit(
              maxDecodedMb,
            )} min at 44.1 kHz stereo). Decoded size is duration × channels; a
            5.1 file uses ~3× the memory of stereo at the same length. That
            whole-file limit exists because a 28:00 stereo file needs ~565 MB of
            PCM, which is already past what the iPhone decoder can hold.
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
            Calibration applies to MP3/fallback only. The 500 MB figures people
            hit on iPhone are the decoder's peak, not a safe target; 350–400 MB
            leaves headroom. The value is stored only on this device.
          </p>

          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-white/50">
            <label htmlFor="part-minutes">Part length (min)</label>
            <input
              id="part-minutes"
              type="number"
              min={1}
              max={1440}
              step={1}
              value={partDraft}
              disabled={running}
              onChange={(event) => setPartDraft(event.target.value)}
              className="w-20 rounded-md border border-white/10 bg-black/40 px-2 py-1 text-white/80 disabled:opacity-40"
            />
            <button
              type="button"
              onClick={() => applyPartMinutes(Number(partDraft))}
              disabled={running}
              className={buttonClass}
            >
              Apply
            </button>
            <button
              type="button"
              onClick={() => applyPartMinutes(DEFAULT_PART_MINUTES)}
              disabled={running}
              className={buttonClass}
            >
              Reset 60
            </button>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-white/35">
            Current: <strong className="text-white/50">{partMinutes} min</strong>.
            Applies to AAC output. Audio-only parts split at exactly this length;
            video parts split at the nearest keyframe, and a high-bitrate
            video is capped by size (~96 MB per part) regardless of this value.
            MP3 always exports one file. The value is stored only on this device.
          </p>
          {storageAvailable === false ? (
            <p className="mt-2 rounded-md border border-amber-400/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-100">
              Device storage (IndexedDB) is unavailable in this browser. Finished
              parts stay in memory, so a long multi-part export can hit the
              iPhone tab limit. Try Safari/PWA, or export a shorter range.
            </p>
          ) : null}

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
              disabled={running || pendingCount === 0 || splitBlocked}
              title={
                splitBlocked
                  ? "Fix the highlighted custom split error before processing"
                  : undefined
              }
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
            <button
              type="button"
              onClick={() => window.location.reload()}
              disabled={running}
              className={buttonClass}
              title="Reload the page to start the next long run from a fresh process. Saved parts and the queue are restored after the reload; re-add the source file to encode again."
            >
              Reload page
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
          {outputTotals.parts > 0 ? (
            <p className="mt-1 text-[11px] text-white/40">
              Output: {outputTotals.parts} part
              {outputTotals.parts === 1 ? "" : "s"} ·{" "}
              {bytesToMb(outputTotals.bytes)}
              {storageAvailable === false || outputTotals.stored === 0
                ? " · kept in memory"
                : outputTotals.stored === outputTotals.bytes
                  ? ` · ${bytesToMb(outputTotals.stored)} on device`
                  : ` · ${bytesToMb(
                      outputTotals.stored,
                    )} on device, ${bytesToMb(
                      outputTotals.bytes - outputTotals.stored,
                    )} in memory`}
            </p>
          ) : null}
          {jobs.length === 0 ? (
            <p className="mt-2 text-xs text-white/40">
              No files yet. Add one or more audio files above.
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {jobs.map((job) => {
                const splitLocked = isSplitLocked(job, running);
                const custom = job.customDurations;
                const duration = job.metaDuration;
                const splitCheck =
                  custom !== null ? analyzeCustomSplit(duration, custom) : null;
                const videoKept =
                  format === "aac" &&
                  keepVideo &&
                  job.hasVideo &&
                  isKeepableVideoCodec(job.videoCodec);
                const previewKey =
                  custom !== null && duration !== null && duration > 0
                    ? customPlanPreviewKey(job, videoKept)
                    : null;
                const preview =
                  previewKey !== null &&
                  planPreviews[job.id]?.key === previewKey
                    ? planPreviews[job.id]
                    : null;
                const draftList = durationDrafts[job.id];
                const hint = splitHints[job.id];
                const editableCustom = custom !== null && !splitLocked;
                const plannedForView =
                  job.plannedParts ?? (preview ? preview.parts : null);
                const noticesForView =
                  job.planNotices ?? (preview ? preview.notices : null);
                let lockReason: string | null = null;
                if (splitLocked) {
                  if (running) lockReason = "queue is running";
                  else if (job.status === "partial")
                    lockReason = "interrupted export has saved parts";
                  else if (job.status === "done")
                    lockReason = "export finished";
                  else if (job.outParts.length > 0)
                    lockReason = "saved parts exist on device";
                  else if (job.status === "error" || job.status === "skipped")
                    lockReason = `job is ${job.status}`;
                  else lockReason = "split plan is frozen";
                }
                return (
                  <li
                    key={job.id}
                    className="rounded-lg border border-white/10 bg-black/30 p-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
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
                          {job.outParts.length > 0
                            ? ` · out ${outputSummary(job.outParts)}`
                            : ""}
                          {job.status === "pending"
                            ? ` · gain ${Math.round(job.gain * 100)}%`
                            : job.outGain !== null
                              ? ` · baked ${Math.round(job.outGain * 100)}%`
                              : ""}
                        </p>
                        {job.status === "pending" &&
                        job.outParts.length === 0 &&
                        job.fileAttached ? (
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

                        <div className="mt-2 rounded-lg border border-white/10 bg-black/20 p-2">
                          <div className="flex flex-wrap items-center gap-2 text-[11px] text-white/60">
                            <label
                              className={`inline-flex items-center gap-1.5 ${
                                splitLocked
                                  ? "text-white/35"
                                  : "cursor-pointer"
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={custom !== null}
                                disabled={splitLocked}
                                onChange={() => toggleCustomSplit(job.id)}
                                className="accent-cyan-400 disabled:opacity-40"
                                aria-label={`Custom split for ${job.file.name}`}
                              />
                              Custom split
                            </label>
                            {custom === null ? (
                              <span className="text-white/35">
                                {splitLocked
                                  ? "using frozen/global split plan"
                                  : `using global part length (${partMinutes} min)`}
                              </span>
                            ) : (
                              <span className="text-white/35">
                                {custom.length === 0
                                  ? "1 part — final takes all"
                                  : `${custom.length} editable + final remainder`}
                              </span>
                            )}
                            {!splitLocked &&
                            job.fileAttached &&
                            duration !== null &&
                            duration > 0 ? (
                              <button
                                type="button"
                                onClick={() => openVisualEditor(job.id)}
                                title="Open the timeline and source preview to place split points visually"
                                className="ml-auto rounded-md border border-cyan-400/30 bg-cyan-500/15 px-2 py-1 text-[11px] font-semibold text-cyan-200 transition hover:bg-cyan-500/25"
                              >
                                Timeline editor
                              </button>
                            ) : null}
                          </div>

                          {editableCustom && splitCheck ? (
                            <div className="mt-2 space-y-1.5">
                              {splitCheck.rows.map((row) => {
                                const estimate =
                                  row.duration > 0
                                    ? estimatePartBytes(
                                        job,
                                        row.duration,
                                        videoKept,
                                      )
                                    : 0;
                                const oversized =
                                  estimate > TARGET_PART_BYTES;
                                const rawDraft = draftList?.[row.index];
                                const shownDraft =
                                  rawDraft !== undefined
                                    ? rawDraft
                                    : formatDurationInput(row.duration);
                                return (
                                  <div
                                    key={row.index}
                                    className="rounded-md border border-white/5 bg-black/30 px-2 py-1.5"
                                  >
                                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                                      <span className="w-11 shrink-0 text-white/50">
                                        Part {row.index + 1}
                                      </span>
                                      {row.isLast ? (
                                        <span
                                          className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 font-mono text-white/70"
                                          aria-label={`Final part duration for ${job.file.name}`}
                                        >
                                          {duration !== null
                                            ? formatDurationInput(row.duration)
                                            : "remaining"}
                                        </span>
                                      ) : (
                                        <input
                                          type="text"
                                          inputMode="text"
                                          value={shownDraft}
                                          disabled={splitLocked}
                                          aria-label={`Part ${row.index + 1} duration for ${job.file.name}`}
                                          onChange={(event) =>
                                            setDurationDraft(
                                              job.id,
                                              row.index,
                                              event.target.value,
                                            )
                                          }
                                          onBlur={(event) =>
                                            commitCustomDuration(
                                              job.id,
                                              row.index,
                                              event.currentTarget.value,
                                            )
                                          }
                                          onKeyDown={(event) => {
                                            if (event.key === "Enter") {
                                              event.preventDefault();
                                              event.currentTarget.blur();
                                            }
                                          }}
                                          className="w-16 rounded border border-white/10 bg-black/40 px-1.5 py-0.5 font-mono text-white/80 disabled:opacity-40"
                                        />
                                      )}
                                      <span className="text-white/40">
                                        {duration !== null
                                          ? `${secondsToClock(
                                              row.start,
                                            )}–${secondsToClock(row.end)}`
                                          : `${secondsToClock(row.start)}–…`}
                                        {row.isLast
                                          ? " · final (remainder)"
                                          : ""}
                                      </span>
                                      {row.duration > 0 ? (
                                        <span
                                          className={
                                            oversized
                                              ? "text-amber-300"
                                              : "text-white/35"
                                          }
                                        >
                                          est ~{bytesToMb(estimate)}
                                          {oversized
                                            ? " · warning: above ~96 MB test threshold (warning only)"
                                            : ""}
                                        </span>
                                      ) : null}
                                    </div>
                                    {row.error ? (
                                      <p className="mt-1 text-[11px] text-red-300">
                                        {row.error}
                                      </p>
                                    ) : null}
                                  </div>
                                );
                              })}
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => addCustomPart(job.id)}
                                  disabled={
                                    splitLocked ||
                                    custom.length >= MAX_CUSTOM_PARTS - 1
                                  }
                                  className={buttonClass}
                                >
                                  Add part
                                </button>
                                <button
                                  type="button"
                                  onClick={() => removeLastCustomPart(job.id)}
                                  disabled={
                                    splitLocked || custom.length === 0
                                  }
                                  className={buttonClass}
                                >
                                  Remove last
                                </button>
                                <span className="text-[11px] leading-relaxed text-white/35">
                                  Boxes are mm:ss or h:mm:ss (bare numbers =
                                  minutes). Editing a part copies that length to
                                  later boxes; earlier parts stay put and the final
                                  part takes the rest. Minimum {MIN_PART_SECONDS}s
                                  per part.
                                </span>
                              </div>
                              {duration === null ? (
                                <p className="text-[11px] text-white/40">
                                  Waiting for media duration…
                                </p>
                              ) : null}
                              {format === "aac" &&
                              !splitCheck.valid &&
                              splitCheck.error ? (
                                <p className="text-[11px] text-red-300">
                                  Split invalid: {splitCheck.error} — fix it
                                  before processing.
                                </p>
                              ) : null}
                              {hint ? (
                                <p className="text-[11px] text-amber-300">
                                  {hint}
                                </p>
                              ) : null}
                              {format === "mp3" ? (
                                <p className="text-[11px] text-white/40">
                                  MP3 exports one file; custom splits apply only
                                  to AAC output (invalid custom boxes do not
                                  block MP3).
                                </p>
                              ) : null}
                              {videoKept && !job.fileAttached ? (
                                <p className="text-[11px] text-white/40">
                                  Re-add the source file to preview keyframe
                                  snapping.
                                </p>
                              ) : null}
                              {videoKept && job.fileAttached && preview ? (
                                preview.loading ? (
                                  <p className="text-[11px] text-white/40">
                                    Checking video keyframes…
                                  </p>
                                ) : preview.error ? (
                                  <p className="text-[11px] text-amber-300">
                                    {preview.error}
                                  </p>
                                ) : preview.notices.length > 0 ? (
                                  <div className="space-y-0.5 text-[11px] text-amber-200/90">
                                    <p className="text-white/45">
                                      Video splits snap to the nearest keyframe:
                                    </p>
                                    {preview.notices.map((notice, i) => (
                                      <p key={i}>{notice}</p>
                                    ))}
                                    {preview.parts.length > 0 ? (
                                      <p className="text-white/40">
                                        Actual:{" "}
                                        {preview.parts
                                          .map(
                                            (part, i) =>
                                              `Part ${i + 1} ${secondsToClock(
                                                part.start,
                                              )}–${secondsToClock(part.end)}`,
                                          )
                                          .join(" · ")}
                                      </p>
                                    ) : null}
                                  </div>
                                ) : (
                                  <p className="text-[11px] text-white/35">
                                    Video boundaries already line up with
                                    keyframes.
                                  </p>
                                )
                              ) : null}
                            </div>
                          ) : (
                            <div className="mt-1.5 text-[11px]">
                              {splitLocked ? (
                                <p className="text-white/45">
                                  Split locked
                                  {lockReason ? ` — ${lockReason}` : ""}.
                                  {custom !== null
                                    ? " The custom split plan is frozen with the saved parts; remove this job to discard its parts and change splits."
                                    : " Resumed/queued jobs keep their saved split plan; changing the global part length will not alter saved parts."}
                                </p>
                              ) : null}
                              {!editableCustom &&
                              custom !== null &&
                              splitCheck ? (
                                <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-white/45">
                                  {splitCheck.rows.map((row) => (
                                    <span key={row.index}>
                                      Part {row.index + 1}:{" "}
                                      {secondsToClock(row.start)}–
                                      {duration !== null
                                        ? secondsToClock(row.end)
                                        : "…"}
                                      {row.isLast ? " (final)" : ""}
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                              {plannedForView &&
                              plannedForView.length > 0 ? (
                                <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-white/50">
                                  {plannedForView.map((part, i) => (
                                    <span key={i}>
                                      Part {i + 1}:{" "}
                                      {secondsToClock(part.start)}–
                                      {secondsToClock(part.end)}
                                      {job.outParts.find(
                                        (output) => output.index === i,
                                      )
                                        ? ` · ${bytesToMb(
                                            job.outParts.find(
                                              (output) => output.index === i,
                                            )!.size,
                                          )}`
                                        : ""}
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                              {noticesForView && noticesForView.length > 0 ? (
                                <div className="mt-1 space-y-0.5 text-amber-200/80">
                                  {noticesForView.map((notice, i) => (
                                    <p key={i}>{notice}</p>
                                  ))}
                                </div>
                              ) : null}
                              {!splitLocked && custom !== null && hint ? (
                                <p className="mt-1 text-amber-300">{hint}</p>
                              ) : null}
                            </div>
                          )}
                        </div>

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
                              : job.status === "skipped" ||
                                  job.status === "partial"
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
                              style={{
                                width: `${Math.round(job.progress * 100)}%`,
                              }}
                            />
                          </div>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1">
                        {job.outParts.map((part) => (
                          <div
                            key={part.index}
                            className="flex items-center gap-1"
                          >
                            <button
                              type="button"
                              onClick={() => void showPreview(job, part)}
                              className="rounded-md bg-white/5 px-2 py-1 text-[11px] text-white/70 hover:bg-white/10"
                            >
                              Preview
                            </button>
                            <button
                              type="button"
                              onClick={() => void downloadPart(job, part)}
                              className="rounded-md bg-emerald-500/20 px-2 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/30"
                            >
                              {part.count > 1
                                ? `Part ${part.index + 1}`
                                : "Download"}
                            </button>
                          </div>
                        ))}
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
                );
              })}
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
                  ref={(el) => {
                    previewMediaRef.current = el;
                  }}
                  controls
                  preload="metadata"
                  src={preview.url}
                  className="w-full rounded-lg"
                />
              ) : (
                <audio
                  ref={(el) => {
                    previewMediaRef.current = el;
                  }}
                  controls
                  preload="metadata"
                  src={preview.url}
                  className="w-full"
                />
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
              In AAC mode, try a file longer than ~{minutesForLimit(maxDecodedMb)}{" "}
              min (44.1 kHz stereo). It should now process in parts instead of
              being skipped; video files split at keyframes. Set Part length to a
              small value to force a quick multi-part run: each finished part is
              streamed straight to device storage and can be previewed or
              downloaded on its own. A page reload, crash auto-reload, or a new
              tab keeps the stored parts and restores the queue (and custom split
              drafts). If the
              tab crashes mid-run, re-add the same source file after the reload
              to resume from the next unfinished part. After a long run, press{" "}
              <strong className="text-white/80">Reload page</strong> before the
              next long run: the saved parts and queue come back, but the next
              run starts from a fresh browser process instead of accumulating on
              the previous run&apos;s native memory — re-add the source file to
              encode again. Starting a new run drops the previous preview.
              Switch to MP3 to see the whole-file guard skip the same file with
              its estimated decoded size.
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
              video track (AVC/HEVC) is present. Audio is decoded in small
              blocks, gained, and re-encoded; the video is copied unchanged, so
              there is no video re-encode. MP3 remains available as a
              compatibility fallback, decodes the whole file, and always drops
              video.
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
              onClick={() => clearLogs()}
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
      {editorJob &&
      editorJob.customDurations !== null &&
      editorJob.metaDuration !== null &&
      editorJob.metaDuration > 0 &&
      editorSplitCheck ? (
        <VisualSplitEditor
          key={editorJob.id}
          fileName={editorJob.file.name}
          file={editorJob.file}
          duration={editorJob.metaDuration}
          videoKept={editorVideoKept}
          format={format}
          customDurations={editorJob.customDurations}
          rows={editorSplitCheck.rows}
          draftValues={editorSplitCheck.rows.map((row, index) =>
            row.isLast
              ? formatDurationInput(row.duration)
              : durationDrafts[editorJob.id]?.[index] ??
                formatDurationInput(row.duration),
          )}
          hint={splitHints[editorJob.id] ?? null}
          splitError={editorSplitCheck.error}
          estimates={editorSplitCheck.rows.map((row) =>
            row.duration > 0
              ? estimatePartBytes(editorJob, row.duration, editorVideoKept)
              : 0,
          )}
          targetPartBytes={TARGET_PART_BYTES}
          plannedParts={editorPreview?.parts ?? null}
          planNotices={editorPreview?.notices ?? null}
          planLoading={Boolean(editorPreview?.loading)}
          planError={editorPreview?.error ?? null}
          planChecked={Boolean(
            editorPreview && !editorPreview.loading && !editorPreview.error,
          )}
          minPartSeconds={MIN_PART_SECONDS}
          maxParts={MAX_CUSTOM_PARTS}
          onDraftChange={(index, value) =>
            setDurationDraft(editorJob.id, index, value)
          }
          onCommitDuration={(index, raw) =>
            commitCustomDuration(editorJob.id, index, raw)
          }
          onTimelineChange={(next, message, persist) =>
            applyTimelineDurations(editorJob.id, next, message, persist)
          }
          onAddPart={() => addCustomPart(editorJob.id)}
          onRemoveLast={() => removeLastCustomPart(editorJob.id)}
          onClose={closeVisualEditor}
          ref={editorRef}
        />
      ) : null}
    </>
  );
}
