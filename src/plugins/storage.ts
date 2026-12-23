import { LEGACY_PLUGIN_ID, PLUGIN_ID } from "../bundled/docs/links";
import { migrateAgentFlag } from "./migrate-agent-flag";
import legacyDefaults from "./legacy-defaults.json";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { RETIRED_PLUGIN_IDS } from "../features/navigation/buzz-links";
import {
  type BrowserPluginRecord,
  type BrowserPluginRecords,
  createBrowserPluginStore,
  indexedDbPluginRecords,
} from "./browser-store";
import { browserSecrets } from "../features/host/browser-secrets";
import {
  WEB_POLICY_PATH,
  type WebPolicy,
  fetchWebPolicy,
  sameSource,
  webManaged,
} from "./web-policy";
import type {
  Catalog,
  CatalogRead,
  GitImports,
  ManagedChange,
  PluginInfo,
  StorageResult,
  ManagementAction,
  PluginImports,
} from "./types";

export const desktop = isTauri();
const storageKey = "buzzodz.plugins.v1";
// Set once saved flags hold only explicit choices. It lives outside the
// settings record because older releases rewrite that record without unknown
// fields.
const choicesOnlyKey = "buzzodz.plugins.v1.choices-only";
// Settings owns this ID now, and older releases still bundle it.
const PAIRING_ID = "buzz.pairing";
// Plugins the person removed, which the list's automatic installs leave out.
const removedKey = "buzzodz.plugins.web-policy.removed";
const POLICY_TTL = 5 * 60_000;

const installedInfo = (record: BrowserPluginRecord): PluginInfo => ({
  manifest: record.manifest,
  source: "external",
  enabled: record.enabled,
  revision: record.revision,
  previous: null,
  hasSignature: false,
  publisher: null,
  reloadable: false,
  updateSource: record.source,
  error: null,
  ...(record.userOrigin !== undefined && { userOrigin: record.userOrigin }),
});

export function createPluginStorage(
  bundledCatalog: () => Catalog["plugins"],
  {
    builtIn = [],
    records = indexedDbPluginRecords(),
    fetch,
  }: {
    /** Host-owned feature IDs, which have no catalog entry but stay reserved. */
    builtIn?: readonly string[];
    /** Where the browser keeps the plugins it installed. */
    records?: BrowserPluginRecords;
    fetch?: typeof globalThis.fetch;
  } = {},
) {
  const reserved = (id: string) =>
    id === PAIRING_ID ||
    builtIn.includes(id) ||
    Object.hasOwn(RETIRED_PLUGIN_IDS, id) ||
    bundledCatalog().some((plugin) => plugin.manifest.id === id);
  type PolicyRead = { policy?: WebPolicy; error?: string };
  let policyRead: { at: number; result: Promise<PolicyRead> } | undefined;
  function readPolicy(force = false) {
    if (!force && policyRead && Date.now() - policyRead.at < POLICY_TTL)
      return policyRead.result;
    const result = fetchWebPolicy(reserved, fetch).then(
      (policy): PolicyRead => (policy ? { policy } : {}),
      (error: unknown): PolicyRead => ({ error: String(error) }),
    );
    policyRead = { at: Date.now(), result };
    return result;
  }
  const browserStore = desktop
    ? undefined
    : createBrowserPluginStore({
        records,
        reserved,
        listed: async ({ repository, commit, path }) => {
          const entry = (await readPolicy()).policy?.entries.find(
            (item) =>
              item.repository === repository &&
              (commit === undefined || item.commit === commit) &&
              item.path === path,
          );
          return (
            entry && {
              id: entry.id,
              commit: entry.commit,
              ...(entry.userOrigin !== undefined && {
                userOrigin: entry.userOrigin,
              }),
            }
          );
        },
        ...(fetch && { fetch }),
      });
  function removedIds() {
    try {
      const value: unknown = JSON.parse(
        localStorage.getItem(removedKey) ?? "[]",
      );
      return new Set(Array.isArray(value) ? value.map(String) : []);
    } catch {
      return new Set<string>();
    }
  }
  const automatic: ManagedChange[] = [];
  // One attempt per pin and page load, so a failing entry isn't refetched on every read.
  const attempted = new Set<string>();
  let applying: Promise<boolean> | undefined;
  /** Installs and updates the list's automatic entries; true when any changed. */
  async function applyAutomatic(policy: WebPolicy, plugins: PluginInfo[]) {
    if (!browserStore) return false;
    const removed = removedIds();
    let changed = false;
    for (const entry of policy.entries) {
      const installed = plugins.find(
        (plugin) => plugin.manifest.id === entry.id,
      );
      const pin =
        installed?.updateSource && "commit" in installed.updateSource
          ? installed.updateSource.commit
          : undefined;
      const install =
        entry.install === "automatic" && !installed && !removed.has(entry.id);
      const update =
        entry.update === "automatic" &&
        !!installed &&
        sameSource(entry, installed) &&
        pin !== entry.commit;
      const key = `${entry.id}@${entry.commit}`;
      if ((!install && !update) || attempted.has(key)) continue;
      attempted.add(key);
      try {
        const preview = await browserStore.git(
          entry.repository,
          entry.reference,
          undefined,
          { commit: entry.commit, path: entry.path },
        );
        const candidate = preview.candidates[0];
        // As on desktop, an update asking for different access is reviewed.
        if (
          !candidate ||
          (installed &&
            JSON.stringify(candidate.manifest.host ?? null) !==
              JSON.stringify(installed.manifest.host ?? null))
        ) {
          await browserStore.discard(preview.token);
          continue;
        }
        await browserStore.install(preview.token, entry.path);
        if (install) await browserStore.setEnabled(entry.id, true);
        automatic.push({
          id: entry.id,
          name: candidate.manifest.name,
          revision: candidate.revision,
          action: install ? "installed" : "updated",
        });
        changed = true;
      } catch {
        // Left missing or outdated, for the person to review.
      }
    }
    return changed;
  }
  function webCatalog(reset = false): StorageResult {
    const catalog: Catalog = {
      profile: "browser",
      location: "This browser",
      plugins: bundledCatalog(),
    };
    try {
      const raw = localStorage.getItem(storageKey);
      const marked = localStorage.getItem(choicesOnlyKey) !== null;
      const flags: Record<string, boolean> = {};
      if (raw !== null && !reset) {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== "object" || !("version" in value))
          throw new Error("Invalid browser plugin settings");
        if (
          value.version === 1 &&
          "enabled" in value &&
          typeof value.enabled === "boolean"
        ) {
          // This retired format controlled only the removed Welcome demo.
        } else if (
          (value.version === 2 || value.version === 3) &&
          "enabled" in value &&
          value.enabled &&
          typeof value.enabled === "object" &&
          !Array.isArray(value.enabled) &&
          Object.values(value.enabled).every(
            (flag) => typeof flag === "boolean",
          )
        ) {
          Object.assign(flags, value.enabled);
          if (flags[LEGACY_PLUGIN_ID] !== undefined) {
            flags[PLUGIN_ID] ??= flags[LEGACY_PLUGIN_ID];
            delete flags[LEGACY_PLUGIN_ID];
          }
          if (value.version === 2) {
            migrateAgentFlag(flags);
          }
        } else throw new Error("Invalid browser plugin settings");
      }
      if (!marked && !reset) {
        const existing =
          raw !== null ||
          Object.keys(localStorage).some((key) =>
            /^buzz-client\.v1:[a-f0-9]{64}$/.test(key),
          );
        const legacy: Partial<Record<string, boolean>> = existing
          ? legacyDefaults
          : {};
        // Earlier releases saved every plugin's state, so a saved value that
        // matches the current default can't be told apart from no choice.
        for (const plugin of catalog.plugins) {
          const id = plugin.manifest.id;
          const saved = flags[id] ?? legacy[id];
          if (saved === undefined || saved === plugin.enabled) delete flags[id];
          else flags[id] = saved;
        }
      }
      for (const plugin of catalog.plugins)
        plugin.enabled = flags[plugin.manifest.id] ?? plugin.enabled;
      const saved = JSON.stringify({ version: 3, enabled: flags });
      if (saved !== raw) localStorage.setItem(storageKey, saved);
      if (!marked) localStorage.setItem(choicesOnlyKey, "1");
    } catch (error) {
      return { status: "recovery", reason: String(error), canReset: true };
    }
    // Channels is required even when an older installation saved it disabled.
    for (const plugin of catalog.plugins)
      if (plugin.manifest.id === "buzz.channels") plugin.enabled = true;
    return { status: "ready", catalog, externalPluginsPaused: false };
  }
  // Plugins this browser installed follow the bundled ones; a bundled ID wins.
  // Only those the site's list still names run; the rest stay stored, unused.
  async function browserCatalog(
    reset = false,
    refresh = false,
  ): Promise<StorageResult> {
    const result = webCatalog(reset);
    if (result.status !== "ready" || !browserStore) return result;
    const bundled = new Set(
      result.catalog.plugins.map((plugin) => plugin.manifest.id),
    );
    const { policy, error } = await readPolicy(refresh);
    const installed = async () =>
      // A failed read leaves installed plugins out of this catalog, not deleted.
      (await browserStore.list().catch(() => []))
        .filter(
          (record) =>
            !bundled.has(record.id) &&
            policy?.entries.some(
              (entry) =>
                entry.id === record.id &&
                entry.repository === record.source.repository &&
                entry.path === record.source.path,
            ),
        )
        .map(installedInfo);
    let plugins = await installed();
    if (policy) {
      applying ??= applyAutomatic(policy, [
        ...result.catalog.plugins,
        ...plugins,
      ]).finally(() => {
        applying = undefined;
      });
      if (await applying) plugins = await installed();
    }
    result.catalog.plugins.push(...plugins);
    if (policy)
      result.managed = webManaged(policy, result.catalog.plugins, automatic);
    else if (error)
      result.managed = {
        status: "invalid",
        path: WEB_POLICY_PATH,
        reason: error,
      };
    return result;
  }
  /** `inUse`: plugins running agent work, which an update with no review must not stop.
   * `known`: the key of the last read, answered with `unchanged` while it holds. */
  async function getCatalog(
    inUse?: readonly string[],
    known?: string,
  ): Promise<CatalogRead> {
    if (desktop) return invoke("plugin_catalog", { inUse, known });
    const result = await browserCatalog();
    const key = JSON.stringify(result);
    return key === known ? { status: "unchanged" } : { ...result, key };
  }
  async function refreshManaged(): Promise<StorageResult> {
    return desktop
      ? invoke("plugin_managed_refresh")
      : browserCatalog(false, true);
  }
  async function changePlugin(
    action: ManagementAction,
    id: string,
  ): Promise<StorageResult> {
    if (desktop) return invoke("plugin_change", { action, id });
    const result = await browserCatalog();
    if (result.status === "recovery")
      throw new Error("Recover browser settings before editing them");
    const { catalog } = result;
    const plugin = catalog.plugins.find((p) => p.manifest.id === id);
    if (browserStore && plugin?.source === "external") {
      if (action === "remove") {
        // Its saved credentials go first, so none outlives the plugin.
        await browserSecrets().clearPlugin(id);
        await browserStore.remove(id);
        localStorage.setItem(
          removedKey,
          JSON.stringify([...removedIds().add(id)]),
        );
      } else if (action === "enable" || action === "disable")
        await browserStore.setEnabled(id, action === "enable");
      else
        throw new Error(
          "Browser plugins can only be enabled, disabled or removed",
        );
      return browserCatalog();
    }
    if (
      !catalog.plugins.some((p) => p.manifest.id === id) ||
      (action !== "enable" && action !== "disable")
    )
      throw new Error("Bundled plugins can only be enabled or disabled");
    if (id === "buzz.channels" && action === "disable")
      throw new Error("Channels is required and cannot be disabled");
    // The catalog read above normalized the saved choices.
    const { enabled } = JSON.parse(localStorage.getItem(storageKey) ?? "") as {
      enabled: Record<string, boolean>;
    };
    enabled[id] = action === "enable";
    localStorage.setItem(storageKey, JSON.stringify({ version: 3, enabled }));
    return browserCatalog();
  }
  async function recoverSettings(): Promise<StorageResult> {
    if (desktop) return invoke("plugin_recover");
    const raw = localStorage.getItem(storageKey);
    if (raw !== null)
      localStorage.setItem(`${storageKey}.backup.${Date.now()}`, raw);
    return browserCatalog(true);
  }
  async function readModule(id: string, revision: string): Promise<string> {
    if (browserStore) return browserStore.readModule(id, revision);
    return invoke("plugin_module", { id, revision });
  }
  async function reloadPlugin(id: string): Promise<StorageResult> {
    if (!desktop) throw new Error("Plugin reload requires the desktop app");
    return invoke("plugin_reload", { id });
  }

  const imports: PluginImports | undefined = desktop
    ? {
        folder: (path) =>
          invoke("plugin_import_folder", path ? { path } : undefined),
        checkPath: (path) =>
          invoke("plugin_import_folder", { path, checkOnly: true }),
        checkFolder: (id) => invoke("plugin_update_check", { id }),
        previewFolder: (id) => invoke("plugin_update_preview", { id }),
        files: (source, files) =>
          invoke("plugin_import_folder", { upload: { source, files } }),
        git: (repository, reference, authorization, scope) =>
          invoke("plugin_import_git", {
            repository,
            reference,
            authorization,
            commit: scope?.commit,
            path: scope?.path,
            follow: scope?.follow,
          }),
        checkGit: (repository, reference, authorization, scope) =>
          invoke("plugin_import_git", {
            repository,
            reference,
            authorization,
            commit: scope?.commit,
            path: scope?.path,
            follow: scope?.follow,
            checkOnly: true,
          }),
        url: (url, sha256, reviewedUpdate) =>
          invoke(
            "plugin_import_url",
            reviewedUpdate ? { url, sha256, reviewedUpdate } : { url, sha256 },
          ),
        install: (token, path, options) =>
          invoke(
            "plugin_import_install",
            options?.userOrigin === undefined
              ? { token, path }
              : { token, path, userOrigin: options.userOrigin },
          ),
        discard: (token) => invoke("plugin_import_discard", { token }),
      }
    : undefined;
  // The browser reads public GitHub plugins the site's list pins, and nothing else.
  const gitImports: GitImports | undefined = browserStore && {
    git: browserStore.git,
    checkGit: browserStore.checkGit,
    install: async (token, path, options) => {
      await browserStore.install(token, path, options);
      return browserCatalog();
    },
    discard: browserStore.discard,
  };
  return {
    getCatalog,
    changePlugin,
    recoverSettings,
    readModule,
    reloadPlugin,
    refreshManaged,
    imports,
    gitImports,
  };
}
export type PluginStorage = Omit<
  ReturnType<typeof createPluginStorage>,
  "imports" | "gitImports" | "refreshManaged"
> & {
  imports?: PluginImports | undefined;
  /** Present only in the browser, which installs only what the site's list names. */
  gitImports?: GitImports | undefined;
  refreshManaged?: (() => Promise<StorageResult>) | undefined;
};
