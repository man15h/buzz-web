import {
  type BrowserPluginRecords,
  indexedDbPluginRecords,
} from "../../plugins/browser-store";
import {
  type EntryOutcome,
  type SecretSlot,
  type SecretStatus,
  type StatusInvalidated,
  slotPolicy,
} from "./secrets";

// The browser keeps plugin credentials in their own IndexedDB database, apart
// from plugin code. Code in this page can read that database, as it can read
// everything else here: the host keeps a value off requests its slot doesn't
// declare, but it can't hide it from an installed plugin.

const DATABASE = "buzzodz.plugin-secrets";
const STORE = "values";
const VALUE =
  "A credential must be 16–512 visible ASCII characters, with no spaces";
const MISSING = "No credential is saved for this request";

/** One saved value, with the slot policy it was saved under. */
export type BrowserSecretRow = Readonly<{
  plugin: string;
  slot: string;
  policy: string;
  value: string;
}>;
export type BrowserSecretRecords = Readonly<{
  get(plugin: string, slot: string): Promise<BrowserSecretRow | undefined>;
  put(row: BrowserSecretRow): Promise<void>;
  /** Without `slot`, every value of `plugin`. */
  delete(plugin: string, slot?: string): Promise<void>;
  clear(): Promise<void>;
}>;
/** What the in-page form shows and where its value goes. */
export type BrowserEntryForm = Readonly<{
  plugin: string;
  label: string;
  origins: readonly string[];
  replace: boolean;
  submit(value: Uint8Array): Promise<void>;
}>;

/** Rows in IndexedDB; none when the browser has no IndexedDB. A failed read rejects. */
export function indexedDbSecretRecords(
  factory: IDBFactory | undefined = globalThis.indexedDB,
): BrowserSecretRecords {
  let opening: Promise<IDBDatabase> | undefined;
  function database() {
    if (!factory)
      return Promise.reject(new Error("This browser can't save credentials"));
    if (!opening) {
      const attempt = new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open(DATABASE, 1);
        request.onupgradeneeded = () =>
          request.result.createObjectStore(STORE, {
            keyPath: ["plugin", "slot"],
          });
        request.onsuccess = () => {
          const db = request.result;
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
          reject(new Error("Saved credentials are open in an older tab"));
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
        reject(tx.error ?? new Error("Credential storage write aborted"));
    });
  }
  return {
    get: async (plugin, slot) =>
      factory
        ? run<BrowserSecretRow | undefined>("readonly", (store) =>
            store.get([plugin, slot]),
          )
        : undefined,
    put: (row) => run("readwrite", (store) => store.put(row)).then(() => {}),
    async delete(plugin, slot) {
      if (!factory) return;
      // Arrays sort after strings, so this spans every slot of `plugin`.
      const key =
        slot === undefined
          ? IDBKeyRange.bound([plugin], [plugin, []])
          : [plugin, slot];
      await run("readwrite", (store) => store.delete(key));
    },
    async clear() {
      if (factory) await run("readwrite", (store) => store.clear());
    },
  };
}

/** The origins a slot's value may go to, with `"user"` as the entered one. */
export function slotOrigins(slot: SecretSlot, userOrigin: string | undefined) {
  return slot.origins.flatMap((origin) =>
    origin !== "user" ? [origin] : userOrigin ? [userOrigin] : [],
  );
}

/** The slot's authority with its origins resolved, saved beside the value:
 * a new server address or slot policy reads as no value. */
export function slotFingerprint(
  slot: SecretSlot,
  userOrigin: string | undefined,
) {
  return JSON.stringify(
    slotPolicy({ ...slot, origins: slotOrigins(slot, userOrigin) }),
  );
}

type Target = Readonly<{ id: string; revision: string; slot: string }>;

/** Saved credentials for the plugins this browser installed, answering as
 * native does: failures reject with their message. */
export function createBrowserSecrets({
  records,
  plugins,
  entry = async (form) =>
    (await import("./BrowserSecretEntry")).showSecretEntry(form),
}: {
  records: BrowserSecretRecords;
  plugins: BrowserPluginRecords;
  /** Shows the in-page form and settles once it ends. */
  entry?: (form: BrowserEntryForm) => Promise<"saved" | "cancelled">;
}) {
  const listeners = new Set<(notice: StatusInvalidated) => void>();
  // Settings reads status for an identity; this browser keeps one set for all.
  const viewers = new Set<string>();
  let form: Promise<"saved" | "cancelled"> | undefined;

  async function declared({ id, revision, slot }: Target, enabled = false) {
    const plugin = (await plugins.list()).find((item) => item.id === id);
    if (!plugin || plugin.revision !== revision || (enabled && !plugin.enabled))
      throw new Error("Plugin was disabled or updated; refresh the catalog");
    const found = plugin.manifest.host?.secrets?.find(
      (item) => item.id === slot,
    );
    if (!found) throw new Error("This plugin doesn’t declare that credential");
    const userOrigin =
      plugin.manifest.host?.userOrigin === true ? plugin.userOrigin : undefined;
    return {
      name: plugin.manifest.name,
      slot: found,
      userOrigin,
      policy: slotFingerprint(found, userOrigin),
    };
  }
  /** The saved row, once it still matches the slot's policy; a stale one goes. */
  async function saved(target: Target, policy: string) {
    const row = await records.get(target.id, target.slot);
    if (row && row.policy !== policy) {
      await records.delete(target.id, target.slot);
      return undefined;
    }
    return row;
  }
  function changed({ id, revision, slot }: Target) {
    for (const viewer of viewers)
      for (const on of listeners)
        on({ scope: "slot", viewer, id, revision, slot });
  }
  async function show(target: Target): Promise<"saved" | "cancelled"> {
    const { name, slot, userOrigin, policy } = await declared(target);
    const replace = !!(await saved(target, policy));
    form = entry({
      plugin: name,
      label: slot.label,
      origins: slotOrigins(slot, userOrigin),
      replace,
      async submit(bytes) {
        if (
          bytes.length < 16 ||
          bytes.length > 512 ||
          bytes.some((byte) => byte < 0x21 || byte > 0x7e)
        )
          throw new Error(VALUE);
        const current = await declared(target);
        if (current.policy !== policy)
          throw new Error("Plugin was updated; open the form again");
        await records.put({
          plugin: target.id,
          slot: target.slot,
          policy,
          value: new TextDecoder().decode(bytes),
        });
        changed(target);
      },
    });
    try {
      return await form;
    } finally {
      form = undefined;
    }
  }

  return {
    status: ({ viewer, ...target }: Target & { viewer?: string }) =>
      answer(async (): Promise<SecretStatus> => {
        if (viewer) viewers.add(viewer);
        const { policy } = await declared(target);
        return (await saved(target, policy)) ? "saved" : "missing";
      }),
    /** Opens the form, or answers null while one is already open. */
    open: (target: Target) =>
      answer(async (): Promise<EntryOutcome> => (form ? null : show(target))),
    requestEntry: (target: Target) =>
      answer(async () => {
        if (form) throw new Error("A credential form is already open");
        return show(target);
      }),
    clear: (target: Target) =>
      answer(async () => {
        await declared(target);
        await records.delete(target.id, target.slot);
        changed(target);
      }),
    reset: (_viewer: string) =>
      answer(async () => {
        await records.clear();
        for (const viewer of viewers)
          for (const on of listeners) on({ scope: "viewer", viewer });
      }),
    observeStatus: async (on: (notice: StatusInvalidated) => void) => {
      listeners.add(on);
      return () => {
        listeners.delete(on);
      };
    },
    /** The value for a request from the running plugin; never a stale one. */
    async value(target: Target) {
      const { slot, userOrigin, policy } = await declared(target, true);
      const row = await saved(target, policy);
      if (!row) throw new Error(MISSING);
      return { slot, origins: slotOrigins(slot, userOrigin), value: row.value };
    },
    /** Removes every value of plugin `id`, as removing it does. */
    clearPlugin: (id: string) => records.delete(id),
  };
}
export type BrowserSecrets = ReturnType<typeof createBrowserSecrets>;

/** Native answers with a message; so does this. */
function answer<T>(work: () => Promise<T>): Promise<T> {
  return work().catch((reason: unknown) =>
    Promise.reject(reason instanceof Error ? reason.message : reason),
  );
}

let shared: BrowserSecrets | undefined;
/** The one set this browser uses, over the plugins it installed. */
export function browserSecrets() {
  shared ??= createBrowserSecrets({
    records: indexedDbSecretRecords(),
    plugins: indexedDbPluginRecords(),
  });
  return shared;
}
