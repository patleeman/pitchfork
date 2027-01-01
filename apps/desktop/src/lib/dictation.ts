// Dictation recording device selection, fallback stream acquisition, and
// 16 kHz mono PCM WAV encoding for progressive/streaming dictation snapshots.

import { isEmbedRequest } from "./embed";
import { createStore } from "./store";

export const DICTATION_DEVICE_STORAGE_KEY = "pitchfork.desktop.dictationDeviceId";
export const TARGET_DICTATION_SAMPLE_RATE = 16_000;

export interface AudioInputDeviceOption {
  deviceId: string;
  label: string;
}

export interface OpenAudioStreamResult {
  stream: MediaStream;
  usedFallback: boolean;
  fallbackReason?: string;
}

export interface DictationDeviceState {
  /** Persisted preferred device ID (`""` means system default). */
  selectedDeviceId: string;
  /** Latest enumerated audio input devices. */
  devices: AudioInputDeviceOption[];
}

function safeStorage(): Storage | null {
  if (isEmbedRequest()) return null;
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Reads the persisted recording device ID (`""` means system default). */
export function readDictationDeviceId(storage: Storage | null = safeStorage()): string {
  try {
    const raw = storage?.getItem(DICTATION_DEVICE_STORAGE_KEY)?.trim() ?? "";
    return raw === "default" ? "" : raw;
  } catch {
    return "";
  }
}

/** Persists the selected recording device ID; removes the key for system default. */
export function writeDictationDeviceId(
  deviceId: string,
  storage: Storage | null = safeStorage(),
): string {
  const normalized = deviceId.trim() === "default" ? "" : deviceId.trim();
  try {
    if (normalized) storage?.setItem(DICTATION_DEVICE_STORAGE_KEY, normalized);
    else storage?.removeItem(DICTATION_DEVICE_STORAGE_KEY);
  } catch {
    // Storage unavailable; keep preference in memory for this session.
  }
  return normalized;
}

export const dictationDeviceStore = createStore<DictationDeviceState>({
  selectedDeviceId: readDictationDeviceId(),
  devices: [],
});

export function setSelectedDictationDevice(
  deviceId: string,
  storage: Storage | null = safeStorage(),
): string {
  const normalized = writeDictationDeviceId(deviceId, storage);
  dictationDeviceStore.set({ selectedDeviceId: normalized });
  return normalized;
}

/** Enumerates audio input devices (`kind === "audioinput"`) with readable fallback labels. */
export async function listAudioInputDevices(
  mediaDevices: Pick<MediaDevices, "enumerateDevices"> | undefined = typeof navigator !==
  "undefined"
    ? navigator.mediaDevices
    : undefined,
): Promise<AudioInputDeviceOption[]> {
  if (!mediaDevices || typeof mediaDevices.enumerateDevices !== "function") {
    return [];
  }
  const all = await mediaDevices.enumerateDevices();
  const seen = new Set<string>();
  const inputs: AudioInputDeviceOption[] = [];
  let index = 0;
  for (const device of all) {
    if (device.kind !== "audioinput") continue;
    const id = device.deviceId || "";
    if (seen.has(id)) continue;
    seen.add(id);
    index += 1;
    const trimmedLabel = device.label?.trim();
    inputs.push({
      deviceId: id,
      label:
        trimmedLabel || (id === "default" ? "System default microphone" : `Microphone ${index}`),
    });
  }
  return inputs;
}

export async function refreshAudioInputDevices(
  mediaDevices?: Pick<MediaDevices, "enumerateDevices">,
): Promise<AudioInputDeviceOption[]> {
  try {
    const devices = await listAudioInputDevices(mediaDevices);
    dictationDeviceStore.set({ devices });
    return devices;
  } catch {
    return dictationDeviceStore.get().devices;
  }
}

export function resolveAudioInputLabel(
  selectedDeviceId: string,
  devices: readonly AudioInputDeviceOption[],
): string {
  if (!selectedDeviceId || selectedDeviceId === "default") return "System default";
  return devices.find((d) => d.deviceId === selectedDeviceId)?.label ?? "Saved microphone";
}

function isMissingDeviceError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "OverconstrainedError" || name === "NotFoundError";
}

/**
 * Opens an audio input stream for the preferred device ID, automatically falling back
 * to `{ audio: true }` with a clear notice if the saved device was unplugged or unavailable.
 */
export async function openAudioInputStream(
  preferredDeviceId: string,
  mediaDevices: Pick<MediaDevices, "getUserMedia"> | undefined = typeof navigator !== "undefined"
    ? navigator.mediaDevices
    : undefined,
): Promise<OpenAudioStreamResult> {
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
    throw new Error("Microphone access is unavailable in this environment");
  }
  const id = preferredDeviceId.trim();
  if (!id || id === "default") {
    const stream = await mediaDevices.getUserMedia({ audio: true });
    return { stream, usedFallback: false };
  }
  try {
    const stream = await mediaDevices.getUserMedia({
      audio: { deviceId: { exact: id } },
    });
    return { stream, usedFallback: false };
  } catch (err) {
    if (!isMissingDeviceError(err)) throw err;
    const stream = await mediaDevices.getUserMedia({ audio: true });
    return {
      stream,
      usedFallback: true,
      fallbackReason: "Saved microphone was unavailable — switched to system default.",
    };
  }
}

/** Stops every track on a media stream safely. */
export function stopMediaStreamTracks(stream: MediaStream | null | undefined): void {
  for (const track of stream?.getTracks() ?? []) {
    try {
      track.stop();
    } catch {
      // ignore track teardown errors
    }
  }
}

/**
 * Runs `setup(stream)` on an acquired stream and guarantees all tracks are stopped
 * (plus optional `onCleanup`) if `setup` throws synchronously or asynchronously.
 */
export async function setupStreamOrStop<T>(
  stream: MediaStream,
  setup: (stream: MediaStream) => T | Promise<T>,
  onCleanup?: () => void,
): Promise<T> {
  try {
    return await setup(stream);
  } catch (err) {
    stopMediaStreamTracks(stream);
    onCleanup?.();
    throw err;
  }
}

/** Linearly resamples mono float PCM samples to `targetSampleRate` (default 16 kHz). */
export function resampleToTargetRate(
  samples: Float32Array,
  sourceSampleRate: number,
  targetSampleRate = TARGET_DICTATION_SAMPLE_RATE,
): Float32Array {
  if (samples.length === 0) return samples;
  if (!Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) return samples;
  if (Math.round(sourceSampleRate) === Math.round(targetSampleRate)) return samples;

  const ratio = sourceSampleRate / targetSampleRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcPos = i * ratio;
    const left = Math.floor(srcPos);
    const right = Math.min(left + 1, samples.length - 1);
    const frac = srcPos - left;
    const a = samples[left] ?? 0;
    const b = samples[right] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Concatenates captured float PCM chunks into one contiguous buffer. */
export function concatFloatChunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/** Returns captured audio duration in milliseconds. */
export function pcmDurationMs(totalSamples: number, sampleRate: number): number {
  if (totalSamples <= 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) return 0;
  return (totalSamples / sampleRate) * 1000;
}

/**
 * Encodes mono float PCM chunks into a self-contained 16-bit LE RIFF/WAVE payload
 * resampled to 16 kHz. Valid on every mid-stream snapshot in WKWebView & Chromium.
 */
export function encodePcm16Wav(
  chunks: readonly Float32Array[],
  sourceSampleRate: number,
  targetSampleRate = TARGET_DICTATION_SAMPLE_RATE,
): Uint8Array {
  const merged = concatFloatChunks(chunks);
  const resampled = resampleToTargetRate(merged, sourceSampleRate, targetSampleRate);
  const dataBytes = resampled.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, targetSampleRate * 2, true); // byte rate = sampleRate * channels * bytesPerSample
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < resampled.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, resampled[i] ?? 0));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

/** Merges dictated text cleanly after pre-dictation draft text without clobbering it. */
export function mergeDictationTranscript(baseText: string, transcript: string): string {
  const incoming = transcript.trim();
  const base = baseText.trim();
  if (!incoming) return baseText;
  if (!base) return incoming;
  return `${base} ${incoming}`;
}

export interface DictationRestartState {
  baseText: string;
  interimText: string;
}

/**
 * Computes the next `{ baseText, interimText }` state when starting or restarting
 * dictation (e.g., switching microphones mid-session). Preserves already-transcribed
 * interim speech by folding it into `baseText` instead of wiping it.
 */
export function prepareDictationRestart(
  current: DictationRestartState,
  preserveBase: boolean,
  composerText: string,
): DictationRestartState {
  if (!preserveBase) {
    return { baseText: composerText, interimText: "" };
  }
  return {
    baseText: mergeDictationTranscript(current.baseText, current.interimText),
    interimText: "",
  };
}

/**
 * Folds a loaded held-draft text into the active dictation base text so clicking
 * Edit on a saved draft while dictating keeps both the draft and spoken words on Finish.
 */
export function foldDraftTextIntoDictationBase(currentBase: string, draftText: string): string {
  const incoming = draftText.trim();
  if (!incoming) return currentBase;
  if (!currentBase.trim()) return incoming;
  return `${currentBase.trimEnd()}\n${incoming}`;
}

export interface DictationFinishCommit {
  /** Whether composer text should be updated (true when base or spoken text is non-empty). */
  shouldCommit: boolean;
  /** Final merged composer text to write when `shouldCommit` is true. */
  committedText: string;
  /** Whether the zero-audio error toast should be shown. */
  showNoAudioError: boolean;
}

/**
 * Computes the final composer commit on dictation Finish using the **live**
 * `baseText` (read after any async final transcription await) so drafts edited
 * during `Finalizing…` and speech folded during a mic switch are never lost.
 */
export function resolveDictationFinishCommit(input: {
  liveBaseText: string;
  interimText: string;
  finalTranscript?: string;
  hadNewAudio: boolean;
  isDemoMode: boolean;
}): DictationFinishCommit {
  const transcript = (input.finalTranscript ?? "").trim();
  const interim = input.interimText.trim();
  const spoken =
    transcript || interim || (!input.hadNewAudio && input.isDemoMode ? DEMO_DICTATION_TEXT : "");
  const hasBase = input.liveBaseText.trim().length > 0;
  const hasSpoken = spoken.length > 0;

  if (!hasBase && !hasSpoken) {
    return {
      shouldCommit: false,
      committedText: input.liveBaseText,
      showNoAudioError: !input.hadNewAudio && !input.isDemoMode,
    };
  }

  return {
    shouldCommit: true,
    committedText: mergeDictationTranscript(input.liveBaseText, spoken),
    showNoAudioError: false,
  };
}

export const DEMO_DICTATION_TEXT =
  "Swap the workbench to the left and verify the thin transcript scrollbar stays subtle.";

const DEMO_WORDS = DEMO_DICTATION_TEXT.split(/\s+/);

/** Deterministic progressive transcript used in demo mode for live dictation feedback. */
export function demoDictationProgress(elapsedMs: number, stepMs = 320): string {
  if (elapsedMs < stepMs) return "";
  const count = Math.min(DEMO_WORDS.length, Math.floor(elapsedMs / stepMs));
  return DEMO_WORDS.slice(0, count).join(" ");
}
