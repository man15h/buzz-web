import { finalizeEvent, nip44 } from "nostr-tools";
import { expect, test, vi } from "vitest";
import type { LiveCallbacks, LiveSubscription } from "./live";
import { keypair } from "./testing";
import { decodeWebObserver, webAgentActivity } from "./web-observer";

const NOW = 1_700_000_000;
const viewer = keypair();
const agent = keypair();
const frame = JSON.stringify({ type: "turn_started", channelId: "c1" });

function telemetry(
  overrides: Partial<{
    tags: string[][];
    created_at: number;
    kind: number;
    plaintext: string;
  }> = {},
) {
  const key = nip44.v2.utils.getConversationKey(agent.secret, viewer.pubkey);
  return finalizeEvent(
    {
      kind: overrides.kind ?? 24200,
      created_at: overrides.created_at ?? NOW,
      tags: overrides.tags ?? [
        ["p", viewer.pubkey],
        ["agent", agent.pubkey],
        ["frame", "telemetry"],
      ],
      content: nip44.v2.encrypt(overrides.plaintext ?? frame, key),
    },
    agent.secret,
  );
}

const decrypt = async (sender: string, ciphertext: string) =>
  nip44.v2.decrypt(
    ciphertext,
    nip44.v2.utils.getConversationKey(viewer.secret, sender),
  );

test("decodes an agent's fresh telemetry frame to the viewer", async () => {
  const event = telemetry();
  await expect(
    decodeWebObserver(viewer.pubkey, event, decrypt, NOW),
  ).resolves.toEqual({
    id: event.id,
    agent: agent.pubkey,
    createdAt: NOW,
    plaintext: frame,
  });
});

test("refuses frames desktop refuses, before decrypting", async () => {
  const spy = vi.fn(decrypt);
  const other = keypair().pubkey;
  for (const event of [
    telemetry({ kind: 44200 }),
    telemetry({
      tags: [
        ["p", other],
        ["agent", agent.pubkey],
        ["frame", "telemetry"],
      ],
    }),
    telemetry({
      tags: [
        ["p", viewer.pubkey],
        ["agent", other],
        ["frame", "telemetry"],
      ],
    }),
    telemetry({
      tags: [
        ["p", viewer.pubkey],
        ["agent", agent.pubkey],
        ["frame", "control"],
      ],
    }),
    telemetry({
      tags: [
        ["p", viewer.pubkey],
        ["p", other],
        ["agent", agent.pubkey],
        ["frame", "telemetry"],
      ],
    }),
    telemetry({ created_at: NOW - 301 }),
    telemetry({ created_at: NOW + 301 }),
  ])
    await expect(
      decodeWebObserver(viewer.pubkey, event, spy, NOW),
    ).rejects.toThrow("Invalid observer envelope");
  expect(spy).not.toHaveBeenCalled();
});

test("refuses a frame that is not JSON", async () => {
  await expect(
    decodeWebObserver(
      viewer.pubkey,
      telemetry({ plaintext: "not json" }),
      decrypt,
      NOW,
    ),
  ).rejects.toThrow();
});

test("delivers decoded frames only for the observed generation while live", async () => {
  vi.useFakeTimers({ now: NOW * 1000 });
  try {
    const seen: LiveCallbacks[] = [];
    const observe = vi.fn();
    const subscribe = (callbacks: LiveCallbacks) => {
      seen.push(callbacks);
      return {
        update: () => {},
        observe,
        dispose: () => {},
      } as unknown as LiveSubscription;
    };
    const activity = webAgentActivity(subscribe, viewer.pubkey, decrypt);
    expect(activity.agentActivity).toBe(true);
    const observer = vi.fn();
    const state = vi.fn();
    if (!activity.subscribe) throw new Error("no stream");
    const traffic = activity.subscribe({
      receive: () => {},
      state,
      observer,
    } as unknown as LiveCallbacks);
    const [inner] = seen;
    if (!inner?.telemetry) throw new Error("no telemetry route");
    const live = {
      status: "connected",
      routes: [{ id: "observer", status: "live" }],
    } as unknown as Parameters<LiveCallbacks["state"]>[0];
    inner.state(live);
    expect(state).toHaveBeenCalledWith(live);

    traffic.observe?.(1);
    expect(observe).toHaveBeenCalledWith(1);
    const event = telemetry();
    inner.telemetry(event, 2);
    inner.telemetry(event, 1);
    await vi.waitFor(() => expect(observer).toHaveBeenCalledTimes(1));
    expect(observer.mock.calls[0]?.[0]).toMatchObject({ id: event.id });
    expect(observer.mock.calls[0]?.[1]).toBe(1);

    traffic.dispose();
    inner.telemetry(telemetry(), 1);
    await Promise.resolve();
    await Promise.resolve();
    expect(observer).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test("adds nothing without a live stream", () => {
  expect(webAgentActivity(undefined, viewer.pubkey, decrypt)).toEqual({});
});
