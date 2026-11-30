/**
 * Decoupled telemetry event emitter.
 * Emits standard CustomEvents so @u/telemetry can attach optionally without coupling.
 */
export function emitTrack(event, detail = {}, preferBeacon = false) {
  try {
    window.dispatchEvent(
      new CustomEvent("telemetry:track", {
        detail: { event, detail, preferBeacon },
      })
    );
  } catch (_) {}
}
