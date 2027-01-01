import type { WebSocket } from "ws";
import type { FrameTransport } from "@pitchfork/providers";

/**
 * Adapts a `ws` WebSocket connection into a `FrameTransport` so outbound remote hosts
 * (for example a remote workstation connecting to `ws://my-server:4790/hosts/ws`) speak the exact same protocol
 * as local stdio plugins and on-demand SSH runners.
 */
export function createWebSocketFrameTransport(socket: WebSocket): FrameTransport {
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  let closed = false;

  const notifyClose = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) {
      listener(reason);
    }
  };

  socket.on("message", (data) => {
    const raw = typeof data === "string" ? data : data.toString("utf8");
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const listener of frameListeners) {
        listener(parsed);
      }
    } catch {
      // ignore malformed frames
    }
  });

  socket.on("close", (code, reason) => {
    notifyClose(`ws_close_${code}:${reason.toString("utf8")}`);
  });
  socket.on("error", (err) => {
    notifyClose(`ws_error:${err.message}`);
  });

  return {
    send(frame) {
      if (!closed && socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify(frame));
      }
    },
    onFrame(listener) {
      frameListeners.add(listener);
      return () => {
        frameListeners.delete(listener);
      };
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close() {
      notifyClose("closed");
      try {
        socket.close();
      } catch {
        // ignore
      }
    },
  };
}
