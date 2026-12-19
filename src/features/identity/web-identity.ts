import { nostrExtension, registerWebMediaWorker } from "../relay/web";

const SAVED = "buzz-web.sign-in.v1";
const HEX = /^[0-9a-f]{64}$/;

/** What the web build's sign-in remembers: the key the extension gave last
 * time and the community it opened. Never a secret. */
type Saved = { viewer: string; community: string };

/** Signing out drops `viewer` and keeps `community` for the sign-in field. */
function stored(): Partial<Saved> {
  try {
    const raw = JSON.parse(localStorage.getItem(SAVED) ?? "null");
    return {
      viewer:
        typeof raw?.viewer === "string" && HEX.test(raw.viewer)
          ? raw.viewer
          : undefined,
      community:
        typeof raw?.community === "string" ? raw.community : undefined,
    };
  } catch {
    return {};
  }
}

function saved(): Saved | undefined {
  const { viewer, community } = stored();
  return viewer && community !== undefined ? { viewer, community } : undefined;
}

/** Extensions inject `window.nostr` some time after the page starts. */
export async function waitForExtension(ms = 1500) {
  for (let waited = 0; !nostrExtension() && waited < ms; waited += 100)
    await new Promise((resolve) => setTimeout(resolve, 100));
  return nostrExtension();
}

/** The web build's identity: the public key a NIP-07 extension holds. The key
 * itself never reaches the page. `ready` settles once, on the first sign-in;
 * signing in as someone else reloads the page. */
export function createWebIdentity() {
  registerWebMediaWorker();
  let resolve!: (viewer: string) => void;
  const ready = new Promise<string>((done) => {
    resolve = done;
  });
  let viewer: string | undefined;
  return {
    ready,
    viewer: () => viewer,
    /** The last community, for the sign-in field. A build's default wins when
     * nothing was saved. */
    community: () =>
      stored().community ?? import.meta.env.VITE_BUZZ_OPEN_RELAY ?? "",
    /** Asks the extension for its key. Rejects when it refuses or has none.
     * `remember: false` (an invite not yet claimed) leaves the saved
     * community alone until `remember` is called. */
    async signIn(community: string, { remember = true } = {}) {
      const nostr = await waitForExtension(0);
      if (!nostr) throw new Error("No Nostr extension found");
      const key = await nostr.getPublicKey();
      if (typeof key !== "string" || !HEX.test(key))
        throw new Error("Your Nostr extension returned no key");
      if (viewer && viewer !== key) {
        if (remember)
          localStorage.setItem(
            SAVED,
            JSON.stringify({ viewer: key, community }),
          );
        location.reload();
        return key;
      }
      if (remember)
        localStorage.setItem(SAVED, JSON.stringify({ viewer: key, community }));
      viewer = key;
      resolve(key);
      return key;
    },
    /** Saves `community` for the next visit, once the viewer belongs to it. */
    remember(community: string) {
      if (viewer)
        localStorage.setItem(SAVED, JSON.stringify({ viewer, community }));
    },
    /** Forgets the viewer and reloads to the sign-in screen, which waits for
     * a click. The key stays in the extension. */
    signOut() {
      const { community } = stored();
      if (community === undefined) localStorage.removeItem(SAVED);
      else localStorage.setItem(SAVED, JSON.stringify({ community }));
      location.reload();
    },
    /** A returning visitor whose extension still answers with the saved key
     * skips the sign-in screen. Never prompts past `ms`. */
    async resume(ms = 1500): Promise<Saved | undefined> {
      const last = saved();
      if (!last) return undefined;
      const nostr = await waitForExtension(ms);
      if (!nostr) return undefined;
      const key = await Promise.race([
        nostr.getPublicKey().catch(() => undefined),
        new Promise<undefined>((done) => setTimeout(done, ms)),
      ]);
      if (key !== last.viewer) return undefined;
      viewer = key;
      resolve(key);
      return last;
    },
  };
}
export type WebIdentity = ReturnType<typeof createWebIdentity>;
