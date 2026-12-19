import { invoke } from "@tauri-apps/api/core";
import { communityDestination } from "./destination";
import {
  connectNativeTransport,
  nativeRelayInfo,
  nativeRelayRequest,
  nativeRelaySigner,
} from "../relay/native";
import { hostCommunityRequest, type CommunityHost } from "./host-api";

const nativeHost: CommunityHost = {
  relayInfo: nativeRelayInfo,
  relayRequest: nativeRelayRequest,
  signer: nativeRelaySigner,
  connect: connectNativeTransport,
  resolveAgentCommunity: (community, target) =>
    invoke("relay_agent_resolve", {
      community: communityDestination(community).url,
      target,
    }),
};

export function nativeCommunityRequest(
  community: string,
  route: string,
  body?: unknown,
  caller?: AbortSignal,
): Promise<unknown> {
  return hostCommunityRequest(nativeHost, community, route, body, caller);
}
