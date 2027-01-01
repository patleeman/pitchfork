import type { IncomingMessage, ServerResponse } from "node:http";
import {
  BodyTooLargeError,
  decodeStrictBase64Audio,
  mimeToExt,
  readBoundedResponseText,
  readRawBody,
  sanitizeUploadFilename,
  sendJson,
} from "./context.js";

const MAX_CONCURRENT_TRANSCRIPTIONS = 4;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_UPSTREAM_TRANSCRIBE_RESPONSE_BYTES = 1 * 1024 * 1024;

export interface TranscriptionHandler {
  handle(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean>;
}

export function createTranscriptionHandler(): TranscriptionHandler {
  let activeTranscriptions = 0;

  return {
    async handle(method, pathname, url, req, res) {
      if (method !== "POST" || pathname !== "/api/v1/audio/transcribe") {
        return false;
      }
      if (activeTranscriptions >= MAX_CONCURRENT_TRANSCRIPTIONS) {
        sendJson(res, 429, { error: "Too many concurrent transcription requests" });
        return true;
      }
      activeTranscriptions += 1;
      try {
        const upstreamUrl = process.env["PITCHFORK_TRANSCRIBE_URL"]?.trim() ?? "";
        if (!upstreamUrl) {
          sendJson(res, 503, {
            error:
              "Audio transcription is not configured. Set PITCHFORK_TRANSCRIBE_URL to an OpenAI-compatible transcription endpoint.",
          });
          return true;
        }
        const contentType = String(req.headers["content-type"] ?? "");
        const contentTypeLower = contentType.toLowerCase();
        let rawBody: Buffer;
        try {
          rawBody = await readRawBody(req, MAX_AUDIO_BYTES);
        } catch (err) {
          const isTooLarge = err instanceof BodyTooLargeError;
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(
            res,
            isTooLarge ? 413 : 400,
            { error: msg },
            isTooLarge ? { Connection: "close" } : undefined,
          );
          return true;
        }

        let audioBytes: Uint8Array;
        let mimeType = url.searchParams.get("mimeType") ?? "audio/webm";
        let filename = `audio.${mimeToExt(mimeType)}`;
        let model = "transcribe";
        let language: string | undefined;

        if (contentTypeLower.includes("multipart/form-data")) {
          const synthetic = new Request("http://localhost/transcribe", {
            method: "POST",
            headers: { "content-type": contentType },
            body: new Uint8Array(rawBody),
          });
          const form = await synthetic.formData();
          const fileEntry = form.get("file");
          if (!fileEntry || typeof fileEntry === "string") {
            sendJson(res, 400, { error: "Multipart field 'file' is required" });
            return true;
          }
          const rawMime = form.get("mimeType");
          if (typeof rawMime === "string" && rawMime.trim()) {
            mimeType = rawMime.trim();
          } else if (fileEntry.type) {
            mimeType = fileEntry.type;
          }
          if ("name" in fileEntry && typeof fileEntry.name === "string" && fileEntry.name.trim()) {
            filename = sanitizeUploadFilename(fileEntry.name.trim(), mimeToExt(mimeType));
          } else {
            filename = `audio.${mimeToExt(mimeType)}`;
          }
          const rawModel = form.get("model");
          if (typeof rawModel === "string" && rawModel.trim()) {
            model = rawModel.trim();
          }
          const rawLang = form.get("language");
          if (typeof rawLang === "string" && rawLang.trim()) {
            language = rawLang.trim();
          }
          audioBytes = new Uint8Array(await fileEntry.arrayBuffer());
          if (audioBytes.byteLength > MAX_AUDIO_BYTES) {
            sendJson(
              res,
              413,
              {
                error: `Audio payload exceeds ${Math.round(MAX_AUDIO_BYTES / (1024 * 1024))} MiB limit`,
              },
              { Connection: "close" },
            );
            return true;
          }
        } else if (
          contentTypeLower.includes("application/json") ||
          contentTypeLower.includes("+json")
        ) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawBody.toString("utf8"));
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body for audio transcription" });
            return true;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            sendJson(res, 400, { error: "Expected JSON object body" });
            return true;
          }
          const rec = parsed as Record<string, unknown>;
          const audioBase64 = rec["audioBase64"];
          if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
            sendJson(res, 400, { error: "audioBase64 string is required" });
            return true;
          }
          const decoded = decodeStrictBase64Audio(audioBase64, MAX_AUDIO_BYTES);
          audioBytes = decoded.bytes;
          if (typeof rec["mimeType"] === "string" && rec["mimeType"].trim()) {
            mimeType = rec["mimeType"].trim();
          } else if (decoded.detectedMimeType) {
            mimeType = decoded.detectedMimeType;
          }
          if (typeof rec["filename"] === "string" && rec["filename"].trim()) {
            filename = sanitizeUploadFilename(rec["filename"].trim(), mimeToExt(mimeType));
          } else {
            filename = `audio.${mimeToExt(mimeType)}`;
          }
          if (typeof rec["model"] === "string" && rec["model"].trim()) {
            model = rec["model"].trim();
          }
          if (typeof rec["language"] === "string" && rec["language"].trim()) {
            language = rec["language"].trim();
          }
        } else {
          if (contentType && !url.searchParams.has("mimeType")) {
            mimeType = contentType;
          }
          const rawFilename = url.searchParams.get("filename");
          filename = rawFilename
            ? sanitizeUploadFilename(rawFilename, mimeToExt(mimeType))
            : `audio.${mimeToExt(mimeType)}`;
          audioBytes = new Uint8Array(rawBody);
        }

        if (audioBytes.byteLength === 0) {
          sendJson(res, 400, { error: "Empty audio payload" });
          return true;
        }

        const outbound = new FormData();
        outbound.append("file", new Blob([audioBytes], { type: mimeType }), filename);
        outbound.append("model", model);
        if (language) outbound.append("language", language);

        let upstreamRes: Response;
        try {
          upstreamRes = await fetch(upstreamUrl, {
            method: "POST",
            body: outbound,
            signal: AbortSignal.timeout(60_000),
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          sendJson(res, 502, {
            error: `Transcription service unreachable: ${reason}`,
          });
          return true;
        }

        let respText: string;
        try {
          respText = await readBoundedResponseText(
            upstreamRes,
            MAX_UPSTREAM_TRANSCRIBE_RESPONSE_BYTES,
          );
        } catch {
          sendJson(res, 502, {
            error: "Transcription upstream response exceeded size limit",
          });
          return true;
        }

        if (!upstreamRes.ok) {
          let detail = respText.trim();
          try {
            const parsed = JSON.parse(respText) as { error?: string | { message?: string } };
            if (typeof parsed.error === "string") detail = parsed.error;
            else if (parsed.error && typeof parsed.error.message === "string") {
              detail = parsed.error.message;
            }
          } catch {
            // keep plain text
          }
          sendJson(res, 502, {
            error: `Transcription upstream error (${upstreamRes.status}): ${detail.slice(0, 500) || "request failed"}`,
            upstreamStatus: upstreamRes.status,
          });
          return true;
        }

        let text = respText.trim();
        try {
          const parsed = JSON.parse(respText) as { text?: unknown };
          if (typeof parsed.text === "string") {
            text = parsed.text;
          }
        } catch {
          // upstream returned plain text
        }
        sendJson(res, 200, { text });
        return true;
      } finally {
        activeTranscriptions = Math.max(0, activeTranscriptions - 1);
      }
    },
  };
}
