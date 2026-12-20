import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserPluginRecord } from "./browser-store";
import { createPluginStorage } from "./storage";
import type { PluginInfo } from "./types";

const commit = "0123456789abcdef0123456789abcdef01234567";
const repository = "https://github.com/example-org/plugins";
const raw = `https://raw.githubusercontent.com/example-org/plugins/${commit}/counter`;
const forked = "f".repeat(40);
const code = "export function apply() {}";
const files: Record<string, string> = {
  [`${raw}/manifest.json`]: JSON.stringify({
    id: "example.counter",
    name: "Counter",
    apiVersion: 1,
  }),
  [`${raw}/plugin.js`]: code,
  [`https://api.github.com/repos/example-org/plugins/compare/${commit}...refs/heads/main?per_page=1`]:
    JSON.stringify({ status: "ahead", behind_by: 0 }),
  // A fork's commit, which GitHub serves under the parent's address too.
  [`https://api.github.com/repos/example-org/plugins/compare/${forked}...refs/heads/main?per_page=1`]:
    JSON.stringify({ status: "diverged", behind_by: 1 }),
  // GitHub also resolves a commit id or a pull ref, where a fork's commit
  // compares as identical; neither is a branch that published it.
  ...Object.fromEntries(
    [forked, "refs/pull/1/head"].map((head) => [
      `https://api.github.com/repos/example-org/plugins/compare/${forked}...${head}?per_page=1`,
      JSON.stringify({ status: "identical", behind_by: 0 }),
    ]),
  ),
};
const bundled = (): PluginInfo[] => [
  {
    manifest: { id: "buzz.channels", name: "Channels", apiVersion: 1 },
    source: "bundled",
    enabled: true,
    revision: "bundled",
    previous: null,
    reloadable: false,
    error: null,
  },
];

function memoryRecords() {
  const rows = new Map<string, BrowserPluginRecord>();
  return {
    rows,
    list: async () => [...rows.values()].map((row) => structuredClone(row)),
    put: async (row: BrowserPluginRecord) => {
      rows.set(row.id, structuredClone(row));
    },
    delete: async (id: string) => {
      rows.delete(id);
    },
  };
}
const fetch = vi.fn(async (url: string | URL | Request) =>
  String(url) in files
    ? new Response(files[String(url)])
    : new Response("", { status: 404 }),
);
const open = (records: ReturnType<typeof memoryRecords>) =>
  createPluginStorage(bundled, { records, fetch: fetch as never });
const plugin = async (storage: ReturnType<typeof open>) => {
  const result = await storage.getCatalog();
  return "catalog" in result
    ? result.catalog.plugins.find((p) => p.manifest.id === "example.counter")
    : undefined;
};

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  fetch.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

it("refuses anything but a public GitHub repository at a full commit or a reference before fetching", async () => {
  const records = memoryRecords();
  const storage = open(records);
  expect(storage.imports).toBeUndefined();
  for (const [source, scope] of [
    [repository, { commit: commit.slice(0, 12), path: "counter" }],
    ["https://example.org/example-org/plugins", { commit, path: "counter" }],
    [repository, { commit, path: "../counter" }],
  ] as const)
    await expect(
      storage.gitImports?.git(source, "main", undefined, scope),
    ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  expect(records.rows.size).toBe(0);
});

it("refuses a commit that is not on the reference before reading its files", async () => {
  const records = memoryRecords();
  const storage = open(records);
  await expect(
    storage.gitImports?.git(repository, "main", undefined, {
      commit: forked,
      path: "counter",
    }),
  ).rejects.toThrow(`Commit ${forked} is not on main`);
  // An unanswered check, such as a rate limit, refuses too.
  await expect(
    storage.gitImports?.git(repository, "release", undefined, {
      commit,
      path: "counter",
    }),
  ).rejects.toThrow("GitHub could not confirm");
  for (const reference of [forked, "refs/pull/1/head"])
    await expect(
      storage.gitImports?.git(repository, reference, undefined, {
        commit: forked,
        path: "counter",
      }),
    ).rejects.toThrow();
  expect(
    fetch.mock.calls.filter(([url]) => String(url).includes("raw.github")),
  ).toHaveLength(0);
  expect(records.rows.size).toBe(0);
});

it("installs a pinned plugin disabled, runs it once enabled, keeps it across opens and removes it", async () => {
  const records = memoryRecords();
  const storage = open(records);
  const preview = await storage.gitImports?.git(repository, "main", undefined, {
    commit,
    path: "counter",
  });
  expect(preview).toMatchObject({
    source: repository,
    commit,
    candidates: [{ path: "counter", manifest: { id: "example.counter" } }],
  });
  await storage.gitImports?.install(preview?.token ?? "", "counter");
  const installed = await plugin(storage);
  expect(installed).toMatchObject({
    source: "external",
    enabled: false,
    updateSource: { repository, reference: "main", path: "counter", commit },
  });

  await storage.changePlugin("enable", "example.counter");
  const enabled = await plugin(storage);
  expect(enabled?.enabled).toBe(true);
  await expect(
    storage.readModule("example.counter", enabled?.revision ?? ""),
  ).resolves.toBe(code);

  const reopened = open(records);
  expect(await plugin(reopened)).toMatchObject({ enabled: true });
  await reopened.changePlugin("remove", "example.counter");
  expect(await plugin(reopened)).toBeUndefined();
  expect(records.rows.size).toBe(0);
});

it("checks the branch head without holding a preview, then updates in place and keeps the switch", async () => {
  const next = "9".repeat(40);
  const nextRaw = raw.replace(commit, next);
  const moved: Record<string, string> = {
    ...files,
    "https://api.github.com/repos/example-org/plugins/commits/refs/heads/main":
      next,
    [`${nextRaw}/manifest.json`]: files[`${raw}/manifest.json`] ?? "",
    [`${nextRaw}/plugin.js`]: "export function apply() { return 2; }",
  };
  const records = memoryRecords();
  const movedFetch = async (url: string | URL | Request) =>
    String(url) in moved
      ? new Response(moved[String(url)])
      : new Response("", { status: 404 });
  const storage = createPluginStorage(bundled, {
    records,
    fetch: movedFetch as never,
  });
  const pinned = await storage.gitImports?.git(repository, "main", undefined, {
    commit,
    path: "counter",
  });
  await storage.gitImports?.install(pinned?.token ?? "", "counter");
  await storage.changePlugin("enable", "example.counter");
  const installed = await plugin(storage);

  const check = await storage.gitImports?.checkGit(
    repository,
    "main",
    undefined,
    { path: "counter" },
  );
  expect(check?.commit).toBe(next);
  expect(check?.candidates[0]?.revision).not.toBe(installed?.revision);
  await expect(
    storage.gitImports?.install(check?.token ?? "", "counter"),
  ).rejects.toThrow("expired");

  const update = await storage.gitImports?.git(repository, "main", undefined, {
    path: "counter",
  });
  await storage.gitImports?.install(update?.token ?? "", "counter");
  expect(await plugin(storage)).toMatchObject({
    enabled: true,
    revision: check?.candidates[0]?.revision,
    updateSource: {
      repository,
      reference: "main",
      path: "counter",
      commit: next,
    },
  });
});
