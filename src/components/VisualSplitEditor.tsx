import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { PlannedPart } from "../lib/aacEncode";

export interface VisualSplitRow {
  index: number;
  start: number;
  end: number;
  duration: number;
  isLast: boolean;
  error: string | null;
}

export interface VisualSplitEditorHandle {
  /** Detach the source media element and revoke its URL synchronously. */
  shutdown: () => void;
}

interface VisualSplitEditorProps {
  fileName: string;
  file: File;
  duration: number;
  /** Video is copied into the export, so the player should show the picture. */
  videoKept: boolean;
  format: "aac" | "mp3";
  customDurations: number[];
  rows: VisualSplitRow[];
  draftValues: string[];
  hint: string | null;
  splitError: string | null;
  estimates: number[];
  targetPartBytes: number;
  plannedParts: PlannedPart[] | null;
  planNotices: string[] | null;
  planLoading: boolean;
  planError: string | null;
  planChecked: boolean;
  minPartSeconds: number;
  maxParts: number;
  onDraftChange: (index: number, value: string) => void;
  onCommitDuration: (index: number, raw: string) => void;
  onTimelineChange: (
    next: number[],
    message: string | null,
    persist: boolean,
  ) => void;
  onAddPart: () => void;
  onRemoveLast: () => void;
  onClose: () => void;
}

const zoomOptions: Array<{ label: string; seconds: number }> = [
  { label: "Whole file", seconds: 0 },
  { label: "1 h", seconds: 3600 },
  { label: "10 min", seconds: 600 },
  { label: "1 min", seconds: 60 },
];

const tickIntervals = [
  1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400,
  21600, 43200, 86400,
];

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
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

function bytesToMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function pickTickInterval(viewDuration: number): number {
  for (const interval of tickIntervals) {
    if (viewDuration / interval <= 10) return interval;
  }
  return tickIntervals[tickIntervals.length - 1];
}

function partColors(index: number): {
  bg: string;
  border: string;
  text: string;
  dot: string;
} {
  const hue = (index * 67 + 188) % 360;
  return {
    bg: `hsla(${hue}, 72%, 48%, 0.3)`,
    border: `hsla(${hue}, 82%, 68%, 0.8)`,
    text: `hsl(${hue}, 95%, 87%)`,
    dot: `hsl(${hue}, 82%, 62%)`,
  };
}

const actionButtonClass =
  "rounded-md border border-white/10 bg-white/5 px-2.5 py-1.5 text-[11px] font-semibold text-white/80 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40";

const smallNudgeClass =
  "rounded border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-white/70 transition hover:bg-white/10 disabled:opacity-40";

const VisualSplitEditor = forwardRef<
  VisualSplitEditorHandle,
  VisualSplitEditorProps
>(function VisualSplitEditor(
  {
    fileName,
    file,
    duration,
    videoKept,
    format,
    customDurations,
    rows,
    draftValues,
    hint,
    splitError,
    estimates,
    targetPartBytes,
    plannedParts,
    planNotices,
    planLoading,
    planError,
    planChecked,
    minPartSeconds,
    maxParts,
    onDraftChange,
    onCommitDuration,
    onTimelineChange,
    onAddPart,
    onRemoveLast,
    onClose,
  },
  ref,
) {
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const mediaUrlRef = useRef<string | null>(null);
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const overviewRef = useRef<HTMLDivElement | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [zoomSeconds, setZoomSeconds] = useState(0);
  const [viewStart, setViewStart] = useState(0);
  const [selectedMarker, setSelectedMarker] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const dragRef = useRef<
    | { pointerId: number; kind: "scrub" }
    | {
        pointerId: number;
        kind: "marker";
        index: number;
        startX: number;
        moved: boolean;
      }
    | { pointerId: number; kind: "pan" }
    | null
  >(null);
  const autoPanRafRef = useRef<number | null>(null);
  const pointerClientXRef = useRef(0);
  const viewStartRef = useRef(0);
  const viewDurationRef = useRef(0);
  const applyBoundaryRef = useRef<
    ((index: number, time: number, finalize: boolean) => number | null) | null
  >(null);

  const markerCount = customDurations.length;

  const boundaryAt = useCallback(
    (index: number): number => {
      if (index < 0) return 0;
      if (index < rows.length - 1) return rows[index]?.end ?? 0;
      return duration;
    },
    [rows, duration],
  );

  const boundaries = useMemo(
    () => Array.from({ length: markerCount }, (_, index) => boundaryAt(index)),
    [markerCount, boundaryAt],
  );

  const viewDuration =
    zoomSeconds === 0 ? duration : Math.min(zoomSeconds, duration);
  const maxViewStart = Math.max(0, duration - viewDuration);
  const viewStartClamped = clampNumber(viewStart, 0, maxViewStart);
  const viewEnd = viewStartClamped + viewDuration;
  const tickInterval = pickTickInterval(viewDuration);
  // Keep refs in sync for the auto-pan animation frame loop, which needs the
  // latest view window without restarting the loop on every React render.
  viewStartRef.current = viewStartClamped;
  viewDurationRef.current = viewDuration;

  // The editor plays the original source file, not an encoded part. Creating
  // an object URL from the File is cheap even for multi-hour sources; the
  // browser streams it from disk. Tear the media element down explicitly on
  // close so iOS releases its decoder/read-ahead before encoding starts.
  const detachMedia = useCallback(() => {
    const media = mediaRef.current;
    mediaRef.current = null;
    if (media) {
      try {
        media.pause();
        media.removeAttribute("src");
        media.load();
      } catch {
        /* element already gone */
      }
    }
    if (mediaUrlRef.current) {
      URL.revokeObjectURL(mediaUrlRef.current);
      mediaUrlRef.current = null;
    }
  }, []);

  useImperativeHandle(ref, () => ({ shutdown: detachMedia }), [detachMedia]);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    mediaUrlRef.current = url;
    setMediaUrl(url);
    return () => detachMedia();
  }, [file, detachMedia]);

  const setMediaElement = useCallback((el: HTMLMediaElement | null) => {
    const previous = mediaRef.current;
    if (previous && previous !== el) {
      try {
        previous.pause();
        previous.removeAttribute("src");
        previous.load();
      } catch {
        /* already detached */
      }
    }
    mediaRef.current = el;
  }, []);

  useEffect(() => {
    if (selectedMarker !== null && selectedMarker >= markerCount) {
      setSelectedMarker(null);
    }
  }, [markerCount, selectedMarker]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const followView = useCallback(
    (time: number) => {
      if (zoomSeconds === 0) return;
      const vd = Math.min(zoomSeconds, duration);
      if (vd >= duration - 0.5) return;
      setViewStart((prev) => {
        const start = clampNumber(prev, 0, Math.max(0, duration - vd));
        if (time >= start && time <= start + vd) return start;
        return clampNumber(time - vd / 2, 0, Math.max(0, duration - vd));
      });
    },
    [zoomSeconds, duration],
  );

  const syncMediaTime = useCallback(
    (time: number) => {
      if (!Number.isFinite(time)) return;
      const clamped = clampNumber(time, 0, duration);
      setCurrentTime(clamped);
      followView(clamped);
    },
    [duration, followView],
  );

  // While playing, update the playhead (and follow it when zoomed) more
  // smoothly than the browser's ~4 Hz timeupdate event.
  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      const media = mediaRef.current;
      if (!media) return;
      syncMediaTime(media.currentTime);
    }, 100);
    return () => window.clearInterval(timer);
  }, [playing, syncMediaTime]);

  const seekTo = (time: number) => {
    const next = clampNumber(time, 0, duration);
    setCurrentTime(next);
    followView(next);
    const media = mediaRef.current;
    if (media) {
      try {
        media.currentTime = next;
      } catch {
        /* metadata not loaded yet; the playhead still moves */
      }
    }
  };

  const seekBy = (delta: number) => {
    seekTo(currentTime + delta);
    setNote(null);
  };

  const timeAtClientX = (
    clientX: number,
    element: HTMLElement | null,
    start: number,
    span: number,
  ): number => {
    if (!element) return start;
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0)) return start;
    const fraction = clampNumber((clientX - rect.left) / rect.width, 0, 1);
    return start + fraction * span;
  };

  const boundaryLimits = (index: number) => {
    const left = index === 0 ? 0 : boundaryAt(index - 1);
    const right = boundaryAt(index + 1);
    return {
      left,
      right,
      minTime: Math.ceil(left + minPartSeconds),
      maxTime: Math.floor(right - minPartSeconds),
    };
  };

  const applyBoundary = (
    index: number,
    time: number,
    finalize: boolean,
  ): number | null => {
    if (index < 0 || index >= markerCount) return null;
    const { left, right, minTime, maxTime } = boundaryLimits(index);
    if (maxTime < minTime) {
      if (finalize) {
        setNote(
          `Split ${index + 1} cannot move: the neighbouring parts are already at the ${minPartSeconds}s minimum.`,
        );
      }
      return null;
    }
    const rounded = Math.round(time);
    const target = clampNumber(rounded, minTime, maxTime);
    const next = [...customDurations];
    next[index] = target - left;
    if (index + 1 < markerCount) {
      next[index + 1] = right - target;
    }
    const unchanged =
      next.length === customDurations.length &&
      next.every((value, i) => value === customDurations[i]);
    if (finalize) {
      const clampedNote =
        rounded !== target
          ? ` (closest allowed spot; ${minPartSeconds}s minimum per part)`
          : "";
      onTimelineChange(
        next,
        `split ${index + 1} moved to ${secondsToClock(
          target,
        )}${clampedNote} — part ${index + 1} and part ${index + 2} adjusted`,
        true,
      );
      setNote(null);
    } else if (!unchanged) {
      onTimelineChange(next, null, false);
    }
    return target;
  };
  applyBoundaryRef.current = applyBoundary;

  const stopMarkerAutoPan = useCallback(() => {
    if (autoPanRafRef.current !== null) {
      window.cancelAnimationFrame(autoPanRafRef.current);
      autoPanRafRef.current = null;
    }
  }, []);

  useEffect(() => stopMarkerAutoPan, [stopMarkerAutoPan]);

  // While a marker is dragged to the left/right edge of a zoomed timeline,
  // scroll the view in that direction so long recordings can be edited without
  // repeatedly dropping the marker, panning, and grabbing it again.
  const startMarkerAutoPan = () => {
    if (autoPanRafRef.current !== null) return;
    let lastTimestamp = performance.now();
    const tick = (timestamp: number) => {
      autoPanRafRef.current = null;
      const drag = dragRef.current;
      if (!drag || drag.kind !== "marker" || !drag.moved) return;
      const bar = barRef.current;
      const vd = viewDurationRef.current;
      if (!bar || !(vd > 0)) return;
      const maxStart = Math.max(0, duration - vd);
      if (!(maxStart > 0.001)) return;
      const rect = bar.getBoundingClientRect();
      if (!(rect.width > 0)) return;
      const edgeZone = Math.max(28, rect.width * 0.09);
      const x = pointerClientXRef.current;
      let direction = 0;
      let intensity = 0;
      if (x < rect.left + edgeZone && viewStartRef.current > 0.001) {
        direction = -1;
        intensity = clampNumber(1 - (x - rect.left) / edgeZone, 0, 1);
      } else if (
        x > rect.right - edgeZone &&
        viewStartRef.current < maxStart - 0.001
      ) {
        direction = 1;
        intensity = clampNumber(1 - (rect.right - x) / edgeZone, 0, 1);
      }
      if (direction === 0) return;
      const dt = Math.min(0.05, Math.max(0, (timestamp - lastTimestamp) / 1000));
      lastTimestamp = timestamp;
      // About 44% of the visible window per second at full edge speed: fast
      // enough to travel, slow enough to stop where intended.
      const delta = direction * vd * 0.44 * intensity * dt;
      const nextStart = clampNumber(
        viewStartRef.current + delta,
        0,
        maxStart,
      );
      if (Math.abs(nextStart - viewStartRef.current) > 0.0001) {
        viewStartRef.current = nextStart;
        setViewStart(nextStart);
        const time = timeAtClientX(x, bar, nextStart, vd);
        applyBoundaryRef.current?.(drag.index, time, false);
      }
      autoPanRafRef.current = window.requestAnimationFrame(tick);
    };
    autoPanRafRef.current = window.requestAnimationFrame(tick);
  };

  const onMarkerPointerDown = (
    event: ReactPointerEvent<HTMLButtonElement>,
    index: number,
  ) => {
    event.stopPropagation();
    event.preventDefault();
    stopMarkerAutoPan();
    pointerClientXRef.current = event.clientX;
    setSelectedMarker(index);
    setNote(null);
    dragRef.current = {
      pointerId: event.pointerId,
      kind: "marker",
      index,
      startX: event.clientX,
      moved: false,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* synthetic events have no active pointer */
    }
  };

  const onMarkerPointerMove = (
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== "marker" || drag.pointerId !== event.pointerId) {
      return;
    }
    pointerClientXRef.current = event.clientX;
    if (!drag.moved && Math.abs(event.clientX - drag.startX) < 4) return;
    drag.moved = true;
    const time = timeAtClientX(
      event.clientX,
      barRef.current,
      viewStartRef.current,
      viewDurationRef.current,
    );
    applyBoundary(drag.index, time, false);
    startMarkerAutoPan();
  };

  const onMarkerPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== "marker" || drag.pointerId !== event.pointerId) {
      return;
    }
    stopMarkerAutoPan();
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* not captured */
    }
    if (drag.moved) {
      pointerClientXRef.current = event.clientX;
      const time = timeAtClientX(
        event.clientX,
        barRef.current,
        viewStartRef.current,
        viewDurationRef.current,
      );
      applyBoundary(drag.index, time, true);
    }
  };

  const onBarPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setNote(null);
    dragRef.current = { pointerId: event.pointerId, kind: "scrub" };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* synthetic events have no active pointer */
    }
    seekTo(
      timeAtClientX(
        event.clientX,
        barRef.current,
        viewStartClamped,
        viewDuration,
      ),
    );
  };

  const onBarPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== "scrub" || drag.pointerId !== event.pointerId) {
      return;
    }
    seekTo(
      timeAtClientX(
        event.clientX,
        barRef.current,
        viewStartClamped,
        viewDuration,
      ),
    );
  };

  const onBarPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== "scrub" || drag.pointerId !== event.pointerId) {
      return;
    }
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* not captured */
    }
    seekTo(
      timeAtClientX(
        event.clientX,
        barRef.current,
        viewStartClamped,
        viewDuration,
      ),
    );
  };

  const panToOverviewX = (clientX: number) => {
    if (!(viewDuration < duration - 0.5)) return;
    const time = timeAtClientX(clientX, overviewRef.current, 0, duration);
    setViewStart(
      clampNumber(time - viewDuration / 2, 0, Math.max(0, duration - viewDuration)),
    );
  };

  const onOverviewPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragRef.current = { pointerId: event.pointerId, kind: "pan" };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* synthetic events have no active pointer */
    }
    panToOverviewX(event.clientX);
  };

  const onOverviewPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== "pan" || drag.pointerId !== event.pointerId) {
      return;
    }
    panToOverviewX(event.clientX);
  };

  const onOverviewPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== "pan" || drag.pointerId !== event.pointerId) {
      return;
    }
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* not captured */
    }
    panToOverviewX(event.clientX);
  };

  const applyZoom = (seconds: number) => {
    setZoomSeconds(seconds);
    const vd = seconds === 0 ? duration : Math.min(seconds, duration);
    const maxStart = Math.max(0, duration - vd);
    setViewStart(clampNumber(currentTime - vd / 2, 0, maxStart));
    setNote(null);
  };

  const panBy = (delta: number) => {
    setViewStart((prev) =>
      clampNumber(clampNumber(prev, 0, maxViewStart) + delta, 0, maxViewStart),
    );
    setNote(null);
  };

  const setSplitAtPlayhead = () => {
    if (selectedMarker === null || selectedMarker >= markerCount) {
      setNote("Tap a split marker on the timeline first.");
      return;
    }
    const { minTime, maxTime } = boundaryLimits(selectedMarker);
    if (maxTime < minTime) {
      setNote(
        `Split ${selectedMarker + 1} cannot move: the neighbouring parts are already at the ${minPartSeconds}s minimum.`,
      );
      return;
    }
    const time = Math.round(currentTime);
    const target = clampNumber(time, minTime, maxTime);
    if (target !== time) {
      setNote(
        `Playhead ${secondsToClock(
          time,
        )} is outside Split ${selectedMarker + 1}'s allowed range — using ${secondsToClock(
          target,
        )} (${minPartSeconds}s minimum per part).`,
      );
    } else {
      setNote(
        `Split ${selectedMarker + 1} set to the playhead at ${secondsToClock(
          target,
        )}.`,
      );
    }
    applyBoundary(selectedMarker, time, true);
  };

  const insertSplitAtPlayhead = () => {
    if (customDurations.length >= maxParts - 1) {
      setNote(`Maximum ${maxParts} parts per file.`);
      return;
    }
    const time = Math.round(currentTime);
    let cursor = 0;
    for (let part = 0; part <= customDurations.length; part += 1) {
      const start = cursor;
      const isLast = part === customDurations.length;
      const rawDuration = customDurations[part];
      const end = isLast
        ? duration
        : start + (Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0);
      if (!isLast) cursor = end;
      if (end < start) continue;
      if (time < start - 0.5 || time > end + 0.5) continue;
      if (
        time - start < minPartSeconds - 0.05 ||
        end - time < minPartSeconds - 0.05
      ) {
        setNote(
          `Playhead ${secondsToClock(
            time,
          )} is too close to a split boundary — every part needs at least ${minPartSeconds}s.`,
        );
        return;
      }
      const next = [...customDurations];
      if (isLast) {
        next.push(time - start);
      } else {
        next.splice(part, 1, time - start, end - time);
      }
      const selected = part;
      onTimelineChange(
        next,
        `inserted a split at ${secondsToClock(time)} — ${
          next.length
        } editable part${next.length === 1 ? "" : "s"} + final remainder`,
        true,
      );
      setSelectedMarker(selected);
      setNote(
        `Inserted Split ${selected + 1} at ${secondsToClock(
          time,
        )} — now ${next.length + 1} parts.`,
      );
      return;
    }
    setNote(
      `Playhead ${secondsToClock(
        time,
      )} is outside the current parts — adjust a part first.`,
    );
  };

  const deleteSelectedMarker = () => {
    if (selectedMarker === null || selectedMarker >= markerCount) {
      setNote("Tap a split marker on the timeline first.");
      return;
    }
    const index = selectedMarker;
    let next: number[];
    let message: string;
    if (index === markerCount - 1) {
      next = customDurations.slice(0, -1);
      message = `removed split ${index + 1} — merged part ${
        index + 1
      } with the final remainder; ${next.length} editable part${
        next.length === 1 ? "" : "s"
      } + final remainder`;
    } else {
      next = [...customDurations];
      next.splice(
        index,
        2,
        (customDurations[index] ?? 0) + (customDurations[index + 1] ?? 0),
      );
      message = `removed split ${index + 1} — merged parts ${index + 1} and ${
        index + 2
      }; ${next.length} editable part${
        next.length === 1 ? "" : "s"
      } + final remainder`;
    }
    onTimelineChange(next, message, true);
    setSelectedMarker(null);
    setNote(`Removed Split ${index + 1}.`);
  };

  const ticks = useMemo(() => {
    if (!(viewDuration > 0)) return [];
    const first = Math.ceil((viewStartClamped - 0.0001) / tickInterval) * tickInterval;
    const list: number[] = [];
    for (
      let time = first;
      time <= viewEnd + 0.0001 && list.length < 24;
      time += tickInterval
    ) {
      if (time >= viewStartClamped - 0.0001) list.push(time);
    }
    return list;
  }, [viewDuration, viewStartClamped, viewEnd, tickInterval]);

  const positionPercent = (time: number): number =>
    ((time - viewStartClamped) / viewDuration) * 100;

  const playheadVisible =
    currentTime >= viewStartClamped - 0.001 && currentTime <= viewEnd + 0.001;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/80 p-3 backdrop-blur-sm sm:p-4"
      style={{
        paddingTop: "max(0.75rem, env(safe-area-inset-top))",
        paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))",
        paddingLeft: "max(0.75rem, env(safe-area-inset-left))",
        paddingRight: "max(0.75rem, env(safe-area-inset-right))",
      }}
      role="dialog"
      aria-modal="true"
      aria-label={`Visual split editor for ${fileName}`}
    >
      <div className="my-0 w-full max-w-4xl rounded-2xl border border-white/10 bg-[#0a1424] p-4 shadow-2xl sm:my-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-white/90">
              Visual split editor
            </h2>
            <p className="truncate text-[11px] text-white/45">
              {fileName} · {secondsToClock(duration)} · preview plays the
              original source (gain is not applied here)
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close editor"
            className="min-h-11 shrink-0 rounded-lg border border-white/15 bg-white/10 px-5 text-base font-semibold leading-none text-white/90 transition hover:bg-white/15 active:bg-white/20"
          >
            Close
          </button>
        </div>

        <div className="mt-3 rounded-xl border border-white/10 bg-black/35 p-2">
          {mediaUrl ? (
            videoKept ? (
              <video
                ref={setMediaElement}
                src={mediaUrl}
                controls
                playsInline
                preload="metadata"
                className="max-h-[42vh] w-full rounded-lg bg-black"
                onLoadedMetadata={(event) =>
                  syncMediaTime(event.currentTarget.currentTime)
                }
                onTimeUpdate={(event) =>
                  syncMediaTime(event.currentTarget.currentTime)
                }
                onSeeking={(event) =>
                  syncMediaTime(event.currentTarget.currentTime)
                }
                onSeeked={(event) =>
                  syncMediaTime(event.currentTarget.currentTime)
                }
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onEnded={() => setPlaying(false)}
              />
            ) : (
              <audio
                ref={setMediaElement}
                src={mediaUrl}
                controls
                preload="metadata"
                className="w-full"
                onLoadedMetadata={(event) =>
                  syncMediaTime(event.currentTarget.currentTime)
                }
                onTimeUpdate={(event) =>
                  syncMediaTime(event.currentTarget.currentTime)
                }
                onSeeking={(event) =>
                  syncMediaTime(event.currentTarget.currentTime)
                }
                onSeeked={(event) =>
                  syncMediaTime(event.currentTarget.currentTime)
                }
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onEnded={() => setPlaying(false)}
              />
            )
          ) : (
            <p className="px-1 py-2 text-[11px] text-white/40">
              Loading source preview…
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span
              className="font-mono text-sm font-semibold text-cyan-200"
              data-playhead-time="true"
              aria-label={`Playhead time for ${fileName}`}
            >
              {secondsToClock(currentTime)}
            </span>
            <span className="mr-2 font-mono text-[11px] text-white/40">
              / {secondsToClock(duration)}
            </span>
            <button
              type="button"
              onClick={() => seekBy(-30)}
              className={smallNudgeClass}
            >
              −30s
            </button>
            <button
              type="button"
              onClick={() => seekBy(-5)}
              className={smallNudgeClass}
            >
              −5s
            </button>
            <button
              type="button"
              onClick={() => seekBy(5)}
              className={smallNudgeClass}
            >
              +5s
            </button>
            <button
              type="button"
              onClick={() => seekBy(30)}
              className={smallNudgeClass}
            >
              +30s
            </button>
            <span
              className="ml-auto font-mono text-[11px] text-white/50"
              data-selected-split="true"
            >
              {selectedMarker === null
                ? "No split selected"
                : `Split ${selectedMarker + 1} at ${secondsToClock(
                    boundaries[selectedMarker] ?? 0,
                  )}`}
            </span>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[11px] text-white/45">Timeline zoom:</span>
          {zoomOptions.map((option) => {
            const disabled =
              option.seconds !== 0 && option.seconds >= duration - 0.5;
            const active =
              zoomSeconds === option.seconds ||
              (zoomSeconds === 0 && option.seconds === 0);
            return (
              <button
                key={option.seconds}
                type="button"
                onClick={() => applyZoom(option.seconds)}
                disabled={disabled}
                aria-pressed={active}
                className={`rounded-md border px-2 py-1 text-[11px] transition disabled:cursor-not-allowed disabled:opacity-30 ${
                  active
                    ? "border-cyan-300/60 bg-cyan-500/30 text-cyan-100"
                    : "border-white/10 bg-white/5 text-white/65 hover:bg-white/10"
                }`}
              >
                {option.label}
              </button>
            );
          })}
          {maxViewStart > 0 ? (
            <>
              <button
                type="button"
                onClick={() => panBy(-viewDuration * 0.75)}
                disabled={viewStartClamped <= 0.001}
                className={smallNudgeClass}
                aria-label="Pan timeline earlier"
              >
                ◀
              </button>
              <button
                type="button"
                onClick={() => panBy(viewDuration * 0.75)}
                disabled={viewStartClamped >= maxViewStart - 0.001}
                className={smallNudgeClass}
                aria-label="Pan timeline later"
              >
                ▶
              </button>
              <button
                type="button"
                onClick={() => {
                  setViewStart(
                    clampNumber(
                      currentTime - viewDuration / 2,
                      0,
                      maxViewStart,
                    ),
                  );
                  setNote(null);
                }}
                className={smallNudgeClass}
              >
                Center on playhead
              </button>
            </>
          ) : null}
        </div>

        <div className="mt-2">
          <div
            ref={barRef}
            data-timeline-bar="true"
            className="relative h-28 w-full touch-none select-none overflow-hidden rounded-lg border border-white/10 bg-black/50"
            onPointerDown={onBarPointerDown}
            onPointerMove={onBarPointerMove}
            onPointerUp={onBarPointerUp}
            onPointerCancel={onBarPointerUp}
          >
            {rows.map((row) => {
              const start = clampNumber(row.start, 0, duration);
              const end = clampNumber(
                row.isLast ? duration : row.end,
                0,
                duration,
              );
              const visibleStart = Math.max(start, viewStartClamped);
              const visibleEnd = Math.min(end, viewEnd);
              if (visibleEnd <= visibleStart) return null;
              const left = ((visibleStart - viewStartClamped) / viewDuration) * 100;
              const width =
                ((visibleEnd - visibleStart) / viewDuration) * 100;
              const colors = partColors(row.index);
              const showLabel = width > 5.5;
              const showDuration = width > 15;
              return (
                <div
                  key={row.index}
                  data-part-band={row.index}
                  className="pointer-events-none absolute inset-y-0 flex items-center justify-center overflow-hidden border-r"
                  style={{
                    left: `${left}%`,
                    width: `${width}%`,
                    backgroundColor: colors.bg,
                    borderRightColor: colors.border,
                  }}
                >
                  {showLabel ? (
                    <span
                      className="whitespace-nowrap px-1 text-center text-[10px] font-semibold leading-tight"
                      style={{ color: colors.text }}
                    >
                      Part {row.index + 1}
                      {showDuration ? (
                        <span className="block font-mono text-[9px] font-normal opacity-80">
                          {formatDurationInput(row.duration)}
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </div>
              );
            })}

            {videoKept && planChecked && plannedParts
              ? plannedParts.slice(0, -1).map((part, index) => {
                  if (
                    part.end < viewStartClamped ||
                    part.end > viewEnd
                  ) {
                    return null;
                  }
                  return (
                    <div
                      key={`planned-${index}`}
                      data-planned-marker={index}
                      className="pointer-events-none absolute inset-y-0 z-10 border-l border-dashed border-amber-300/80"
                      style={{ left: `${positionPercent(part.end)}%` }}
                      title={`Actual keyframe boundary for Part ${index + 1}: ${secondsToClock(
                        part.end,
                      )}`}
                    />
                  );
                })
              : null}

            {ticks.map((tick) => {
              const pct = positionPercent(tick);
              const align =
                pct < 4 ? "translateX(0)" : pct > 96 ? "translateX(-100%)" : "translateX(-50%)";
              return (
                <div
                  key={`tick-${tick}`}
                  className="pointer-events-none absolute bottom-0 z-10 flex flex-col items-center"
                  style={{ left: `${pct}%`, transform: align }}
                >
                  <span className="text-[9px] leading-none text-white/45">
                    {secondsToClock(tick)}
                  </span>
                  <span className="mt-0.5 h-1.5 border-l border-white/25" />
                </div>
              );
            })}

            {playheadVisible ? (
              <div
                className="pointer-events-none absolute inset-y-0 z-20 w-0 border-l-2 border-cyan-300"
                style={{ left: `${positionPercent(currentTime)}%` }}
              >
                <span className="absolute -left-1.5 top-0 h-0 w-0 border-x-4 border-t-[6px] border-x-transparent border-t-cyan-300" />
              </div>
            ) : null}

            {boundaries.map((boundary, index) => {
              const selected = selectedMarker === index;
              // Keep the selected marker mounted even if auto-pan or clamping
              // carries its line out of the visible window mid-drag, so the
              // captured pointer is not lost.
              if (
                !selected &&
                (boundary < viewStartClamped - 0.001 ||
                  boundary > viewEnd + 0.001)
              ) {
                return null;
              }
              const colors = partColors(index);
              return (
                <button
                  key={`marker-${index}`}
                  type="button"
                  data-marker={index}
                  aria-label={`Split ${index + 1} at ${secondsToClock(
                    boundary,
                  )} for ${fileName}`}
                  aria-pressed={selected}
                  onPointerDown={(event) => onMarkerPointerDown(event, index)}
                  onPointerMove={onMarkerPointerMove}
                  onPointerUp={onMarkerPointerUp}
                  onPointerCancel={onMarkerPointerUp}
                  onClick={() => {
                    setSelectedMarker(index);
                  }}
                  className={`absolute inset-y-0 z-30 flex w-8 -translate-x-1/2 touch-none select-none cursor-ew-resize items-start justify-center focus:outline-none ${
                    selected ? "z-40" : ""
                  }`}
                  style={{ left: `${positionPercent(boundary)}%` }}
                >
                  <span
                    className={`pointer-events-none absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 ${
                      selected ? "bg-amber-300" : "bg-white/70"
                    }`}
                  />
                  <span
                    className={`pointer-events-none relative mt-1 flex h-5 min-w-5 items-center justify-center rounded-full border px-1 font-mono text-[10px] font-bold shadow ${
                      selected
                        ? "border-amber-200 bg-amber-400 text-black"
                        : "border-white/60 bg-slate-900 text-white"
                    }`}
                    style={
                      selected ? undefined : { borderColor: colors.border }
                    }
                  >
                    {index + 1}
                  </span>
                </button>
              );
            })}
          </div>

          {viewDuration < duration - 0.5 ? (
            <div className="mt-1.5">
              <p className="mb-0.5 text-[10px] text-white/35">
                Overview — {secondsToClock(viewStartClamped)}–
                {secondsToClock(viewEnd)} shown; drag to pan
              </p>
              <div
                ref={overviewRef}
                data-overview-bar="true"
                className="relative h-5 w-full touch-none select-none overflow-hidden rounded border border-white/10 bg-black/50"
                onPointerDown={onOverviewPointerDown}
                onPointerMove={onOverviewPointerMove}
                onPointerUp={onOverviewPointerUp}
                onPointerCancel={onOverviewPointerUp}
              >
                {rows.map((row) => {
                  const start = clampNumber(row.start, 0, duration);
                  const end = clampNumber(
                    row.isLast ? duration : row.end,
                    0,
                    duration,
                  );
                  if (end <= start) return null;
                  return (
                    <div
                      key={`overview-${row.index}`}
                      className="pointer-events-none absolute inset-y-0"
                      style={{
                        left: `${(start / duration) * 100}%`,
                        width: `${((end - start) / duration) * 100}%`,
                        backgroundColor: partColors(row.index).bg,
                      }}
                    />
                  );
                })}
                <div
                  className="pointer-events-none absolute inset-y-0 border-x-2 border-cyan-300 bg-cyan-300/15"
                  style={{
                    left: `${(viewStartClamped / duration) * 100}%`,
                    width: `${(viewDuration / duration) * 100}%`,
                  }}
                />
                <div
                  className="pointer-events-none absolute inset-y-0 w-0 border-l border-amber-300"
                  style={{ left: `${(currentTime / duration) * 100}%` }}
                />
              </div>
            </div>
          ) : null}

          <p className="mt-1.5 text-[10px] leading-relaxed text-white/35">
            Tap or drag the timeline to move the playhead. Drag a numbered split
            marker to move that boundary: only the two neighbouring parts
            change; earlier and later boundaries stay put. Tap a marker to
            select it.
          </p>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={setSplitAtPlayhead}
            disabled={selectedMarker === null}
            className={actionButtonClass}
            title="Move the selected split marker to the current playhead"
          >
            Set split at playhead
          </button>
          <button
            type="button"
            onClick={insertSplitAtPlayhead}
            disabled={customDurations.length >= maxParts - 1}
            className={actionButtonClass}
            title="Insert a new split at the current playhead"
          >
            Insert split at playhead
          </button>
          <button
            type="button"
            onClick={deleteSelectedMarker}
            disabled={selectedMarker === null}
            className={actionButtonClass}
            title="Delete the selected split marker and merge its two parts"
          >
            Delete split
          </button>
          <button
            type="button"
            onClick={() => {
              setNote(null);
              onAddPart();
            }}
            disabled={customDurations.length >= maxParts - 1}
            className={actionButtonClass}
          >
            Add part
          </button>
          <button
            type="button"
            onClick={() => {
              setNote(null);
              onRemoveLast();
            }}
            disabled={customDurations.length === 0}
            className={actionButtonClass}
          >
            Remove last
          </button>
        </div>

        {note ? (
          <p className="mt-2 rounded-md border border-amber-400/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200">
            {note}
          </p>
        ) : null}
        {hint ? (
          <p className="mt-2 text-[11px] text-amber-300">{hint}</p>
        ) : null}
        {format === "aac" && splitError ? (
          <p className="mt-2 text-[11px] text-red-300">
            Split invalid: {splitError} — fix it before processing.
          </p>
        ) : null}
        {format === "mp3" ? (
          <p className="mt-2 text-[11px] text-white/40">
            MP3 exports one file; custom splits apply only to AAC output
            (invalid custom boxes do not block MP3).
          </p>
        ) : null}

        <div className="mt-4">
          <h3 className="text-xs font-semibold text-white/70">Parts</h3>
          <div className="mt-1.5 space-y-1.5">
            {rows.map((row) => {
              const estimate = estimates[row.index] ?? 0;
              const oversized = estimate > targetPartBytes;
              const shownDraft =
                draftValues[row.index] ?? formatDurationInput(row.duration);
              return (
                <div
                  key={row.index}
                  className="rounded-md border border-white/5 bg-black/35 px-2 py-1.5"
                >
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="w-11 shrink-0 text-white/50">
                      Part {row.index + 1}
                    </span>
                    {row.isLast ? (
                      <span
                        className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 font-mono text-white/70"
                        aria-label={`Final part duration for ${fileName}`}
                      >
                        {formatDurationInput(row.duration)}
                      </span>
                    ) : (
                      <input
                        type="text"
                        inputMode="text"
                        value={shownDraft}
                        aria-label={`Part ${
                          row.index + 1
                        } duration for ${fileName}`}
                        onChange={(event) => {
                          setNote(null);
                          onDraftChange(row.index, event.target.value);
                        }}
                        onBlur={(event) =>
                          onCommitDuration(row.index, event.currentTarget.value)
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            event.currentTarget.blur();
                          }
                        }}
                        className="w-16 rounded border border-white/10 bg-black/50 px-1.5 py-0.5 font-mono text-white/80"
                      />
                    )}
                    <span className="text-white/40">
                      {secondsToClock(row.start)}–{secondsToClock(row.end)}
                      {row.isLast ? " · final (remainder)" : ""}
                    </span>
                    {row.duration > 0 ? (
                      <span
                        className={
                          oversized ? "text-amber-300" : "text-white/35"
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
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-white/35">
            Boxes are mm:ss or h:mm:ss (bare numbers = minutes). Editing a box
            copies that length to later boxes; earlier parts stay put and the
            final part takes the rest. Minimum {minPartSeconds}s per part.
          </p>
        </div>

        {videoKept ? (
          <div className="mt-3 text-[11px]">
            {!planChecked ? (
              planLoading ? (
                <p className="text-white/40">Checking video keyframes…</p>
              ) : null
            ) : planError ? (
              <p className="text-amber-300">{planError}</p>
            ) : planNotices && planNotices.length > 0 ? (
              <div className="space-y-0.5 text-amber-200/90">
                <p className="text-white/45">
                  Video splits snap to the nearest keyframe:
                </p>
                {planNotices.map((notice, i) => (
                  <p key={i}>{notice}</p>
                ))}
                {plannedParts && plannedParts.length > 0 ? (
                  <p className="text-white/40">
                    Actual:{" "}
                    {plannedParts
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
              <p className="text-white/35">
                Video boundaries already line up with keyframes.
              </p>
            )}
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 pb-1">
          <p className="text-[11px] leading-relaxed text-white/35">
            Changes apply to the part boxes and saved draft immediately. Playing
            the preview uses the original unadjusted source. Close this editor
            before pressing Process queue.
          </p>
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 shrink-0 rounded-lg border border-cyan-400/40 bg-cyan-500/20 px-6 text-base font-semibold leading-none text-cyan-100 transition hover:bg-cyan-500/30 active:bg-cyan-500/40"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
});

export default VisualSplitEditor;
