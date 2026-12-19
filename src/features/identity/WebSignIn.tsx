import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { launchVisible, setLaunchReady } from "../../app/launch";
import { communityDestination } from "../communities/destination";
import { nostrExtension } from "../relay/web";
import {
  ArrowSquareOutIcon,
  CircleNotchIcon,
  PuzzleIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import { enteredCommunity } from "./CommunityUrlField";
import { OnboardingBack } from "./OnboardingBack";
import { OnboardingScreen } from "./OnboardingScreen";
import { waitForExtension, type WebIdentity } from "./web-identity";
import type { AppServices } from "../../app/services";

type Step = "resuming" | "sign-in" | "no-extension" | "asking" | "refused";

const STORES = {
  alby: "https://getalby.com/",
  albyAndroid: "https://addons.mozilla.org/firefox/addon/alby/",
  nos2x:
    "https://chromewebstore.google.com/detail/nos2x/kpgefcfmnafjgpblomihpgmejjdanjjp",
  nos2xFox: "https://addons.mozilla.org/firefox/addon/nos2x-fox/",
  nostash: "https://apps.apple.com/app/nostash/id6744309333",
};

const PHONE = "(max-width: 640px)";
function usePhone() {
  return useSyncExternalStore(
    (change) => {
      const query = matchMedia(PHONE);
      query.addEventListener("change", change);
      return () => query.removeEventListener("change", change);
    },
    () => matchMedia(PHONE).matches,
  );
}

function StoreLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button
      variant="outline-subtle"
      onClick={() => window.open(href, "_blank", "noopener,noreferrer")}
    >
      {children}
      <ArrowSquareOutIcon aria-hidden="true" />
    </Button>
  );
}

function NoExtension({ phone }: { phone: boolean }) {
  return (
    <div className="flex gap-3 rounded-[var(--radius-row)] bg-surface-inset p-4 text-left">
      <PuzzleIcon aria-hidden="true" className="mt-0.5 shrink-0" />
      <div className="grid gap-3">
        <div className="grid gap-1">
          <p className="m-0 text-label text-standard">
            No Nostr extension found
          </p>
          <p className="m-0 text-body text-subtle">
            {phone ? "Phones can sign in too. " : ""}Install one, add your key
            to it, then come back to this page.
          </p>
        </div>
        {phone ? (
          <>
            <div className="grid justify-items-start gap-2">
              <p className="m-0 text-label text-standard">On Android</p>
              <p className="m-0 text-body text-subtle">
                Use Firefox with Alby or nos2x-fox.
              </p>
              <StoreLink href={STORES.albyAndroid}>Get Alby</StoreLink>
              <StoreLink href={STORES.nos2xFox}>Get nos2x-fox</StoreLink>
            </div>
            <div className="grid justify-items-start gap-2">
              <p className="m-0 text-label text-standard">On iPhone</p>
              <p className="m-0 text-body text-subtle">
                Use Safari with Nostash.
              </p>
              <StoreLink href={STORES.nostash}>Get Nostash</StoreLink>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap gap-2">
            <StoreLink href={STORES.alby}>Get Alby</StoreLink>
            <StoreLink href={STORES.nos2x}>Get nos2x</StoreLink>
          </div>
        )}
      </div>
    </div>
  );
}

function AllowForGood() {
  return (
    <div className="grid gap-3 rounded-[var(--radius-row)] bg-surface-inset p-4 text-left">
      <div className="grid gap-1">
        <p className="m-0 text-label text-standard">In Alby</p>
        <ol className="m-0 pl-5 text-body text-subtle">
          <li>
            Under Confirm, select{" "}
            <strong className="text-standard">Ask everytime for decrypt</strong>
            .
          </li>
          <li>
            Pick{" "}
            <strong className="text-standard">
              Don’t ask again for any nostr requests
            </strong>
            .
          </li>
          <li>
            Select <strong className="text-standard">Confirm</strong>.
          </li>
        </ol>
      </div>
      <div className="grid gap-1">
        <p className="m-0 text-label text-standard">In nos2x</p>
        <p className="m-0 text-body text-subtle">
          Select <strong className="text-standard">authorize forever</strong>.
        </p>
      </div>
    </div>
  );
}

/**
 * The web build's front door: sign in with a NIP-07 extension, then open the
 * community. A returning visitor whose extension still answers goes straight
 * in. Screens follow the sign-in mockup: A sign in, B no extension, C allow
 * for good while the extension asks, D refused.
 */
export function WebSignIn({
  identity,
  communities,
  invites,
  children,
}: {
  identity: WebIdentity;
  communities: AppServices["communities"];
  invites: Pick<AppServices["invites"], "open">;
  children: ReactNode;
}) {
  const phone = usePhone();
  const [step, setStep] = useState<Step>("resuming");
  const [url, setUrl] = useState(identity.community);
  const [invalid, setInvalid] = useState(false);
  const [community, setCommunity] = useState<string>();
  // An invite link's code, claimed in the join dialog like on desktop.
  const [code, setCode] = useState("");
  const client = useSyncExternalStore(
    communities.subscribe,
    communities.snapshot,
  );

  useEffect(() => {
    let live = true;
    void identity.resume().then(async (resumed) => {
      if (!live) return;
      if (resumed) return setCommunity(resumed.community);
      setStep((await waitForExtension()) ? "sign-in" : "no-extension");
    });
    return () => {
      live = false;
    };
  }, [identity]);

  // Join or select the community once communities knows the viewer. Only
  // once: after that, switching community is the app's business.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !community || !client.viewer) return;
    if (client.status === "loading") return;
    opened.current = true;
    if (code) {
      invites.open({ community, code }, client.viewer);
      return;
    }
    const { id, name } = communityDestination(community);
    if (client.selected === id) return;
    if (client.memberships.some((m) => m.id === id)) communities.select(id);
    else communities.joined({ id, name }, client.profile);
  }, [community, code, client, communities, invites]);

  // An invite's community is saved for the next visit only once its claim
  // has joined it, so a cancelled or refused claim is never resumed unclaimed.
  const remembered = useRef(false);
  useEffect(() => {
    if (remembered.current || !code || !community) return;
    const { id } = communityDestination(community);
    if (!client.memberships.some((m) => m.id === id)) return;
    remembered.current = true;
    identity.remember(community);
  }, [code, community, client, identity]);

  // The launch mark covers the window until something is ready to show; the
  // app clears it once it loads, a sign-in screen has to clear it itself.
  const showing = !community && step !== "resuming";
  useEffect(() => {
    if (showing && launchVisible()) setLaunchReady(true);
  }, [showing]);

  const signIn = async () => {
    const entered = enteredCommunity(url);
    if (!entered) return setInvalid(true);
    if (!nostrExtension()) return setStep("no-extension");
    // An extension that answers at once has allowed Buzz before.
    const asking = setTimeout(() => setStep("asking"), 1000);
    try {
      await identity.signIn(entered.origin, { remember: !entered.code });
      setCode(entered.code);
      setCommunity(entered.origin);
    } catch {
      setStep("refused");
    } finally {
      clearTimeout(asking);
    }
  };

  if (community) return children;
  if (step === "resuming") return null;

  const field = (
    <Field
      label="Community address or invite link"
      error={invalid ? "Enter a community address or invite link." : undefined}
    >
      <Input
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        placeholder="buzz.example.com"
        value={url}
        onChange={(event) => {
          setUrl(event.target.value);
          setInvalid(false);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void signIn();
        }}
      />
    </Field>
  );

  if (step === "asking")
    return (
      <OnboardingScreen
        labelledBy="web-sign-in-title"
        intro={
          <>
            <h1 id="web-sign-in-title" className="text-heading text-standard">
              Allow Buzz in your extension
            </h1>
            <p className="m-0 text-body text-subtle">
              Buzz decrypts your sidebar and read state as it opens. Allow it
              once for good, or your extension asks about each one.
            </p>
          </>
        }
        next={
          <div className="mt-6 grid w-full max-w-md gap-4">
            <AllowForGood />
            <p
              className="m-0 flex items-center gap-2 text-body text-subtle"
              role="status"
            >
              <CircleNotchIcon
                aria-hidden="true"
                className="motion-safe:animate-spin"
              />
              Waiting for your extension…
            </p>
          </div>
        }
      >
        <div className="flex w-full max-w-md">
          <OnboardingBack onClick={() => setStep("sign-in")} />
        </div>
      </OnboardingScreen>
    );

  if (step === "refused")
    return (
      <OnboardingScreen
        labelledBy="web-sign-in-title"
        intro={
          <>
            <h1 id="web-sign-in-title" className="text-heading text-standard">
              Your extension said no
            </h1>
            <p className="m-0 text-body text-subtle">
              Buzz can’t sign in without it. Try again and allow it: Confirm in
              Alby, authorize forever in nos2x.
            </p>
          </>
        }
        next={<div className="mt-6 w-full max-w-md text-left">{field}</div>}
      >
        <div className="flex w-full max-w-md items-center justify-between gap-2">
          <OnboardingBack onClick={() => setStep("sign-in")} />
          <Button size="lg" variant="prominent" onClick={() => void signIn()}>
            Try again
          </Button>
        </div>
      </OnboardingScreen>
    );

  const missing = step === "no-extension";
  return (
    <OnboardingScreen
      labelledBy="web-sign-in-title"
      intro={
        <>
          <h1 id="web-sign-in-title" className="text-heading text-standard">
            Sign in to Buzz
          </h1>
          <p className="m-0 text-body text-subtle">
            Buzz runs in this browser. Your key stays in your Nostr extension,
            and this page never sees it.
          </p>
        </>
      }
      next={
        <div className="mt-6 grid w-full max-w-md gap-4 text-left">
          {field}
          {missing && <NoExtension phone={phone} />}
        </div>
      }
    >
      <div className="grid w-full max-w-md gap-3">
        {missing ? (
          <Button
            size="lg"
            variant="prominent"
            onClick={() =>
              setStep(nostrExtension() ? "sign-in" : "no-extension")
            }
          >
            Check again
          </Button>
        ) : (
          <>
            <Button size="lg" variant="prominent" onClick={() => void signIn()}>
              Sign in with extension
            </Button>
            <p className="m-0 text-center text-caption text-subtle">
              Works with Alby, nos2x or any Nostr extension.
            </p>
          </>
        )}
      </div>
    </OnboardingScreen>
  );
}
