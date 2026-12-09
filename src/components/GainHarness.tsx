import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";

/**
 * Gain harness — the smallest possible Web Audio test.
 *
 * Deliberately does NOT use the app engines, the silent anchor, OPFS/IndexedDB,
 * the zustand store, thumbnails, or the main player's MediaSession code. One
 * <audio> element, one file at a time, and a route switch:
 *
 *   native      -> element.volume only (iOS ignores it; desktop honors it)
 *   web-audio   -> createMediaElementSource -> GainNode -> destination
 *
 * The point is to bisect the Safari 27 GainNode bugs: if this page fails, the
 * problem is Web Audio itself. If it stays clean, the bug is in the app layer.
 */

type Route = "native" | "web-audio";
type SeekMode = "in-place" | "pause-resume" | "rebuild";
type SessionChoice = "playback" | "transient" | "unset";

interface ContextInfo {
  state: string;
  sampleRate: number;
  baseLatency: number;
  outputLatency: number;
}

const MAX_LOGS = 300;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function latency(value: number | undefined): string {
  return typeof value === "number" && value > 0
    ? `${Math.round(value * 1000)} ms`
    : "n/a";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readAudioSessionType(): string {
  try {
    const nav = navigator as Navigator & {
      audioSession?: { type?: string };
    };
    return nav.audioSession?.type ?? "unset";
  } catch {
    return "unset";
  }
}

function setAudioSessionType(choice: SessionChoice): string {
  try {
    const nav = navigator as Navigator & {
      audioSession?: { type?: string };
    };
    if (!nav.audioSession) return "navigator.audioSession unavailable";
    if (choice === "unset") {
      return "audioSession.type cannot be cleared at runtime — reload the page to return to the UA default";
    }
    nav.audioSession.type = choice;
    return `audioSession.type -> ${choice}`;
  } catch (error) {
    return `audioSession.type failed: ${String(error)}`;
  }
}

const buttonClass =
  "rounded-lg border border-white/10 bg-white/10 px-3 py-2 text-xs font-semibold text-white/80 transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40";

const activeButtonClass =
  "rounded-lg border border-cyan-400/40 bg-cyan-500/20 px-3 py-2 text-xs font-semibold text-cyan-200";

export default function GainHarness() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const fileRef = useRef<File | null>(null);
  const fileIndexRef = useRef(0);
  const gainValueRef = useRef(0.5);
  const lastTimeLogRef = useRef(0);
  const lastGainLogRef = useRef(0);
  const pendingSeekRef = useRef<number | null>(null);
  const pendingAutoplayRef = useRef(false);
  const resumeSeekRef = useRef(false);
  const autoPlayRef = useRef(false);
  const seekStartedAtRef = useRef(0);
  const resumeDelayRef = useRef(40);

  const [route, setRoute] = useState<Route>("native");
  const [seekMode, setSeekMode] = useState<SeekMode>("in-place");
  const [resumeDelay, setResumeDelay] = useState(40);
  const [engineKey, setEngineKey] = useState(0);
  const [gain, setGain] = useState(0.5);
  const [files, setFiles] = useState<File[]>([]);
  const [fileIndex, setFileIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [contextInfo, setContextInfo] = useState<ContextInfo | null>(null);
  const [elementVolume, setElementVolume] = useState(1);
  const [sessionChoice, setSessionChoice] = useState<SessionChoice>(() => {
    const current = readAudioSessionType();
    return current === "transient"
      ? "transient"
      : current === "playback"
        ? "playback"
        : "unset";
  });
  const [sessionActual, setSessionActual] = useState(() => readAudioSessionType());
  const [mediaSessionOn, setMediaSessionOn] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);

  const log = useCallback((message: string) => {
    const line = `[${new Date().toLocaleTimeString()}] ${message}`;
    setLogs((previous) => [...previous.slice(-(MAX_LOGS - 1)), line]);
  }, []);

  useEffect(() => {
    const box = logBoxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [logs]);

  useEffect(() => {
    log(`gain harness ready — audioSession.type=${readAudioSessionType()}`);
    log(`UA: ${navigator.userAgent}`);
  }, [log]);

  const applyGain = useCallback((value: number) => {
    const next = clamp01(value);
    const element = audioRef.current;
    const node = gainNodeRef.current;
    if (node) {
      try {
        node.gain.value = next;
      } catch {
        /* ignore */
      }
      // The Web Audio graph owns the level; keep the element at unity.
      try {
        if (element) element.volume = 1;
      } catch {
        /* ignore */
      }
      return;
    }
    if (element) {
      try {
        element.volume = next;
      } catch {
        /* ignore */
      }
    }
  }, []);

  const loadFile = useCallback(
    (file: File, index: number, autoplay = false) => {
      fileRef.current = file;
      fileIndexRef.current = index;
      setFileIndex(index);

      const element = audioRef.current;
      if (!element) {
        log(`selected ${file.name}; engine not ready yet — will load after rebuild`);
        return;
      }

      const previousUrl = objectUrlRef.current;
      const url = URL.createObjectURL(file);
      objectUrlRef.current = url;
      element.src = url;
      element.load();
      if (previousUrl) URL.revokeObjectURL(previousUrl);

      setCurrentTime(0);
      setDuration(0);
      log(
        `${autoplay ? "swap" : "load"} ${file.name} (${formatBytes(file.size)}) via blob URL` +
          (autoplay ? " — preserving play intent" : ""),
      );

      if (autoplay) {
        void element
          .play()
          .then(() => log("swap autoplay resolved"))
          .catch((error) => log(`swap autoplay rejected: ${String(error)}`));
      }
    },
    [log],
  );

  // One element + one graph per run. Changing route or pressing Rebuild creates a
  // fresh element, because createMediaElementSource() cannot be un-routed.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const element = document.createElement("audio");
    element.controls = true;
    element.preload = "auto";
    element.setAttribute("playsinline", "true");
    element.setAttribute("webkit-playsinline", "true");
    element.className = "w-full";
    host.replaceChildren(element);
    audioRef.current = element;

    let alive = true;
    let context: AudioContext | null = null;
    let source: MediaElementAudioSourceNode | null = null;
    let gainNode: GainNode | null = null;

    const logIfAlive = (message: string) => {
      if (alive) log(message);
    };

    const updateContextInfo = () => {
      if (!alive || !context) return;
      setContextInfo({
        state: context.state,
        sampleRate: context.sampleRate,
        baseLatency: context.baseLatency,
        outputLatency: context.outputLatency,
      });
    };

    const onContextStateChange = () => {
      if (!alive || !context) return;
      updateContextInfo();
      logIfAlive(`web-audio state: ${context.state}`);
    };

    const resumeContext = () => {
      if (!context || context.state === "running") return;
      void context
        .resume()
        .then(() => {
          if (!alive) return;
          updateContextInfo();
          logIfAlive(`web-audio resumed (${context?.state})`);
        })
        .catch((error) => logIfAlive(`web-audio resume failed: ${String(error)}`));
    };

    if (route === "web-audio") {
      const AudioContextCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;

      if (!AudioContextCtor) {
        logIfAlive("web-audio: no AudioContext in this browser — staying native");
        try {
          element.volume = gainValueRef.current;
        } catch {
          /* ignore */
        }
      } else {
        try {
          context = new AudioContextCtor({ latencyHint: "interactive" });
          source = context.createMediaElementSource(element);
          gainNode = context.createGain();
          gainNode.gain.value = gainValueRef.current;
          source.connect(gainNode).connect(context.destination);
          try {
            element.volume = 1;
          } catch {
            /* ignore */
          }
          contextRef.current = context;
          sourceRef.current = source;
          gainNodeRef.current = gainNode;
          context.addEventListener("statechange", onContextStateChange);
          element.addEventListener("play", resumeContext);
          updateContextInfo();
          logIfAlive(
            `web-audio graph attached (${context.state}, ${Math.round(
              context.sampleRate,
            )} Hz, base ${latency(context.baseLatency)}, output ${latency(
              context.outputLatency,
            )})`,
          );
        } catch (error) {
          logIfAlive(
            `web-audio attach failed: ${String(error)} — falling back to element.volume`,
          );
          try {
            source?.disconnect();
          } catch {
            /* ignore */
          }
          try {
            gainNode?.disconnect();
          } catch {
            /* ignore */
          }
          if (context && context.state !== "closed") {
            void context.close().catch(() => {
              /* ignore */
            });
          }
          context = null;
          source = null;
          gainNode = null;
          contextRef.current = null;
          sourceRef.current = null;
          gainNodeRef.current = null;
          setContextInfo(null);
          try {
            element.volume = gainValueRef.current;
          } catch {
            /* ignore */
          }
        }
      }
    } else {
      try {
        element.volume = gainValueRef.current;
      } catch {
        /* ignore */
      }
      setContextInfo(null);
      logIfAlive(
        `native path: element.volume ${Math.round(
          gainValueRef.current * 100,
        )}% (iOS ignores this)`,
      );
    }

    const onLoadedMetadata = () => {
      if (!alive) return;
      setDuration(Number.isFinite(element.duration) ? element.duration : 0);
      logIfAlive(
        `loadedmetadata: duration ${
          Number.isFinite(element.duration) ? element.duration.toFixed(2) : "?"
        }s`,
      );

      // Rebuild-seek mode: the new element/graph loads from 0, then jumps to
      // the requested target. Wait for seeked before playing so the tap sees a
      // fresh element that has already settled at the target.
      const pending = pendingSeekRef.current;
      if (pending !== null) {
        pendingSeekRef.current = null;
        const autoplay = pendingAutoplayRef.current;
        pendingAutoplayRef.current = false;
        const target = Math.max(
          0,
          Math.min(element.duration - 0.05, pending),
        );
        logIfAlive(`rebuild seek applying ${target.toFixed(2)}s`);
        const resumeAfterSeek = () => {
          if (!alive) return;
          if (autoplay) {
            void element
              .play()
              .then(() => logIfAlive("rebuild seek autoplay resolved"))
              .catch((error) =>
                logIfAlive(`rebuild seek autoplay rejected: ${String(error)}`),
              );
          }
        };
        if (Math.abs(element.currentTime - target) < 0.01) {
          logIfAlive("rebuild seek target is already 0 — no seek event needed");
          resumeAfterSeek();
        } else {
          const onSeekedOnce = () => {
            element.removeEventListener("seeked", onSeekedOnce);
            resumeAfterSeek();
          };
          element.addEventListener("seeked", onSeekedOnce, { once: true });
          element.currentTime = target;
        }
      }
    };
    const onDurationChange = () => {
      if (!alive) return;
      setDuration(Number.isFinite(element.duration) ? element.duration : 0);
    };
    const onTimeUpdate = () => {
      if (!alive) return;
      setCurrentTime(element.currentTime);
      const now = performance.now();
      if (now - lastTimeLogRef.current > 2000) {
        lastTimeLogRef.current = now;
        logIfAlive(
          `timeupdate ${element.currentTime.toFixed(2)}s / ${
            Number.isFinite(element.duration) ? element.duration.toFixed(2) : "?"
          }s`,
        );
      }
    };
    const onPlay = () => {
      if (!alive) return;
      setIsPlaying(true);
      const who = autoPlayRef.current ? "auto-resume" : "user";
      logIfAlive(
        `play @ ${element.currentTime.toFixed(2)}s (${route}, ${who})`,
      );
    };
    const onPause = () => {
      if (!alive) return;
      setIsPlaying(false);
      logIfAlive(`pause @ ${element.currentTime.toFixed(2)}s`);
    };
    const onSeeking = () => {
      if (!alive) return;
      seekStartedAtRef.current = performance.now();
      logIfAlive(`seeking -> ${element.currentTime.toFixed(2)}s`);
    };
    const onSeeked = () => {
      if (!alive) return;
      setCurrentTime(element.currentTime);
      const took = seekStartedAtRef.current
        ? Math.round(performance.now() - seekStartedAtRef.current)
        : 0;
      seekStartedAtRef.current = 0;
      logIfAlive(
        `seeked @ ${element.currentTime.toFixed(2)}s${
          took ? ` (${took}ms)` : ""
        }`,
      );
    };
    const onEnded = () => {
      if (alive) logIfAlive("ended");
    };
    const onError = () => {
      if (!alive) return;
      const error = element.error;
      logIfAlive(
        `error: code=${error?.code ?? "?"} ${error?.message ?? ""}`.trim(),
      );
    };
    const onWaiting = () => {
      if (alive) logIfAlive("waiting (buffer)");
    };
    const onStalled = () => {
      if (alive) logIfAlive("stalled");
    };
    const onVolumeChange = () => {
      if (alive) setElementVolume(element.volume);
    };

    element.addEventListener("loadedmetadata", onLoadedMetadata);
    element.addEventListener("durationchange", onDurationChange);
    element.addEventListener("timeupdate", onTimeUpdate);
    element.addEventListener("play", onPlay);
    element.addEventListener("pause", onPause);
    element.addEventListener("seeking", onSeeking);
    element.addEventListener("seeked", onSeeked);
    element.addEventListener("ended", onEnded);
    element.addEventListener("error", onError);
    element.addEventListener("waiting", onWaiting);
    element.addEventListener("stalled", onStalled);
    element.addEventListener("volumechange", onVolumeChange);

    if (fileRef.current) {
      loadFile(fileRef.current, fileIndexRef.current);
    } else {
      logIfAlive("no file loaded — choose one above");
    }

    return () => {
      alive = false;
      element.removeEventListener("loadedmetadata", onLoadedMetadata);
      element.removeEventListener("durationchange", onDurationChange);
      element.removeEventListener("timeupdate", onTimeUpdate);
      element.removeEventListener("play", onPlay);
      element.removeEventListener("pause", onPause);
      element.removeEventListener("seeking", onSeeking);
      element.removeEventListener("seeked", onSeeked);
      element.removeEventListener("ended", onEnded);
      element.removeEventListener("error", onError);
      element.removeEventListener("waiting", onWaiting);
      element.removeEventListener("stalled", onStalled);
      element.removeEventListener("volumechange", onVolumeChange);
      element.removeEventListener("play", resumeContext);
      try {
        element.pause();
      } catch {
        /* ignore */
      }
      try {
        element.removeAttribute("src");
        element.load();
      } catch {
        /* ignore */
      }
      element.remove();
      if (audioRef.current === element) audioRef.current = null;

      try {
        source?.disconnect();
      } catch {
        /* ignore */
      }
      try {
        gainNode?.disconnect();
      } catch {
        /* ignore */
      }
      if (context && context.state !== "closed") {
        void context.close().catch(() => {
          /* ignore */
        });
      }
      if (contextRef.current === context) contextRef.current = null;
      if (sourceRef.current === source) sourceRef.current = null;
      if (gainNodeRef.current === gainNode) gainNodeRef.current = null;

      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }

      setContextInfo(null);
      setIsPlaying(false);
      setCurrentTime(0);
      setDuration(0);
    };
  }, [route, engineKey, log, loadFile]);

  const clearPendingSeek = () => {
    pendingSeekRef.current = null;
    pendingAutoplayRef.current = false;
    resumeSeekRef.current = false;
  };

  const onFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    if (selected.length === 0) return;
    clearPendingSeek();
    setFiles(selected);
    setFileIndex(0);
    fileIndexRef.current = 0;
    log(
      `selected ${selected.length} file(s): ${selected
        .map((file) => file.name)
        .join(", ")}`,
    );
    loadFile(selected[0], 0);
  };

  const onGain = (value: number) => {
    const next = clamp01(value);
    gainValueRef.current = next;
    setGain(next);
    applyGain(next);
    const now = performance.now();
    if (now - lastGainLogRef.current > 400) {
      lastGainLogRef.current = now;
      log(
        `gain -> ${Math.round(next * 100)}% (${
          route === "web-audio"
            ? "GainNode"
            : "element.volume; iOS ignores this"
        })`,
      );
    }
  };

  const togglePlay = useCallback(async () => {
    const element = audioRef.current;
    if (!element) return;
    if (!element.src) {
      log("pick a file first");
      return;
    }
    if (!element.paused) {
      element.pause();
      return;
    }

    const context = contextRef.current;
    if (context && context.state !== "running") {
      try {
        await context.resume();
        log(`web-audio context resumed (${context.state})`);
      } catch (error) {
        log(`web-audio context resume failed: ${String(error)}`);
      }
    }

    try {
      await element.play();
      log("play() resolved");
    } catch (error) {
      log(`play() rejected: ${String(error)}`);
    }
  }, [log]);

  const seekTo = useCallback(
    (time: number) => {
      const element = audioRef.current;
      if (!element || !Number.isFinite(element.duration) || element.duration <= 0) {
        log("seek ignored: no duration yet");
        return;
      }
      const target = Math.max(0, Math.min(element.duration - 0.05, time));
      const wasPlaying = !element.paused;

      if (seekMode === "pause-resume") {
        if (resumeSeekRef.current) {
          log(
            `pause→seek ignored: previous seek still settling (${target.toFixed(
              2,
            )}s)`,
          );
          return;
        }

        if (!wasPlaying) {
          // Already paused — just jump; no resume needed.
          element.currentTime = target;
          log(`seek -> ${target.toFixed(2)}s (was paused)`);
          return;
        }

        if (Math.abs(element.currentTime - target) < 0.01) {
          log(`pause→seek skipped: already at ${target.toFixed(2)}s`);
          return;
        }

        resumeSeekRef.current = true;
        const startedAt = performance.now();
        const delay = Math.max(0, Math.min(1000, resumeDelayRef.current));
        log(
          `pause→seek -> ${target.toFixed(2)}s (wasPlaying=true); same element, resume delay ${delay}ms`,
        );

        let settled = false;
        let watcher = 0;

        const resume = (reason: string) => {
          if (!element.paused) return; // user already resumed; don't double up
          if (audioRef.current !== element) return;
          autoPlayRef.current = true;
          void element
            .play()
            .then(() => log(`pause→seek resume resolved (${reason})`))
            .catch((error) =>
              log(`pause→seek resume rejected (${reason}): ${String(error)}`),
            )
            .finally(() => {
              autoPlayRef.current = false;
            });
        };

        const finish = (reason: string) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(watcher);
          element.removeEventListener("seeked", onSeekedLocal);
          resumeSeekRef.current = false;
          if (audioRef.current !== element) return;
          const waited = Math.round(performance.now() - startedAt);
          log(`pause→seek ready (${reason}) after ${waited}ms; resuming`);
          if (delay === 0) {
            resume(reason);
          } else {
            window.setTimeout(() => resume(reason), delay);
          }
        };

        const onSeekedLocal = () => finish("seeked");
        element.addEventListener("seeked", onSeekedLocal, { once: true });

        watcher = window.setTimeout(() => {
          if (settled) return;
          log(
            "pause→seek still waiting for seeked after 1000ms — leaving it paused until the seek lands (big file?)",
          );
        }, 1000);

        element.pause();
        element.currentTime = target;
        return;
      }

      if (seekMode === "rebuild") {
        pendingSeekRef.current = target;
        pendingAutoplayRef.current = wasPlaying;
        log(
          `rebuild seek -> ${target.toFixed(2)}s (wasPlaying=${wasPlaying}); fresh element + graph`,
        );
        setEngineKey((key) => key + 1);
        return;
      }

      element.currentTime = target;
      log(`seek -> ${target.toFixed(2)}s`);
    },
    [log, seekMode],
  );

  const seekBy = useCallback(
    (delta: number) => {
      const element = audioRef.current;
      if (!element) return;
      seekTo(element.currentTime + delta);
    },
    [log, seekTo],
  );

  const nextFile = () => {
    if (files.length < 2) {
      log("select 2+ files to test a src swap");
      return;
    }
    clearPendingSeek();
    const next = (fileIndexRef.current + 1) % files.length;
    const wasPlaying = audioRef.current ? !audioRef.current.paused : false;
    log(`next file -> ${files[next].name} (wasPlaying=${wasPlaying})`);
    loadFile(files[next], next, wasPlaying);
  };

  const changeRoute = (next: Route) => {
    if (next === route) return;
    clearPendingSeek();
    log(`route -> ${next} (rebuilding element; position resets)`);
    setRoute(next);
  };

  const changeSeekMode = (next: SeekMode) => {
    if (next === seekMode) return;
    clearPendingSeek();
    log(`seek mode -> ${next}`);
    setSeekMode(next);
  };

  const changeSession = (choice: SessionChoice) => {
    setSessionChoice(choice);
    const message = setAudioSessionType(choice);
    log(message);
    setSessionActual(readAudioSessionType());
  };

  useEffect(() => {
    if (!mediaSessionOn || !("mediaSession" in navigator)) return;
    const mediaSession = navigator.mediaSession;

    const title =
      fileRef.current?.name.replace(/\.[^.]+$/, "") || "Gain harness";
    try {
      mediaSession.metadata = new MediaMetadata({
        title,
        artist: "Web Audio gain test",
        album: "Gain harness",
      });
    } catch {
      /* ignore */
    }

    const handlers: Array<
      [
        MediaSessionAction,
        ((details: MediaSessionActionDetails) => void) | null,
      ]
    > = [
      ["play", () => void togglePlay()],
      ["pause", () => audioRef.current?.pause()],
      ["seekbackward", (details) => seekBy(-(details.seekOffset ?? 10))],
      ["seekforward", (details) => seekBy(details.seekOffset ?? 10)],
      [
        "seekto",
        (details) => {
          if (typeof details.seekTime === "number") seekTo(details.seekTime);
        },
      ],
      ["previoustrack", null],
      ["nexttrack", null],
    ];

    for (const [action, handler] of handlers) {
      try {
        mediaSession.setActionHandler(action, handler);
      } catch {
        /* ignore */
      }
    }
    log("MediaSession: play/pause/seek handlers installed");

    return () => {
      for (const [action] of handlers) {
        try {
          mediaSession.setActionHandler(action, null);
        } catch {
          /* ignore */
        }
      }
      try {
        mediaSession.metadata = null;
      } catch {
        /* ignore */
      }
      try {
        mediaSession.playbackState = "none";
      } catch {
        /* ignore */
      }
      log("MediaSession: handlers cleared");
    };
  }, [mediaSessionOn, log, seekBy, seekTo, togglePlay]);

  useEffect(() => {
    if (!mediaSessionOn || !("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
    } catch {
      /* ignore */
    }
  }, [isPlaying, mediaSessionOn]);

  useEffect(() => {
    if (!mediaSessionOn || !("mediaSession" in navigator)) return;
    const element = audioRef.current;
    if (!element || !Number.isFinite(element.duration) || element.duration <= 0) {
      return;
    }
    try {
      navigator.mediaSession.setPositionState({
        duration: element.duration,
        playbackRate: element.playbackRate || 1,
        position: Math.max(0, Math.min(element.currentTime, element.duration)),
      });
    } catch {
      /* ignore */
    }
  }, [currentTime, duration, mediaSessionOn]);

  useEffect(() => {
    if (!mediaSessionOn || !("mediaSession" in navigator)) return;
    const title =
      fileRef.current?.name.replace(/\.[^.]+$/, "") || "Gain harness";
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist: "Web Audio gain test",
        album: "Gain harness",
      });
    } catch {
      /* ignore */
    }
  }, [fileIndex, mediaSessionOn]);

  const dumpState = () => {
    const element = audioRef.current;
    if (!element) {
      log("state dump: no audio element");
      return;
    }
    const context = contextRef.current;
    const node = gainNodeRef.current;
    const ranges: string[] = [];
    try {
      for (let i = 0; i < element.buffered.length; i += 1) {
        ranges.push(
          `${element.buffered.start(i).toFixed(1)}-${element.buffered
            .end(i)
            .toFixed(1)}`,
        );
      }
    } catch {
      /* ignore */
    }
    const error = element.error;
    const decoded = (
      element as HTMLAudioElement & {
        webkitAudioDecodedByteCount?: number;
      }
    ).webkitAudioDecodedByteCount;
    log(
      `state: paused=${element.paused} readyState=${element.readyState} networkState=${
        element.networkState
      } duration=${
        Number.isFinite(element.duration) ? element.duration.toFixed(2) : "?"
      } currentTime=${element.currentTime.toFixed(2)} volume=${element.volume} muted=${
        element.muted
      } rate=${element.playbackRate} error=${
        error ? `${error.code}:${error.message}` : "none"
      } decodedBytes=${decoded ?? "n/a"} ctx=${
        context?.state ?? "none"
      } gain=${node ? node.gain.value.toFixed(2) : "n/a"} buffered=${
        ranges.join(", ") || "none"
      }`,
    );
  };

  const copyLog = async () => {
    try {
      await navigator.clipboard.writeText(logs.join("\n"));
      log("log copied to clipboard");
    } catch (error) {
      log(`copy failed: ${String(error)}`);
    }
  };

  const currentFile = files[fileIndex] ?? fileRef.current;

  return (
    <div className="grid gap-6 lg:grid-cols-[1.05fr_0.95fr]">
      <div className="space-y-5">
        <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-white/80">
                1. Minimal Web Audio test
              </h2>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-white/50">
                One <code className="text-cyan-300">&lt;audio&gt;</code> element,
                one file, no anchor and no app engine. Compare the native path
                with the Web Audio graph on the same file.
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => changeRoute("native")}
                className={route === "native" ? activeButtonClass : buttonClass}
              >
                Native
              </button>
              <button
                type="button"
                onClick={() => changeRoute("web-audio")}
                className={
                  route === "web-audio" ? activeButtonClass : buttonClass
                }
              >
                Web Audio
              </button>
            </div>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <label className="block text-xs font-medium text-white/60">
              Audio file(s)
              <input
                type="file"
                multiple
                accept="audio/*,video/*"
                onChange={onFiles}
                className="mt-1 block w-full text-xs text-white/60 file:mr-3 file:rounded-md file:border-0 file:bg-white/10 file:px-3 file:py-2 file:text-xs file:font-semibold file:text-white/80 hover:file:bg-white/20"
              />
            </label>
            <div className="text-xs text-white/50">
              <p className="font-medium text-white/60">Current file</p>
              <p className="mt-1 truncate">
                {currentFile
                  ? `${currentFile.name} (${formatBytes(currentFile.size)})`
                  : "none loaded"}
              </p>
              <p className="mt-1">
                Route:{" "}
                <span
                  className={
                    route === "web-audio"
                      ? "text-cyan-300"
                      : "text-emerald-300"
                  }
                >
                  {route}
                </span>
              </p>
            </div>
          </div>

          <div ref={hostRef} className="mt-4" />
          <p className="mt-1 text-[11px] leading-relaxed text-white/40">
            The bar above is the browser's native &lt;audio controls&gt;, not part
            of this harness. When routed, its mute/volume buttons act on{" "}
            <code>element.volume</code>, which iOS ignores; use the Gain slider.
            Its speed menu changes <code>playbackRate</code> and still works.
            Dragging that scrubber pauses while you drag, which is why it does
            not reproduce the seek-while-playing repeat.
          </p>

          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" onClick={() => void togglePlay()} className={buttonClass}>
              {isPlaying ? "Pause" : "Play"}
            </button>
            <button type="button" onClick={() => seekBy(-10)} className={buttonClass}>
              −10s
            </button>
            <button type="button" onClick={() => seekBy(10)} className={buttonClass}>
              +10s
            </button>
            <button
              type="button"
              onClick={() => seekTo(duration / 2)}
              className={buttonClass}
              disabled={duration <= 0}
            >
              Seek 50%
            </button>
            <button type="button" onClick={nextFile} className={buttonClass}>
              Next file (swap src)
            </button>
            <button
              type="button"
              onClick={() => {
                clearPendingSeek();
                log("rebuild engine (fresh element + graph)");
                setEngineKey((key) => key + 1);
              }}
              className={buttonClass}
            >
              Rebuild engine
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="text-xs font-medium text-white/60">
              Seek mode
              <select
                value={seekMode}
                onChange={(event) =>
                  changeSeekMode(event.target.value as SeekMode)
                }
                className="mt-1 block rounded-md border border-white/10 bg-black/40 px-2 py-1.5 text-xs text-white/80"
              >
                <option value="in-place">in-place currentTime</option>
                <option value="pause-resume">
                  pause → seek → resume (same element)
                </option>
                <option value="rebuild">rebuild element + graph at target</option>
              </select>
            </label>
            <label className="text-xs font-medium text-white/60">
              Resume delay: {resumeDelay}ms
              <input
                type="range"
                min={0}
                max={300}
                step={10}
                value={resumeDelay}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  resumeDelayRef.current = next;
                  setResumeDelay(next);
                }}
                className="mt-1 block w-40 accent-cyan-400"
              />
            </label>
            <p className="max-w-md text-[11px] leading-relaxed text-white/40">
              <strong className="text-white/60">pause → seek → resume</strong>{" "}
              keeps the same element and graph, but pauses, jumps, waits for{" "}
              <code>seeked</code>, optionally waits the{" "}
              <strong className="text-white/60">resume delay</strong>, then plays.
              Resuming only after <code>seeked</code> is what avoids the repeat,
              so do not expect the button to unpause before the seek lands.
              <br />
              <span className="text-amber-200/70">
                Only the app buttons and lock-screen (MediaSession) seeks use this
                path. Dragging the native bar below is not wrapped and will still
                repeat — that control does not exist in the real app.
              </span>
            </p>
          </div>

          <div className="mt-4">
            <div className="flex items-center justify-between text-xs text-white/60">
              <span>Gain</span>
              <span className="font-mono text-white/80">
                {Math.round(gain * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={Math.round(gain * 100)}
              onChange={(event) => onGain(Number(event.target.value) / 100)}
              className="mt-2 w-full accent-cyan-400"
              aria-label="Gain"
            />
            <p className="mt-1 text-xs text-white/40">
              {route === "web-audio"
                ? "Applied on the GainNode. Check that 50% and 0% are actually quieter."
                : "Applied to element.volume. iOS silently ignores this; desktop honors it."}
            </p>
          </div>
        </section>

        <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <h2 className="text-sm font-semibold text-white/80">
            2. Environment
          </h2>
          <div className="mt-3 grid gap-2 text-xs text-white/60 sm:grid-cols-2">
            <div>
              Context:{" "}
              <span className="font-mono text-white/80">
                {contextInfo ? contextInfo.state : "none (native)"}
              </span>
            </div>
            <div>
              Latency:{" "}
              <span className="font-mono text-white/80">
                {contextInfo
                  ? `base ${latency(contextInfo.baseLatency)}, output ${latency(
                      contextInfo.outputLatency,
                    )}`
                  : "n/a"}
              </span>
            </div>
            <div>
              Sample rate:{" "}
              <span className="font-mono text-white/80">
                {contextInfo ? `${Math.round(contextInfo.sampleRate)} Hz` : "n/a"}
              </span>
            </div>
            <div>
              element.volume:{" "}
              <span className="font-mono text-white/80">
                {elementVolume.toFixed(2)}
              </span>
            </div>
            <div>
              Time:{" "}
              <span className="font-mono text-white/80">
                {currentTime.toFixed(2)}s / {duration.toFixed(2)}s
              </span>
            </div>
            <div>
              audioSession.type:{" "}
              <span className="font-mono text-white/80">{sessionActual}</span>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-end gap-3">
            <label className="text-xs font-medium text-white/60">
              audioSession.type
              <select
                value={sessionChoice}
                onChange={(event) =>
                  changeSession(event.target.value as SessionChoice)
                }
                className="mt-1 block rounded-md border border-white/10 bg-black/40 px-2 py-1.5 text-xs text-white/80"
              >
                <option value="playback">playback (main app)</option>
                <option value="transient">transient</option>
                <option value="unset">unset (needs reload)</option>
              </select>
            </label>
            <label className="flex items-center gap-2 text-xs text-white/60">
              <input
                type="checkbox"
                checked={mediaSessionOn}
                onChange={(event) => setMediaSessionOn(event.target.checked)}
                className="accent-cyan-400"
              />
              MediaSession handlers
            </label>
            <button
              type="button"
              onClick={dumpState}
              className={buttonClass}
            >
              Dump state
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className={buttonClass}
            >
              Reload page
            </button>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-white/40">
            audioSession.type is global and cannot be cleared at runtime. Reload
            after changing it or after leaving another tab that set it. Keep
            MediaSession off for the first baseline run, then turn it on to test
            the lock screen.
          </p>
        </section>

        <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <h2 className="text-sm font-semibold text-white/80">
            3. Test order (stop at the first failure)
          </h2>
          <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-xs leading-relaxed text-white/60">
            <li>
              <strong className="text-white/80">Native:</strong> play, seek while
              playing, pause → seek → play, then swap to a second file.
            </li>
            <li>
              <strong className="text-white/80">Web Audio:</strong> repeat the
              same steps with the graph enabled. This is the failing step: seek
              while playing repeats the file start.
            </li>
            <li>
              <strong className="text-white/80">Pause-seek attempt:</strong>{" "}
              switch Seek mode to <code>pause → seek → resume (same element)</code>
              , then press +10s / 50% while playing. Use the app buttons or the
              lock screen only — <em>not</em> the native bar. Read the log:{" "}
              <code>pause→seek ready (seeked) after Nms</code>,{" "}
              <code>play @ … (web-audio, auto-resume)</code>, and{" "}
              <code>seeked @ … (Nms)</code>. If a seek takes seconds, the element
              stays paused on purpose until it lands; that is not a failed
              resume. A <code>play @ … (user)</code> line means the resume came
              from a tap, not the harness.
            </li>
            <li>
              <strong className="text-white/80">Resume delay:</strong> if
              auto-resume is flaky, raise the delay (try 0, 40, 100, 200 ms) and
              repeat the same button seeks. This tests whether resuming too soon
              after <code>seeked</code> is the trigger.
            </li>
            <li>
              <strong className="text-white/80">Rebuild-seek attempt:</strong>{" "}
              only if pause-seek still fails. Switch Seek mode to{" "}
              <code>rebuild element + graph at target</code> to confirm the repeat
              is gone, but note it is not shippable: ear-piercers, 1 s stalls,
              and the audio session dies on the lock screen.
            </li>
            <li>
              <strong className="text-white/80">Large file:</strong> load a
              100 MB+ file, play, seek, and press <strong>Dump state</strong> in
              both Native and Web Audio. Native should stay <code>readyState=4</code>
              ; under Web Audio check whether <code>readyState</code> drops to
              <code>1</code> after a seek.
            </li>
            <li>
              <strong className="text-white/80">Lock screen:</strong> enable
              MediaSession, play, lock the phone, seek and pause/resume from the
              lock screen.
            </li>
            <li>
              <strong className="text-white/80">PWA:</strong> install this test
              app and repeat the Web Audio steps in standalone mode. Also test a
              paused seek with the custom +10s button, not just the native
              scrubber.
            </li>
          </ol>
        </section>
      </div>

      <div className="flex min-h-[520px] flex-col rounded-2xl border border-white/10 bg-black/40">
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <h2 className="text-sm font-semibold text-white/80">Harness log</h2>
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
        <div
          ref={logBoxRef}
          className="flex-1 space-y-1 overflow-y-auto px-4 py-3 font-mono text-[11px] leading-relaxed text-cyan-200/90"
        >
          {logs.length === 0 && (
            <p className="text-white/30">
              Pick a file, then play. The log records route, context state,
              latency, seeks, play/pause, src swaps, and errors.
            </p>
          )}
          {logs.map((entry, index) => (
            <div key={`${index}-${entry}`} className="whitespace-pre-wrap break-words">
              {entry}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
