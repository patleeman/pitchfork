import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import composerSrc from "../src/components/Composer.tsx?raw";
import { MicDevicePicker } from "../src/components/composer/MicDevicePicker";
import micPickerSrc from "../src/components/composer/MicDevicePicker.tsx?raw";
import { SavedDraftsTray } from "../src/components/composer/SavedDraftsTray";
import { base64PngToFile } from "../src/lib/native";
import settingsSrc from "../src/tabs/SettingsTab.tsx?raw";

const noop = () => undefined;

describe("cleaned-up Composer + menu and screenshot capture", () => {
  it("removes Open Library, Open Wiki, and Queue current draft from the + menu", () => {
    const start = composerSrc.indexOf("data-composer-plus-menu");
    expect(start).toBeGreaterThan(0);
    const menuBlock = composerSrc.slice(start, composerSrc.indexOf("</div>", start));

    expect(menuBlock).toContain("Attach file…");
    expect(menuBlock).toContain("Screenshot window…");
    expect(menuBlock).toContain("Screenshot screen");
    expect(menuBlock).toContain("Fork interactive Branch");
    expect(menuBlock).toContain("Command palette");

    expect(menuBlock).not.toContain("Open Library");
    expect(menuBlock).not.toContain("Open Wiki");
    expect(menuBlock).not.toContain("Queue current draft");
  });

  it("decodes screenshot base64 payloads into a PNG File for the attachment pipeline", async () => {
    // 8-byte PNG signature in base64
    const file = base64PngToFile("iVBORw0KGgo=", "screenshot-window.png", "image/png");
    expect(file.name).toBe("screenshot-window.png");
    expect(file.type).toBe("image/png");
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect(Array.from(bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it("wires streaming WAV dictation and mic picker in Composer and Settings", () => {
    expect(composerSrc).toContain("encodePcm16Wav(");
    expect(composerSrc).toContain('.transcribe(wavBytes, "audio/wav")');
    expect(composerSrc).toContain('api().transcribe(finalWav, "audio/wav")');
    expect(composerSrc).toContain("dictInterimText");
    expect(micPickerSrc).toContain("data-mic-control");
    expect(composerSrc).toContain("<MicDevicePicker");
    expect(composerSrc).toContain("captureComposerScreenshot(mode)");
    expect(settingsSrc).toContain("data-settings-dictation-select");
    expect(settingsSrc).toContain("Recording Microphone");
  });

  it("stops mic tracks on init error, preserves held/switched dictation text, guards storage errors, and restores replyTo", () => {
    expect(composerSrc).toContain("let acquiredStream: MediaStream | null = null;");
    expect(composerSrc).toContain("stopMediaStreamTracks(acquiredStream);");
    expect(composerSrc).toContain("cleanupAudio();");
    expect(composerSrc).toContain("prepareDictationRestart(");
    expect(composerSrc).toContain("foldDraftTextIntoDictationBase(");
    expect(composerSrc).toContain("saveDraftToStorage(");
    expect(composerSrc).toContain("Could not save draft:");
    expect(composerSrc).toContain("resolveReplyTargetOnEditDraft(");
    expect(composerSrc).toContain("resolveDictationFinishCommit(");
    expect(composerSrc).toContain("const liveBaseText = dictBaseTextRef.current;");
    expect(composerSrc).not.toContain("const baseText = dictBaseTextRef.current;");
  });
});

describe("SavedDraftsTray & MicDevicePicker static rendering", () => {
  it("renders SavedDraftsTray distinctly as held non-sending drafts with Send, Edit, and Delete", () => {
    const html = renderToStaticMarkup(
      createElement(SavedDraftsTray, {
        items: [
          {
            id: "sd_1",
            text: "Follow up on mobile pairing after build finishes",
            createdAt: "2026-12-31T12:00:00.000Z",
            updatedAt: "2026-12-31T12:00:00.000Z",
            attachments: [
              {
                hash: "sha256:1",
                filename: "capture.png",
                mimeType: "image/png",
                sizeBytes: 400,
              },
            ],
          },
        ],
        onSend: noop,
        onEdit: noop,
        onDelete: noop,
      }),
    );

    expect(html).toContain("data-saved-drafts-tray");
    expect(html).toContain("Saved draft");
    expect(html).toContain("Won’t auto-send");
    expect(html).toContain("Follow up on mobile pairing after build finishes");
    expect(html).toContain('aria-label="Send draft"');
    expect(html).toContain('aria-label="Edit draft"');
    expect(html).toContain('aria-label="Delete draft"');
  });

  it("renders MicDevicePicker trigger cleanly in both compact icon and dictation-bar label modes", () => {
    const compact = renderToStaticMarkup(
      createElement(MicDevicePicker, {
        devices: [],
        selectedDeviceId: "",
        onSelectDevice: noop,
        onRefreshDevices: noop,
      }),
    );
    expect(compact).toContain("data-mic-device-trigger");
    expect(compact).toContain('aria-haspopup="menu"');
    expect(compact).toContain('aria-label="Select recording microphone"');

    const labeled = renderToStaticMarkup(
      createElement(MicDevicePicker, {
        compact: true,
        devices: [],
        selectedDeviceId: "",
        onSelectDevice: noop,
        onRefreshDevices: noop,
      }),
    );
    expect(labeled).toContain("data-mic-device-trigger");
    expect(labeled).toContain("System default");
  });
});
