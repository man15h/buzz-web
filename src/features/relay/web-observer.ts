import {
  OBSERVER_KIND,
  OBSERVER_PLAINTEXT_BYTES,
  observerFrame,
  type ObserverFrame,
} from "../agents/observer";
import type { RelayEvent } from "./events";
import type { LiveCallbacks, LiveSubscription } from "./live";

/** NIP-44 decryption of one agent's envelope, done by the signed-in key. */
export type ObserverDecrypt = (
  agent: string,
  ciphertext: string,
) => Promise<string>;

type Subscribe = (callbacks: LiveCallbacks) => LiveSubscription;

/** Exactly one `name` tag, and it carries `value`. */
function exact(event: RelayEvent, name: string, value: string) {
  const tags = event.tags.filter((tag) => tag[0] === name);
  return tags.length === 1 && tags[0]?.[1] === value;
}

/** The browser's copy of the desktop observer decode: a fresh kind-24200
 * telemetry frame an agent encrypted to this viewer, or nothing. */
export async function decodeWebObserver(
  viewer: string,
  event: RelayEvent,
  decrypt: ObserverDecrypt,
  now = Math.floor(Date.now() / 1000),
): Promise<ObserverFrame> {
  if (
    event.kind !== OBSERVER_KIND ||
    !exact(event, "p", viewer) ||
    !exact(event, "agent", event.pubkey) ||
    !exact(event, "frame", "telemetry") ||
    event.created_at > now + 300 ||
    now - event.created_at > 300 ||
    event.content.length < 132 ||
    event.content.length > 87472
  )
    throw new Error("Invalid observer envelope");
  const plaintext = await decrypt(event.pubkey, event.content);
  if (new TextEncoder().encode(plaintext).length > OBSERVER_PLAINTEXT_BYTES)
    throw new Error("Invalid observer frame");
  return observerFrame({
    id: event.id,
    agent: event.pubkey,
    createdAt: event.created_at,
    plaintext,
  });
}

/** Agent activity on the browser host: the live stream's encrypted telemetry,
 * decrypted by the extension. A frame from before the stream dropped, or for
 * an older observe generation, is discarded, as on desktop. */
export function webAgentActivity(
  subscribe: Subscribe | undefined,
  viewer: string,
  decrypt: ObserverDecrypt,
): { agentActivity?: true; subscribe?: Subscribe } {
  if (!subscribe) return {};
  return {
    agentActivity: true,
    subscribe(callbacks) {
      let active = true;
      let observerGeneration: number | null = null;
      let observerEpoch = 0;
      let listening = false;
      const traffic = subscribe({
        ...callbacks,
        state(snapshot) {
          const route = snapshot.routes.find((item) => item.id === "observer");
          const next =
            snapshot.status === "connected" && route?.status === "live";
          if (listening && !next) observerEpoch++;
          listening = next;
          callbacks.state(snapshot);
        },
        telemetry(event, generation, stale) {
          if (generation !== observerGeneration || !listening) return;
          const epoch = observerEpoch;
          void decodeWebObserver(viewer, event, decrypt)
            .then((frame) => {
              if (
                active &&
                listening &&
                observerEpoch === epoch &&
                observerGeneration === generation
              )
                callbacks.observer?.(frame, generation, stale);
            })
            .catch(() => {
              /* Invalid encrypted telemetry is not chat traffic. */
            });
        },
      });
      return {
        ...traffic,
        observe(generation) {
          observerEpoch++;
          observerGeneration = generation;
          traffic.observe?.(generation);
        },
        dispose() {
          active = false;
          observerEpoch++;
          traffic.dispose();
        },
      };
    },
  };
}
