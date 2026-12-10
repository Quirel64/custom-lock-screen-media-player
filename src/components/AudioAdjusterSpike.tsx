import { useCallback, useRef, useState } from "react";
import { Mp3Encoder } from "@breezystack/lamejs";

/**
 * Feasibility spike for a future "audio adjuster" tool.
 *
 * Goal: prove that iOS Safari can decode a file, apply a permanent gain, and
 * produce a NEW playable file without using a MediaElementAudioSource tap (the
 * API that broke Web Audio playback). Everything here is offline:
 *   File -> decodeAudioData -> AudioBuffer -> scale samples -> WAV / MP3 -> <audio>
 *
 * This deliberately does not touch OPFS, IndexedDB, the zustand store, or the
 * main player engine. It only answers: can we bake a level into a file on the
 * phone, and what format/size/time does that cost?
 */

const buttonClass =
  "rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs font-semibold text-white/80 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40";
const primaryClass =
  "rounded-lg border border-cyan-400/40 bg-cyan-500/20 px-3 py-2 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/30 disabled:cursor-not-allowed disabled:opacity-40";

function writeWav(channels: Int16Array[], sampleRate: number): Blob {
  const numChannels = channels.length;
  const numFrames = channels[0]?.length ?? 0;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeString = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  const interleaved = new Int16Array(buffer, 44, numFrames * numChannels);
  let offset = 0;
  for (let frame = 0; frame < numFrames; frame += 1) {
    for (let channel = 0; channel < numChannels; channel += 1) {
      interleaved[offset] = channels[channel][frame];
      offset += 1;
    }
  }

  return new Blob([buffer], { type: "audio/wav" });
}

function scaleToInt16(data: Float32Array, gain: number): Int16Array {
  const out = new Int16Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    let sample = data[i] * gain;
    if (sample > 1) sample = 1;
    else if (sample < -1) sample = -1;
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

function bytesToMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export default function AudioAdjusterSpike() {
  const fileRef = useRef<File | null>(null);
  const bufferRef = useRef<AudioBuffer | null>(null);
  const outputUrlRef = useRef<string | null>(null);

  const [fileInfo, setFileInfo] = useState<{
    name: string;
    size: number;
  } | null>(null);
  const [gain, setGain] = useState(1);
  const [decoded, setDecoded] = useState<{
    duration: number;
    sampleRate: number;
    channels: number;
    frames: number;
    decodeMs: number;
  } | null>(null);
  const [output, setOutput] = useState<{
    url: string;
    kind: "wav" | "mp3";
    size: number;
    encodeMs: number;
    gain: number;
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);

  const log = useCallback((message: string) => {
    const line = `[${new Date().toLocaleTimeString()}] ${message}`;
    setLogs((prev) => [...prev.slice(-300), line]);
  }, []);

  const revokeOutput = () => {
    if (outputUrlRef.current) {
      URL.revokeObjectURL(outputUrlRef.current);
      outputUrlRef.current = null;
    }
  };

  const onFiles = (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    fileRef.current = file;
    bufferRef.current = null;
    revokeOutput();
    setDecoded(null);
    setOutput(null);
    setFileInfo({ name: file.name, size: file.size });
    log(`selected ${file.name} (${bytesToMb(file.size)})`);

    // Metadata-only probe to estimate decoded Float32 memory before we commit.
    const url = URL.createObjectURL(file);
    const probe = document.createElement("audio");
    probe.preload = "metadata";
    probe.src = url;
    probe.onloadedmetadata = () => {
      const duration = probe.duration;
      const estMb = (duration * 44100 * 2 * 4) / (1024 * 1024);
      log(
        `metadata: ${duration.toFixed(1)}s; estimated decoded PCM ~${estMb.toFixed(
          0,
        )} MB at 44.1 kHz stereo float32`,
      );
      if (estMb > 600) {
        log(
          "WARNING: likely too large to decode on iPhone — expect an out-of-memory failure",
        );
      }
      URL.revokeObjectURL(url);
    };
    probe.onerror = () => {
      log("metadata probe failed (the file may still decode)");
      URL.revokeObjectURL(url);
    };
  };

  const decode = async () => {
    const file = fileRef.current;
    if (!file) {
      log("choose a file first");
      return;
    }
    setBusy("decode");
    log("decoding (OfflineAudioContext.decodeAudioData)…");
    const started = performance.now();
    try {
      const arrayBuffer = await file.arrayBuffer();
      log(`read ${bytesToMb(arrayBuffer.byteLength)} into memory`);
      const context = new OfflineAudioContext(1, 1, 44100);
      const audioBuffer = await context.decodeAudioData(arrayBuffer);
      const decodeMs = Math.round(performance.now() - started);
      bufferRef.current = audioBuffer;
      setDecoded({
        duration: audioBuffer.duration,
        sampleRate: audioBuffer.sampleRate,
        channels: audioBuffer.numberOfChannels,
        frames: audioBuffer.length,
        decodeMs,
      });
      log(
        `decoded in ${decodeMs}ms: ${audioBuffer.duration.toFixed(
          1,
        )}s, ${audioBuffer.numberOfChannels}ch, ${
          audioBuffer.sampleRate
        } Hz, ${audioBuffer.length} frames`,
      );
    } catch (error) {
      log(`decode FAILED: ${String(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const exportWav = async () => {
    const buffer = bufferRef.current;
    if (!buffer) {
      log("decode first");
      return;
    }
    setBusy("wav");
    log(`exporting WAV at ${Math.round(gain * 100)}%…`);
    const started = performance.now();
    try {
      await yieldToUi();
      const channels: Int16Array[] = [];
      for (let c = 0; c < buffer.numberOfChannels; c += 1) {
        channels.push(scaleToInt16(buffer.getChannelData(c), gain));
      }
      const blob = writeWav(channels, buffer.sampleRate);
      const encodeMs = Math.round(performance.now() - started);
      revokeOutput();
      const url = URL.createObjectURL(blob);
      outputUrlRef.current = url;
      setOutput({ url, kind: "wav", size: blob.size, encodeMs, gain });
      log(`WAV ready in ${encodeMs}ms: ${bytesToMb(blob.size)}`);
    } catch (error) {
      log(`WAV export FAILED: ${String(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const exportMp3 = async () => {
    const buffer = bufferRef.current;
    if (!buffer) {
      log("decode first");
      return;
    }
    setBusy("mp3");
    log(`encoding MP3 at ${Math.round(gain * 100)}% (lamejs 192 kbps)…`);
    const started = performance.now();
    try {
      const channels = Math.min(2, buffer.numberOfChannels);
      const left = scaleToInt16(buffer.getChannelData(0), gain);
      const right =
        channels > 1 ? scaleToInt16(buffer.getChannelData(1), gain) : null;
      const encoder = new Mp3Encoder(channels, buffer.sampleRate, 192);
      const parts: Uint8Array<ArrayBuffer>[] = [];
      const blockSize = 1152 * 20;
      for (let i = 0; i < left.length; i += blockSize) {
        const chunk = encoder.encodeBuffer(
          left.subarray(i, i + blockSize),
          right ? right.subarray(i, i + blockSize) : undefined,
        );
        if (chunk.length) parts.push(Uint8Array.from(chunk));
        if (i % (blockSize * 25) === 0) {
          await yieldToUi();
        }
      }
      const flush = encoder.flush();
      if (flush.length) parts.push(Uint8Array.from(flush));
      const blob = new Blob(parts, { type: "audio/mpeg" });
      const encodeMs = Math.round(performance.now() - started);
      revokeOutput();
      const url = URL.createObjectURL(blob);
      outputUrlRef.current = url;
      setOutput({ url, kind: "mp3", size: blob.size, encodeMs, gain });
      log(`MP3 ready in ${encodeMs}ms: ${bytesToMb(blob.size)}`);
    } catch (error) {
      log(`MP3 encode FAILED: ${String(error)}`);
    } finally {
      setBusy(null);
    }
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
      log("WebCodecs AudioEncoder: not available in this browser");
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

  return (
    <div className="grid gap-6 lg:grid-cols-[1.05fr_0.95fr]">
      <div className="space-y-5">
        <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <h2 className="text-sm font-semibold text-white/80">
            1. Offline decode + gain spike
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-white/50">
            Proves that we can bake a level into a file on iOS <em>without</em>{" "}
            <code>createMediaElementSource</code>. Pick a track, decode it,
            export WAV and MP3 at a gain, then play the generated file below.
            Nothing here touches the main app engine.
          </p>

          <label className="mt-4 inline-flex cursor-pointer items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs font-semibold text-white/80 hover:bg-white/10">
            Choose audio file
            <input
              type="file"
              accept="audio/*,video/*,.mp4,.m4a,.mp3,.wav,.ogg,.flac"
              className="hidden"
              onChange={(event) => onFiles(event.target.files)}
            />
          </label>
          {fileInfo ? (
            <p className="mt-2 text-xs text-white/60">
              <span className="font-mono text-white/80">{fileInfo.name}</span>{" "}
              ({bytesToMb(fileInfo.size)})
            </p>
          ) : (
            <p className="mt-2 text-xs text-white/40">No file selected.</p>
          )}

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
              max={200}
              step={5}
              value={Math.round(gain * 100)}
              onChange={(event) => setGain(Number(event.target.value) / 100)}
              className="mt-1 w-full accent-cyan-400"
            />
            <div className="mt-2 flex flex-wrap gap-2">
              {[0.5, 0.75, 1, 1.5].map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setGain(value)}
                  className={buttonClass}
                >
                  {Math.round(value * 100)}%
                </button>
              ))}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void decode()}
              disabled={busy !== null || !fileInfo}
              className={primaryClass}
            >
              {busy === "decode" ? "Decoding…" : "Decode"}
            </button>
            <button
              type="button"
              onClick={() => void exportWav()}
              disabled={busy !== null || !decoded}
              className={buttonClass}
            >
              {busy === "wav" ? "Exporting…" : "Export WAV"}
            </button>
            <button
              type="button"
              onClick={() => void exportMp3()}
              disabled={busy !== null || !decoded}
              className={buttonClass}
            >
              {busy === "mp3" ? "Encoding…" : "Export MP3"}
            </button>
            <button
              type="button"
              onClick={() => void probeCodecs()}
              disabled={busy !== null}
              className={buttonClass}
            >
              Probe codecs
            </button>
          </div>

          {decoded ? (
            <div className="mt-4 space-y-1 rounded-lg border border-white/10 bg-black/30 p-3 text-xs text-white/60">
              <div>
                decoded: {decoded.duration.toFixed(2)}s ·{" "}
                {decoded.channels}ch · {decoded.sampleRate} Hz ·{" "}
                {decoded.frames} frames
              </div>
              <div>decode time: {decoded.decodeMs}ms</div>
            </div>
          ) : null}

          {output ? (
            <div className="mt-4 space-y-2 rounded-lg border border-emerald-400/30 bg-emerald-500/10 p-3">
              <div className="text-xs text-emerald-100">
                {output.kind.toUpperCase()} at {Math.round(output.gain * 100)}%
                — {bytesToMb(output.size)} — encoded in {output.encodeMs}ms
              </div>
              <audio controls src={output.url} className="w-full" />
              <a
                href={output.url}
                download={`adjusted-${Math.round(
                  output.gain * 100,
                )}%-${fileInfo?.name ?? "audio"}.${output.kind}`}
                className="inline-block text-xs text-emerald-200 underline"
              >
                Download {output.kind.toUpperCase()}
              </a>
            </div>
          ) : null}
        </section>

        <section className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <h2 className="text-sm font-semibold text-white/80">
            2. What the result means
          </h2>
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-xs leading-relaxed text-white/60">
            <li>
              <strong className="text-white/80">Decode OK:</strong> iOS can read
              the file into PCM offline. This is a different API path from the
              broken <code>MediaElementAudioSource</code> tap.
            </li>
            <li>
              <strong className="text-white/80">WAV plays clean:</strong> the core
              concept works. The question is then only output size/format.
            </li>
            <li>
              <strong className="text-white/80">MP3 encodes in reasonable time:</strong>{" "}
              the tool is practical. Watch the encode time and output size on the
              phone.
            </li>
            <li>
              <strong className="text-white/80">Large file fails / OOM:</strong>{" "}
              decoded PCM is held entirely in memory. A 5-hour compilation cannot
              be adjusted this way; a normal song can.
            </li>
          </ul>
          <p className="mt-3 text-xs leading-relaxed text-white/40">
            Test on iPhone Safari <em>and</em> the installed PWA. Use a normal song
            first, then the big file to see where decode breaks. Change the gain,
            re-export, and confirm the generated file really is quieter/louder.
          </p>
        </section>
      </div>

      <div className="flex min-h-[520px] flex-col rounded-2xl border border-white/10 bg-black/40">
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <h2 className="text-sm font-semibold text-white/80">Spike log</h2>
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
