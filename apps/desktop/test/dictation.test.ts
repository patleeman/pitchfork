import { describe, expect, it, vi } from "vitest";
import {
  DEMO_DICTATION_TEXT,
  DICTATION_DEVICE_STORAGE_KEY,
  demoDictationProgress,
  encodePcm16Wav,
  foldDraftTextIntoDictationBase,
  listAudioInputDevices,
  mergeDictationTranscript,
  openAudioInputStream,
  pcmDurationMs,
  prepareDictationRestart,
  readDictationDeviceId,
  resampleToTargetRate,
  resolveAudioInputLabel,
  resolveDictationFinishCommit,
  setupStreamOrStop,
  writeDictationDeviceId,
} from "../src/lib/dictation";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

describe("dictation recording device persistence & enumeration", () => {
  it("persists a chosen device ID and clears the key for system default", () => {
    const storage = createMemoryStorage();
    expect(readDictationDeviceId(storage)).toBe("");

    writeDictationDeviceId("usb-mic-1", storage);
    expect(storage.getItem(DICTATION_DEVICE_STORAGE_KEY)).toBe("usb-mic-1");
    expect(readDictationDeviceId(storage)).toBe("usb-mic-1");

    writeDictationDeviceId("default", storage);
    expect(storage.getItem(DICTATION_DEVICE_STORAGE_KEY)).toBeNull();
    expect(readDictationDeviceId(storage)).toBe("");
  });

  it("filters enumerateDevices to audioinput and provides fallback labels", async () => {
    const list = await listAudioInputDevices({
      async enumerateDevices() {
        return [
          {
            deviceId: "speaker-1",
            kind: "audiooutput",
            label: "Speakers",
            groupId: "g1",
            toJSON: () => ({}),
          },
          {
            deviceId: "default",
            kind: "audioinput",
            label: "",
            groupId: "g2",
            toJSON: () => ({}),
          },
          {
            deviceId: "mic-1",
            kind: "audioinput",
            label: "Studio USB Mic",
            groupId: "g3",
            toJSON: () => ({}),
          },
          {
            deviceId: "mic-1",
            kind: "audioinput",
            label: "Duplicate",
            groupId: "g3",
            toJSON: () => ({}),
          },
          {
            deviceId: "mic-2",
            kind: "audioinput",
            label: "   ",
            groupId: "g4",
            toJSON: () => ({}),
          },
        ] as MediaDeviceInfo[];
      },
    });

    expect(list).toEqual([
      { deviceId: "default", label: "System default microphone" },
      { deviceId: "mic-1", label: "Studio USB Mic" },
      { deviceId: "mic-2", label: "Microphone 3" },
    ]);
    expect(resolveAudioInputLabel("", list)).toBe("System default");
    expect(resolveAudioInputLabel("mic-1", list)).toBe("Studio USB Mic");
    expect(resolveAudioInputLabel("missing", list)).toBe("Saved microphone");
  });

  it("passes exact deviceId constraint and falls back to default on OverconstrainedError/NotFoundError", async () => {
    const fakeStream = { getTracks: () => [] } as unknown as MediaStream;

    const getUserMediaOk = vi.fn().mockResolvedValue(fakeStream);
    const okRes = await openAudioInputStream("mic-usb", { getUserMedia: getUserMediaOk });
    expect(okRes.usedFallback).toBe(false);
    expect(getUserMediaOk).toHaveBeenCalledWith({ audio: { deviceId: { exact: "mic-usb" } } });

    const missingErr = Object.assign(new Error("gone"), { name: "NotFoundError" });
    const getUserMediaFallback = vi
      .fn()
      .mockRejectedValueOnce(missingErr)
      .mockResolvedValueOnce(fakeStream);
    const fbRes = await openAudioInputStream("mic-unplugged", {
      getUserMedia: getUserMediaFallback,
    });
    expect(fbRes.usedFallback).toBe(true);
    expect(fbRes.fallbackReason).toContain("system default");
    expect(getUserMediaFallback).toHaveBeenNthCalledWith(1, {
      audio: { deviceId: { exact: "mic-unplugged" } },
    });
    expect(getUserMediaFallback).toHaveBeenNthCalledWith(2, { audio: true });

    const deniedErr = Object.assign(new Error("denied"), { name: "NotAllowedError" });
    const getUserMediaDenied = vi.fn().mockRejectedValueOnce(deniedErr);
    await expect(
      openAudioInputStream("mic-usb", { getUserMedia: getUserMediaDenied }),
    ).rejects.toThrow("denied");
    expect(getUserMediaDenied).toHaveBeenCalledTimes(1);
  });
});

describe("streaming PCM WAV encoder & transcript merging", () => {
  it("encodes valid 16 kHz mono 16-bit RIFF/WAVE snapshots", () => {
    const srcRate = 48_000;
    const chunk = new Float32Array(480); // 10ms @ 48 kHz -> 160 samples @ 16 kHz
    for (let i = 0; i < chunk.length; i += 1) {
      chunk[i] = Math.sin((i / srcRate) * Math.PI * 2 * 440) * 0.5;
    }

    const resampled = resampleToTargetRate(chunk, srcRate, 16_000);
    expect(resampled.length).toBe(160);
    expect(pcmDurationMs(chunk.length, srcRate)).toBeCloseTo(10, 4);

    const wav = encodePcm16Wav([chunk], srcRate, 16_000);
    expect(wav.byteLength).toBe(44 + 160 * 2);
    expect(ascii(wav, 0, 4)).toBe("RIFF");
    expect(ascii(wav, 8, 4)).toBe("WAVE");
    expect(ascii(wav, 12, 4)).toBe("fmt ");
    expect(ascii(wav, 36, 4)).toBe("data");

    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(view.getUint32(4, true)).toBe(36 + 160 * 2);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16_000); // sample rate
    expect(view.getUint32(28, true)).toBe(32_000); // byte rate
    expect(view.getUint16(32, true)).toBe(2); // block align
    expect(view.getUint16(34, true)).toBe(16); // bits per sample
    expect(view.getUint32(40, true)).toBe(160 * 2); // data bytes
  });

  it("merges dictated speech after pre-dictation draft text without clobbering", () => {
    expect(mergeDictationTranscript("", "hello world")).toBe("hello world");
    expect(mergeDictationTranscript("Context:", "check the diff")).toBe("Context: check the diff");
    expect(mergeDictationTranscript("Keep me", "   ")).toBe("Keep me");
  });

  it("streams progressive demo words deterministically", () => {
    expect(demoDictationProgress(0)).toBe("");
    const early = demoDictationProgress(700);
    const mid = demoDictationProgress(2000);
    const full = demoDictationProgress(30_000);
    expect(early.length).toBeGreaterThan(0);
    expect(mid.length).toBeGreaterThan(early.length);
    expect(full).toBe(DEMO_DICTATION_TEXT);
  });

  it("preserves already-spoken interim text when switching microphones mid-dictation", () => {
    const fresh = prepareDictationRestart(
      { baseText: "stale", interimText: "old interim" },
      false,
      "Typed before mic",
    );
    expect(fresh).toEqual({ baseText: "Typed before mic", interimText: "" });

    const switched = prepareDictationRestart(
      { baseText: "Typed before mic", interimText: "First mic words" },
      true,
      "Typed before mic",
    );
    expect(switched).toEqual({
      baseText: "Typed before mic First mic words",
      interimText: "",
    });
    expect(mergeDictationTranscript(switched.baseText, "second mic words")).toBe(
      "Typed before mic First mic words second mic words",
    );
  });

  it("stops acquired microphone tracks when AudioContext initialization throws", async () => {
    const stopSpy = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: stopSpy }],
    } as unknown as MediaStream;
    const cleanupSpy = vi.fn();

    await expect(
      setupStreamOrStop(
        fakeStream,
        () => {
          throw new Error("AudioContext failed");
        },
        cleanupSpy,
      ),
    ).rejects.toThrow("AudioContext failed");
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  it("folds a held draft into active dictation base so Finish preserves both", () => {
    const nextBase = foldDraftTextIntoDictationBase("Original note", "Loaded held draft");
    expect(nextBase).toBe("Original note\nLoaded held draft");
    expect(mergeDictationTranscript(nextBase, "spoken words")).toBe(
      "Original note\nLoaded held draft spoken words",
    );
    expect(foldDraftTextIntoDictationBase("", "Loaded held draft")).toBe("Loaded held draft");
  });

  it("preserves a held draft edited while Finish transcription await is pending", async () => {
    const dictBaseTextRef = { current: "Pre-dictation text" };
    const dictInterimTextRef = { current: "interim phrase" };

    // Simulate Finish kicking off final transcription while ref is still the old value.
    let resolveTranscript!: (text: string) => void;
    const pendingFinal = new Promise<string>((resolve) => {
      resolveTranscript = resolve;
    });

    // While `Finalizing…` is in flight, user clicks Edit on a held draft.
    dictBaseTextRef.current = foldDraftTextIntoDictationBase(
      dictBaseTextRef.current,
      "Saved draft loaded mid-finalize",
    );

    resolveTranscript("Final accurate transcript.");
    const transcript = await pendingFinal;

    // Commit reads live `dictBaseTextRef.current` AFTER await.
    const commit = resolveDictationFinishCommit({
      liveBaseText: dictBaseTextRef.current,
      interimText: dictInterimTextRef.current,
      finalTranscript: transcript,
      hadNewAudio: true,
      isDemoMode: false,
    });
    expect(commit).toEqual({
      shouldCommit: true,
      committedText:
        "Pre-dictation text\nSaved draft loaded mid-finalize Final accurate transcript.",
      showNoAudioError: false,
    });
  });

  it("commits folded segment 1 when switching mics and clicking Finish with zero new PCM samples", () => {
    const restarted = prepareDictationRestart(
      { baseText: "Intro:", interimText: "segment one from mic A" },
      true,
      "Intro:",
    );
    expect(restarted).toEqual({
      baseText: "Intro: segment one from mic A",
      interimText: "",
    });

    const commit = resolveDictationFinishCommit({
      liveBaseText: restarted.baseText,
      interimText: restarted.interimText,
      finalTranscript: "",
      hadNewAudio: false,
      isDemoMode: false,
    });
    expect(commit).toEqual({
      shouldCommit: true,
      committedText: "Intro: segment one from mic A",
      showNoAudioError: false,
    });

    // Empty base + zero samples still surfaces the no-audio error.
    const empty = resolveDictationFinishCommit({
      liveBaseText: "",
      interimText: "",
      finalTranscript: "",
      hadNewAudio: false,
      isDemoMode: false,
    });
    expect(empty).toEqual({
      shouldCommit: false,
      committedText: "",
      showNoAudioError: true,
    });
  });
});
