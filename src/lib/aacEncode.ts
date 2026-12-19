import {
  AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  BufferTarget,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  type InputAudioTrack,
  type InputVideoTrack,
  type VideoCodec,
} from "mediabunny";

export interface PlannedPart {
  start: number;
  end: number;
}

export function partFileName(part: {
  index: number;
  extension: string;
}): string {
  return `part-${String(part.index + 1).padStart(2, "0")}.${part.extension}`;
}

const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Scale a decoded block by `gain` and move it onto the part's local timeline.
 * AudioSampleSource calls this after remixing/resampling, so the block already
 * has the final channel count and sample rate. Clamping keeps boosted peaks
 * from overflowing the AAC encoder.
 */
export function gainAndShiftSample(
  sample: AudioSample,
  gain: number,
  shift: number,
): AudioSample {
  const timestamp = sample.timestamp - shift;
  if (gain === 1) {
    sample.setTimestamp(timestamp);
    return sample;
  }

  const data = new Float32Array(sample.numberOfFrames * sample.numberOfChannels);
  sample.copyTo(data, { planeIndex: 0, format: "f32" });
  for (let i = 0; i < data.length; i += 1) {
    const scaled = data[i] * gain;
    data[i] = scaled > 1 ? 1 : scaled < -1 ? -1 : scaled;
  }
  const adjusted = new AudioSample({
    data,
    format: "f32",
    numberOfChannels: sample.numberOfChannels,
    sampleRate: sample.sampleRate,
    timestamp,
  });
  sample.close();
  return adjusted;
}

/**
 * Decode, gain, and AAC-encode one part. Video packets are copied verbatim
 * (except for the part-relative timestamp shift), so there is no video
 * generation loss.
 */
export async function encodeAacPart(params: {
  audioTrack: InputAudioTrack;
  videoTrack: InputVideoTrack | null;
  videoCodec: VideoCodec | null;
  decoderConfig: VideoDecoderConfig | null;
  rotation: 0 | 90 | 180 | 270;
  part: PlannedPart;
  totalDuration: number;
  gain: number;
  channels: number;
  sampleRate: number;
  sourceChannels: number;
  sourceRate: number;
  bitrate: number;
  target: BufferTarget | StreamTarget;
  onProgress: (fraction: number) => void;
  /** Coarse stage labels so a crash log shows which step was running. */
  onPhase?: (phase: string) => void;
}): Promise<{ duration: number }> {
  const {
    audioTrack,
    videoTrack,
    videoCodec,
    decoderConfig,
    rotation,
    part,
    totalDuration,
    gain,
    channels,
    sampleRate,
    sourceChannels,
    sourceRate,
    bitrate,
    target,
    onProgress,
    onPhase,
  } = params;

  const output = new Output({
    // Streaming to disk needs the moov box written at the end; buffering the
    // whole file in memory is exactly what we are trying to avoid.
    format: new Mp4OutputFormat(
      target instanceof StreamTarget ? { fastStart: false } : undefined,
    ),
    target,
  });

  const audioSource = new AudioSampleSource({
    codec: "aac",
    quality: new Quality({ bitrate }),
    transform: {
      // Only ask for a remix/resample when the source actually differs; an
      // unnecessary pass through the resampler adds a few seconds of latency.
      ...(channels !== sourceChannels ? { numberOfChannels: channels } : {}),
      ...(sampleRate !== sourceRate ? { sampleRate } : {}),
      process: (sample) =>
        gainAndShiftSample(sample, gain, part.start),
    },
  });
  output.addAudioTrack(audioSource);

  const videoSource = videoCodec
    ? new EncodedVideoPacketSource(videoCodec)
    : null;
  if (videoSource) {
    output.addVideoTrack(videoSource, { rotation });
  }

  try {
    onPhase?.("starting muxer");
    await output.start();
    onPhase?.("decoding + encoding audio");

    const partDuration = Math.max(0.001, part.end - part.start);
    let lastAudioEnd = part.start;
    let lastPct = -1;
    const audioSink = new AudioSampleSink(audioTrack);
    let blocksSeen = 0;
    for await (const sample of audioSink.samples(part.start, part.end)) {
      lastAudioEnd = Math.max(
        lastAudioEnd,
        sample.timestamp + sample.duration,
      );
      await audioSource.add(sample);
      sample.close();
      blocksSeen += 1;
      // Let the event loop breathe between decode blocks so a worker's
      // message queue (progress, termination) stays responsive.
      if (blocksSeen % 32 === 0) await yieldToUi();

      const pct = Math.min(
        95,
        Math.floor(((lastAudioEnd - part.start) / partDuration) * 95),
      );
      if (pct !== lastPct) {
        lastPct = pct;
        onProgress(pct / 100);
      }
    }
    audioSource.close();
    onPhase?.(
      videoSource && videoTrack ? "copying video packets" : "audio encoded",
    );

    if (videoSource && videoTrack) {
      const sink = new EncodedPacketSink(videoTrack);
      const startPacket =
        part.start <= 0.001
          ? await sink.getFirstKeyPacket({ verifyKeyPackets: true })
          : await sink.getKeyPacket(part.start, { verifyKeyPackets: true });
      if (!startPacket) {
        throw new Error("no video keyframe at part start");
      }

      let endPacket: EncodedPacket | undefined;
      if (part.end < totalDuration - 0.5) {
        const key = await sink.getKeyPacket(part.end, {
          verifyKeyPackets: true,
        });
        if (key && key.sequenceNumber > startPacket.sequenceNumber) {
          endPacket = key;
        }
      }

      let firstVideoPacket = true;
      let packetsSeen = 0;
      for await (const packet of sink.packets(startPacket, endPacket)) {
        const shifted = new EncodedPacket(
          packet.data,
          packet.type,
          packet.timestamp - part.start,
          packet.duration,
          packet.sequenceNumber,
          packet.byteLength,
          packet.sideData,
        );
        await videoSource.add(
          shifted,
          firstVideoPacket && decoderConfig ? { decoderConfig } : undefined,
        );
        firstVideoPacket = false;
        packetsSeen += 1;
        // Report the video-copy phase as the last ~4% of the part so the
        // progress log distinguishes audio decoding from video copying and
        // the final moov write.
        onProgress(
          0.95 +
            0.04 *
              Math.min(
                1,
                Math.max(0, (packet.timestamp - part.start) / partDuration),
              ),
        );
        if (packetsSeen % 64 === 0) await yieldToUi();
      }
      videoSource.close();
      onPhase?.("video copied");
    }

    onPhase?.("finalizing muxer (moov write)");
    await output.finalize();
    onPhase?.("muxer finalized");
    onProgress(1);
    return {
      duration: Math.max(0.001, lastAudioEnd - part.start),
    };
  } catch (error) {
    try {
      await output.cancel();
    } catch {
      /* already torn down */
    }
    throw error;
  }
}
