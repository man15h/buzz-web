import { nativeIdentityEnabled } from "../identity/service";
import { connectNativeTransport } from "../relay/native";
import {
  connectBrokerTransport,
  registerBrokerCommunity,
} from "../relay/transport";
import { communityDestination } from "./destination";
import { connectWebCommunity, webCommunitiesEnabled } from "./web-api";

export function registerCommunity(id: string, signal?: AbortSignal) {
  // Both hosts reach the relay directly; only the broker needs registering.
  if (nativeIdentityEnabled() || webCommunitiesEnabled()) {
    communityDestination(id);
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  return registerBrokerCommunity(id, signal);
}

export function connectCommunityTransport(id: string, signal?: AbortSignal) {
  if (nativeIdentityEnabled()) return connectNativeTransport(id, signal);
  if (webCommunitiesEnabled()) return connectWebCommunity(id, signal);
  return connectBrokerTransport("", signal, id);
}
