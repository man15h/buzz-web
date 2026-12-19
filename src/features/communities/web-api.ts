import {
  connectWebTransport,
  webRelayInfo,
  webRelayRequest,
  webRelaySigner,
} from "../relay/web";
import { hostCommunityRequest, type CommunityHost } from "./host-api";

let signedIn: (() => string | undefined) | undefined;

/** The web build has no broker: community requests go straight to each
 * relay, signed by the Nostr extension as the signed-in viewer. */
export function provideWebCommunities(viewer: () => string | undefined) {
  signedIn = viewer;
}

export const webCommunitiesEnabled = () => signedIn !== undefined;

function viewer() {
  const key = signedIn?.();
  if (!key) throw new Error("Sign in with your Nostr extension first");
  return key;
}

const webHost: CommunityHost = {
  relayInfo: webRelayInfo,
  // Async, so a signed-out request rejects like any other failed request.
  relayRequest: async (community, path, body, signal) =>
    webRelayRequest(community, path, viewer(), body, signal),
  signer: (community) => webRelaySigner(community, viewer()),
  connect: (community, signal) => connectWebCommunity(community, signal),
};

export async function connectWebCommunity(
  community: string,
  signal?: AbortSignal,
) {
  return connectWebTransport(Promise.resolve(viewer()))(community, signal);
}

export function webCommunityRequest(
  community: string,
  route: string,
  body?: unknown,
  caller?: AbortSignal,
): Promise<unknown> {
  return hostCommunityRequest(webHost, community, route, body, caller);
}
