import type { PluginManifest } from "./api";
import type { GitScope, ImportPreview, InstallOptions } from "./types";

// The browser keeps plugins it installed from public GitHub repositories,
// each pinned to one commit and read from raw.githubusercontent.com. It
// mirrors the native Git import's checks for an unsigned `plugin.js` beside
// its `manifest.json`; signed releases, folders and URLs need the desktop app.
// With `listed`, it reads only what the site's plugin list names.

export type BrowserPluginRecord = Readonly<{
  id: string;
  manifest: PluginManifest;
  code: string;
  revision: string;
  enabled: boolean;
  source: Readonly<{
    repository: string;
    reference: string;
    path: string;
    commit: string;
  }>;
  /** The origin entered at install, under `host.userOrigin`; older records have none. */
  userOrigin?: string;
}>;
export type BrowserPluginRecords = Readonly<{
  list(): Promise<BrowserPluginRecord[]>;
  put(record: BrowserPluginRecord): Promise<void>;
  delete(id: string): Promise<void>;
}>;

const DATABASE = "buzzodz.plugins";
const STORE = "installed";
const LIMIT = 8 * 1024 * 1024;
const GITHUB = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SEGMENT = /^[A-Za-z0-9._@+-]{1,100}$/;
const MANIFEST_KEYS = new Set([
  "id",
  "name",
  "apiVersion",
  "minBuzzVersion",
  "description",
  "updates",
  "discovery",
  "host",
]);
const HOST_KEYS = new Set([
  "federatedIdentity",
  "agentHooks",
  "agentExecution",
  "agentPromptSections",
  "commands",
  "networkOrigins",
  "userOrigin",
  "processes",
  "mcp",
  "files",
  "fileWrites",
  "privateFolders",
  "managedFiles",
  "publicImages",
  "publicPages",
  "secrets",
  "webhookGateway",
  "deviceSettingWrites",
  "agentInstructionReads",
]);
const unsupported =
  "This browser installs only plugins from public GitHub repositories; use the Buzz desktop app for other sources.";

/** Whether `value` is an exact HTTPS origin, as `networkOrigins` entries
 * are: no user info, path, query or trailing slash. Mirrors the native check. */
export function httpsOrigin(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.origin === value
    );
  } catch {
    return false;
  }
}

function githubRepository(repository: string) {
  const match = GITHUB.exec(repository);
  if (!match) return null;
  const [, owner = "", repo = ""] = match;
  const name = repo.replace(/\.git$/, "");
  if (
    [owner, name].some((part) => part === "" || part === "." || part === "..")
  )
    return null;
  return {
    owner,
    name,
    api: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
  };
}

/** Whether the browser can install a Git source: a public GitHub repository at a full commit. */
export function browserGitSource(
  repository: string,
  commit: string | undefined,
  path = ".",
) {
  const located = githubRepository(repository);
  if (!located || !commit || !COMMIT.test(commit)) return null;
  const segments = path === "." ? [] : path.split("/");
  if (
    segments.length > 8 ||
    segments.some(
      (segment) =>
        segment === "." || segment === ".." || !SEGMENT.test(segment),
    )
  )
    return null;
  const parts = [located.owner, located.name, commit, ...segments];
  return {
    path,
    api: located.api,
    base: `https://raw.githubusercontent.com/${parts.map(encodeURIComponent).join("/")}`,
  };
}

/** Records in IndexedDB; none when the browser has no IndexedDB. A failed read rejects. */
export function indexedDbPluginRecords(
  factory: IDBFactory | undefined = globalThis.indexedDB,
): BrowserPluginRecords {
  let opening: Promise<IDBDatabase> | undefined;
  function database() {
    if (!factory)
      return Promise.reject(new Error("This browser can't store plugins"));
    if (!opening) {
      const attempt = new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open(DATABASE, 1);
        request.onupgradeneeded = () =>
          request.result.createObjectStore(STORE, { keyPath: "id" });
        request.onsuccess = () => {
          const db = request.result;
          // A closed connection is reopened on the next use.
          const forget = () => {
            if (opening === attempt) opening = undefined;
          };
          db.onclose = forget;
          db.onversionchange = () => {
            forget();
            db.close();
          };
          resolve(db);
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () =>
          reject(new Error("Plugin storage is open in an older tab"));
      });
      opening = attempt;
      void attempt.catch(() => {
        if (opening === attempt) opening = undefined;
      });
    }
    return opening;
  }
  async function run<T>(
    mode: IDBTransactionMode,
    use: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = use(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () =>
        reject(tx.error ?? new Error("Plugin storage write aborted"));
    });
  }
  return {
    list: async () =>
      factory
        ? run<BrowserPluginRecord[]>("readonly", (store) => store.getAll())
        : [],
    put: (record) =>
      run("readwrite", (store) => store.put(record)).then(() => {}),
    delete: (id) =>
      run("readwrite", (store) => store.delete(id)).then(() => {}),
  };
}

const bytes = (value: string) => new TextEncoder().encode(value).length;
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim() !== "" && bytes(value) <= max;

// Mirrors `valid_id` in the plugin manager.
const validId = (id: unknown): id is string =>
  typeof id === "string" &&
  id.length <= 80 &&
  /^[a-z][a-z0-9.-]*$/.test(id) &&
  id.split(/[.-]/).every(Boolean);

function release(version: string) {
  const parts = version.split(".");
  return (
    parts.length === 3 &&
    parts.every((part) => /^(?:0|[1-9][0-9]{0,8})$/.test(part))
  );
}

/** The checks `Manifest::validate` makes that don't depend on the native host. */
function parseManifest(raw: string): PluginManifest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("manifest.json is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("manifest.json must be an object");
  const manifest = value as Record<string, unknown>;
  const unknown = Object.keys(manifest).find((key) => !MANIFEST_KEYS.has(key));
  if (unknown) throw new Error(`unknown field \`${unknown}\` in manifest.json`);
  if (!validId(manifest.id))
    throw new Error(
      "Invalid identifier (use lowercase letters, digits, dots or hyphens)",
    );
  if (!text(manifest.name, 80))
    throw new Error("Name must contain 1–80 bytes of text");
  if (manifest.description !== undefined && !text(manifest.description, 280))
    throw new Error("Description must contain 1–280 bytes of text");
  if (manifest.apiVersion !== 1)
    throw new Error("Only page plugin API version 1 is supported");
  if (
    manifest.minBuzzVersion !== undefined &&
    (typeof manifest.minBuzzVersion !== "string" ||
      !release(manifest.minBuzzVersion))
  )
    throw new Error("minBuzzVersion must be a release version such as 1.2.0");
  const { updates, discovery, host } = manifest as {
    updates?: unknown;
    discovery?: { category?: unknown; tags?: unknown };
    host?: unknown;
  };
  if (
    updates !== undefined &&
    (!updates ||
      typeof updates !== "object" ||
      Object.keys(updates).join() !== "defaultEnabled" ||
      typeof (updates as { defaultEnabled: unknown }).defaultEnabled !==
        "boolean")
  )
    throw new Error("Invalid updates declaration");
  if (discovery !== undefined) {
    if (!discovery || typeof discovery !== "object")
      throw new Error("Invalid discovery metadata");
    if (discovery.category !== undefined && !validId(discovery.category))
      throw new Error("Invalid discovery category");
    const tags = discovery.tags ?? [];
    if (!Array.isArray(tags) || tags.length > 16)
      throw new Error("Too many discovery tags");
    const seen = new Set<string>();
    for (const tag of tags) {
      if (!text(tag, 80) || /\p{Cc}/u.test(tag))
        throw new Error(
          "Discovery tags must contain 1–80 bytes of text without control characters",
        );
      const key = tag.trim().split(/\s+/).join(" ").toLowerCase();
      if (seen.has(key)) throw new Error("Duplicate discovery tag");
      seen.add(key);
    }
  }
  if (host !== undefined) {
    if (!host || typeof host !== "object" || Array.isArray(host))
      throw new Error("Invalid host declaration");
    const grant = Object.keys(host).find((key) => !HOST_KEYS.has(key));
    if (grant) throw new Error(`unknown field \`${grant}\` in host`);
    const { userOrigin } = host as { userOrigin?: unknown };
    if (userOrigin !== undefined && userOrigin !== true)
      throw new Error("Invalid userOrigin declaration");
  }
  return manifest as PluginManifest;
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** The list entry for a source: its plugin id, pinned commit and server
 * address, if any. */
export type ListedSource = Readonly<{
  id: string;
  commit: string;
  userOrigin?: string;
}>;

export function createBrowserPluginStore({
  records,
  reserved,
  listed,
  fetch: request = (input, init) => globalThis.fetch(input, init),
}: {
  records: BrowserPluginRecords;
  /** Bundled, built-in and retired IDs, which an installed plugin can't take. */
  reserved(id: string): boolean;
  /** The list entry naming this source, at this commit when given;
   * undefined refuses it. */
  listed?: (
    source: Readonly<{ repository: string; commit?: string; path: string }>,
  ) => Promise<ListedSource | undefined>;
  fetch?: typeof globalThis.fetch;
}) {
  // A read plugin, with the server address its list entry gives, if any.
  type GitRead = Omit<BrowserPluginRecord, "enabled"> & {
    listedOrigin?: string;
  };
  const pending = new Map<string, GitRead>();
  const unlisted = () =>
    new Error(
      "This site's plugin list doesn't name this plugin at this commit.",
    );

  async function read(url: string) {
    const response = await request(url, {
      redirect: "error",
      credentials: "omit",
    });
    if (response.status === 404) return null;
    if (!response.ok)
      throw new Error(`GitHub answered ${response.status} for ${url}`);
    const tooLarge = () => new Error("File exceeds its size limit");
    if (Number(response.headers.get("content-length")) > LIMIT)
      throw tooLarge();
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > LIMIT) {
        void reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.length;
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      throw new Error(`${url.split("/").pop()} must be UTF-8`);
    }
  }

  /** The commit `reference` names now: a branch of that name first, then a
   * tag, or the default branch when it is empty. A failed lookup, rate
   * limits included, stops the install. */
  async function head(api: string, reference: string) {
    const name = reference.replace(/^refs\/heads\//, "");
    const label = name || "the repository default branch";
    if (name.includes("..") || !/^[\w./@+-]*$/.test(name))
      throw new Error(`${label} is not a branch or tag the browser can read`);
    const encoded = name.split("/").map(encodeURIComponent).join("/");
    // This media type answers with the commit id alone.
    const lookup = (ref: string) =>
      request(`${api}/commits/${ref}`, {
        redirect: "error",
        credentials: "omit",
        headers: { accept: "application/vnd.github.sha" },
      }).catch(() => null);
    let response = await lookup(name ? `refs/heads/${encoded}` : "HEAD");
    if (name && (response?.status === 404 || response?.status === 422))
      response = await lookup(`refs/tags/${encoded}`);
    const commit = response?.ok
      ? (await response.text().catch(() => "")).trim().toLowerCase()
      : "";
    if (!COMMIT.test(commit))
      throw new Error(
        `GitHub could not find ${label} in this repository; check the branch or tag, or try again later.`,
      );
    return commit;
  }

  /** Like the desktop's ancestry check: GitHub serves a fork's commits under the
   * parent's address, so a commit counts only once `reference` contains it. A
   * refused or failed check, rate limits included, stops the install. */
  async function onReference(api: string, commit: string, reference: string) {
    const name = reference.replace(/^refs\/heads\//, "");
    const label = name || "the repository default branch";
    if (name.includes("..") || !/^[\w./@+-]*$/.test(name))
      throw new Error(`${label} is not a branch the browser can check`);
    const encoded = name.split("/").map(encodeURIComponent).join("/");
    // Compare resolves commit ids and pull refs too, which a fork can supply,
    // so only a branch of the repository, or else a tag, may vouch.
    const compare = (target: string) =>
      request(`${api}/compare/${commit}...${target}?per_page=1`, {
        redirect: "error",
        credentials: "omit",
      }).catch(() => null);
    let response = await compare(name ? `refs/heads/${encoded}` : "HEAD");
    if (name && response?.status === 404)
      response = await compare(`refs/tags/${encoded}`);
    const result: unknown = response?.ok
      ? await response.json().catch(() => null)
      : null;
    if (!result || typeof result !== "object" || !("behind_by" in result))
      throw new Error(
        `GitHub could not confirm that commit ${commit} is on ${label}; try again later.`,
      );
    if (result.behind_by !== 0)
      throw new Error(
        `Commit ${commit} is not on ${label}, so it cannot be installed from there.`,
      );
  }

  /** Reads the plugin at `scope.path` of `scope.commit` once `reference`
   * holds it. Without a commit, reads the one `reference` names now. */
  async function readGit(
    repository: string,
    reference: string,
    scope?: GitScope,
  ): Promise<GitRead> {
    const repo = scope?.follow ? null : githubRepository(repository);
    // With a list, a source is at the commit the list pins, not its branch head.
    const pinned =
      listed && repo && !scope?.commit
        ? await listed({ repository, path: scope?.path ?? "." })
        : undefined;
    if (listed && repo && !scope?.commit && !pinned) throw unlisted();
    const commit =
      scope?.commit ??
      pinned?.commit ??
      (repo ? await head(repo.api, reference) : undefined);
    const located = repo && browserGitSource(repository, commit, scope?.path);
    if (!located || !commit) throw new Error(unsupported);
    const { path, api, base } = located;
    // Checked before any read, so nothing unlisted is fetched.
    const entry = listed
      ? (pinned ?? (await listed({ repository, commit, path })))
      : undefined;
    if (listed && !entry) throw unlisted();
    // A commit just read from `reference` is on it; any other needs checking.
    if (scope?.commit || pinned) await onReference(api, commit, reference);
    const manifestText = await read(`${base}/manifest.json`);
    if (manifestText === null)
      throw new Error(`This commit has no plugin at ${path}.`);
    const code = await read(`${base}/plugin.js`);
    if (code === null) {
      // A failed probe reads as an unbuilt plugin, the usual case.
      const signed = await request(`${base}/plugin.artifact.json`, {
        method: "HEAD",
        redirect: "error",
        credentials: "omit",
      }).then(
        (response) => response.ok,
        () => false,
      );
      throw new Error(
        signed
          ? "This plugin is a signed release, which only the Buzz desktop app can install."
          : "No built plugin.js beside manifest.json; build the plugin first",
      );
    }
    const manifest = parseManifest(manifestText);
    if (reserved(manifest.id))
      throw new Error("Cannot replace a bundled plugin");
    if (entry && entry.id !== manifest.id)
      throw new Error(
        `The plugin at ${path} is ${manifest.id}, not ${entry.id}.`,
      );
    if (!code.trim()) throw new Error("Plugin module is empty");
    const artifact = JSON.stringify({ manifest, code });
    if (bytes(artifact) > LIMIT)
      throw new Error("Plugin artifact exceeds 8 MiB");
    const revision = await sha256(artifact);
    return {
      id: manifest.id,
      manifest,
      code,
      revision,
      source: { repository, reference, path, commit },
      ...(entry?.userOrigin !== undefined && {
        listedOrigin: entry.userOrigin,
      }),
    };
  }
  function preview(
    token: string,
    { manifest, revision, source }: Omit<BrowserPluginRecord, "enabled">,
  ): ImportPreview {
    return {
      token,
      source: source.repository,
      commit: source.commit,
      candidates: [
        {
          path: source.path,
          manifest,
          revision,
          publisher: null,
          readmeRevision: null,
          iconPngRevision: null,
          iconJpgRevision: null,
        },
      ],
      warnings: [],
    };
  }
  async function git(
    repository: string,
    reference: string,
    _authorization?: string,
    scope?: GitScope,
  ): Promise<ImportPreview> {
    const record = await readGit(repository, reference, scope);
    const token = crypto.randomUUID();
    pending.set(token, record);
    return preview(token, record);
  }
  /** Reads like `git` without holding a preview to install. */
  async function checkGit(
    repository: string,
    reference: string,
    _authorization?: string,
    scope?: GitScope,
  ): Promise<ImportPreview> {
    return preview("", await readGit(repository, reference, scope));
  }

  /** Saves a previewed plugin; a new one starts disabled, an update keeps its
   * switch. A plugin that declares `host.userOrigin` needs a valid one. */
  async function install(
    token: string,
    path: string,
    options?: InstallOptions,
  ) {
    const record = pending.get(token);
    if (!record || record.source.path !== path)
      throw new Error("This plugin preview expired; review it again");
    if (reserved(record.id)) throw new Error("Cannot replace a bundled plugin");
    // The list's address wins over one typed at install.
    const { listedOrigin, ...saved } = record;
    const userOrigin = listedOrigin ?? options?.userOrigin;
    const declared = record.manifest.host?.userOrigin === true;
    if (declared && !(userOrigin && httpsOrigin(userOrigin)))
      throw new Error(
        "Enter your server’s https address to install this plugin",
      );
    const existing = (await records.list()).find(
      (item) => item.id === record.id,
    );
    await records.put({
      ...saved,
      ...(declared && userOrigin ? { userOrigin } : {}),
      enabled: existing?.enabled ?? false,
    });
    pending.delete(token);
  }

  return {
    git,
    checkGit,
    install,
    discard: async (token: string) => {
      pending.delete(token);
    },
    list: () => records.list(),
    async setEnabled(id: string, enabled: boolean) {
      const record = (await records.list()).find((item) => item.id === id);
      if (!record) throw new Error("This plugin is not installed");
      await records.put({ ...record, enabled });
    },
    remove: (id: string) => records.delete(id),
    async readModule(id: string, revision: string) {
      const record = (await records.list()).find((item) => item.id === id);
      if (!record || record.revision !== revision)
        throw new Error("This plugin revision is not installed");
      return record.code;
    },
  };
}
export type BrowserPluginStore = ReturnType<typeof createBrowserPluginStore>;
