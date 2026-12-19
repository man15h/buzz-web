import { browserGitSource, httpsOrigin } from "./browser-store";
import type {
  ManagedChange,
  ManagedGitEntry,
  ManagedModes,
  ManagedPlugins,
  ManagedState,
  PluginInfo,
} from "./types";

// The web build's only plugin source: a `managed-plugins.json` that whoever
// runs the site serves beside the app (docs/managed-plugins.md#web-build).
// It is the desktop schema read by the browser's narrower Git import, plus a
// `userOrigin` per entry. The browser installs nothing this file doesn't name.

export const WEB_POLICY_PATH = "managed-plugins.json";
const LIMIT = 256 * 1024;
const LIST_TIMEOUT = 5_000;
const ENTRY_KEYS = new Set([
  "id",
  "repository",
  "reference",
  "commit",
  "path",
  "install",
  "update",
  "userOrigin",
]);
const ID = /^[a-z][a-z0-9.-]*$/;
const OWNER_REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

export type WebPolicyEntry = Omit<ManagedGitEntry, "state">;
export type WebPolicy = Readonly<{
  source: string;
  entries: readonly WebPolicyEntry[];
  problems: readonly string[];
}>;

const visible = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim() !== "" && [...value].length <= max;

function entryOf(value: unknown, reserved: (id: string) => boolean) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return "is not an object";
  const raw = value as Record<string, unknown>;
  const unknown = Object.keys(raw).find((key) => !ENTRY_KEYS.has(key));
  if ("url" in raw) return "URL entries need the Buzz desktop app";
  if (unknown) return `unknown field \`${unknown}\``;
  const { id, reference, commit, install, update, userOrigin } = raw;
  if (
    typeof id !== "string" ||
    !ID.test(id) ||
    !id.split(/[.-]/).every(Boolean)
  )
    return "has an invalid id";
  if (reserved(id)) return "is a plugin bundled with Buzz";
  if (typeof raw.repository !== "string") return "has no repository";
  const repository = OWNER_REPOSITORY.test(raw.repository)
    ? `https://github.com/${raw.repository}`
    : raw.repository;
  if (!visible(reference, 255)) return "has no reference";
  const pinned = typeof commit === "string" ? commit.toLowerCase() : "";
  const path = raw.path === undefined ? "." : raw.path;
  if (typeof path !== "string" || !browserGitSource(repository, pinned, path))
    return "needs a public GitHub repository, a full commit and a plain path";
  if (
    install !== undefined &&
    install !== "recommend" &&
    install !== "automatic" &&
    install !== "manual"
  )
    return "has an invalid install mode";
  if (update !== undefined && update !== "review" && update !== "automatic")
    return "has an invalid update mode";
  if (
    userOrigin !== undefined &&
    (typeof userOrigin !== "string" || !httpsOrigin(userOrigin))
  )
    return "needs userOrigin to be an https origin";
  // Checked above.
  const modes: ManagedModes = {
    ...(install !== undefined && {
      install: install as NonNullable<ManagedModes["install"]>,
    }),
    ...(update !== undefined && {
      update: update as NonNullable<ManagedModes["update"]>,
    }),
  };
  return {
    id,
    repository,
    reference,
    commit: pinned,
    path,
    ...modes,
    ...(typeof userOrigin === "string" && { userOrigin }),
  } satisfies WebPolicyEntry;
}

/** Parses a policy the way the desktop does: a broken file throws, a broken
 * entry is skipped and named in `problems`. */
export function parseWebPolicy(
  raw: string,
  reserved: (id: string) => boolean,
): WebPolicy {
  if (new TextEncoder().encode(raw).length > LIMIT)
    throw new Error("The plugin list is larger than 256 KiB");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("The plugin list is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("The plugin list must be an object");
  const policy = value as Record<string, unknown>;
  const unknown = Object.keys(policy).find(
    (key) => !["version", "source", "plugins"].includes(key),
  );
  if (unknown)
    throw new Error(`unknown field \`${unknown}\` in the plugin list`);
  if (policy.version !== 1 && policy.version !== 2)
    throw new Error("The plugin list must be version 1 or 2");
  if (!visible(policy.source, 80))
    throw new Error("The plugin list needs a source of 1 to 80 characters");
  if (!Array.isArray(policy.plugins) || policy.plugins.length > 256)
    throw new Error("The plugin list needs at most 256 plugins");
  const entries: WebPolicyEntry[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  policy.plugins.forEach((item, index) => {
    const entry = entryOf(item, reserved);
    const label =
      item && typeof item === "object" && "id" in item
        ? String(item.id)
        : `Entry ${index + 1}`;
    if (typeof entry === "string") problems.push(`${label} ${entry}.`);
    else if (seen.has(entry.id)) problems.push(`${label} is listed twice.`);
    else {
      seen.add(entry.id);
      // Version 1 only recommends.
      entries.push(
        policy.version === 1
          ? {
              id: entry.id,
              repository: entry.repository,
              reference: entry.reference,
              commit: entry.commit,
              path: entry.path,
              ...(entry.userOrigin !== undefined && {
                userOrigin: entry.userOrigin,
              }),
            }
          : entry,
      );
    }
  });
  return { source: policy.source, entries, problems };
}

/** Whether an installed plugin came from this entry's repository and folder. */
export function sameSource(
  entry: Pick<WebPolicyEntry, "repository" | "path">,
  plugin: PluginInfo,
) {
  const source = plugin.updateSource;
  return (
    !!source &&
    "repository" in source &&
    source.repository === entry.repository &&
    source.path === entry.path
  );
}

function stateOf(entry: WebPolicyEntry, plugins: readonly PluginInfo[]) {
  const installed = plugins.find((plugin) => plugin.manifest.id === entry.id);
  const state: ManagedState = !installed
    ? "missing"
    : !sameSource(entry, installed)
      ? "other"
      : installed.updateSource &&
          "commit" in installed.updateSource &&
          installed.updateSource.commit === entry.commit
        ? "current"
        : "outdated";
  return state;
}

/** The policy as Settings → Plugins shows it. It comes from the site's own
 * origin, so it counts as signed and its automatic modes apply. */
export function webManaged(
  policy: WebPolicy,
  plugins: readonly PluginInfo[],
  automatic: ManagedChange[],
): ManagedPlugins {
  return {
    status: "ready",
    path: WEB_POLICY_PATH,
    source: policy.source,
    plugins: policy.entries.map((entry) => ({
      ...entry,
      state: stateOf(entry, plugins),
    })),
    problems: [...policy.problems],
    signed: true,
    ...(automatic.length > 0 && { automatic }),
  };
}

/** Reads the site's policy; undefined when the site serves none. */
export async function fetchWebPolicy(
  reserved: (id: string) => boolean,
  request: typeof globalThis.fetch = (input, init) =>
    globalThis.fetch(input, init),
): Promise<WebPolicy | undefined> {
  const response = await request(
    `${import.meta.env.BASE_URL}${WEB_POLICY_PATH}`,
    {
      cache: "no-cache",
      credentials: "omit",
      redirect: "error",
      // The catalog waits on this read, so a site that never answers must not
      // hold the bundled plugins past the manager's own storage timeout.
      signal: AbortSignal.timeout(LIST_TIMEOUT),
    },
  );
  if (response.status === 404) return undefined;
  if (!response.ok)
    throw new Error(`The site answered ${response.status} for its plugin list`);
  return parseWebPolicy(await response.text(), reserved);
}
