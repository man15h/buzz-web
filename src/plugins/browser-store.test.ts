import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserPluginRecord } from "./browser-store";
import { createPluginStorage } from "./storage";
import type { PluginInfo } from "./types";

const commit = "0123456789abcdef0123456789abcdef01234567";
const repository = "https://github.com/example-org/plugins";
const raw = `https://raw.githubusercontent.com/example-org/plugins/${commit}/counter`;
const forked = "f".repeat(40);
const code = "export function apply() {}";
const entry = { repository, reference: "main", commit, path: "counter" };
const policy = (plugins: object[]) =>
  JSON.stringify({ version: 2, source: "Example Org", plugins });
const files: Record<string, string> = {
  // The site's plugin list, the browser's only source.
  "/managed-plugins.json": policy([
    { id: "example.counter", ...entry },
    { id: "example.forked", ...entry, commit: forked },
  ]),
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
  expect(
    fetch.mock.calls.filter(([url]) => String(url).startsWith("https:")),
  ).toHaveLength(0);
  expect(records.rows.size).toBe(0);
});

it("installs only what the site's list names, and its automatic entries as it loads", async () => {
  const records = memoryRecords();
  const other = "1".repeat(40);
  await expect(
    open(records).gitImports?.git(repository, "main", undefined, {
      commit: other,
      path: "counter",
    }),
  ).rejects.toThrow("plugin list doesn't name");
  expect(
    fetch.mock.calls.filter(([url]) => String(url).startsWith("https:")),
  ).toHaveLength(0);

  files["/managed-plugins.json"] = policy([
    { id: "example.counter", ...entry, install: "automatic" },
  ]);
  try {
    const storage = open(records);
    const result = await storage.getCatalog();
    expect(result).toMatchObject({
      managed: {
        status: "ready",
        source: "Example Org",
        plugins: [{ id: "example.counter", state: "current" }],
        automatic: [{ id: "example.counter", action: "installed" }],
      },
    });
    expect(await plugin(storage)).toMatchObject({ enabled: true });
    // Removed by the person, it is not installed again.
    await storage.changePlugin("remove", "example.counter");
    expect(await plugin(open(records))).toBeUndefined();
  } finally {
    files["/managed-plugins.json"] = policy([
      { id: "example.counter", ...entry },
      { id: "example.forked", ...entry, commit: forked },
    ]);
  }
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

it("checks the commit the list pins, not the branch head, then updates in place and keeps the switch", async () => {
  const next = "9".repeat(40);
  const nextRaw = raw.replace(commit, next);
  const records = memoryRecords();
  const storage = open(records);
  const pinned = await storage.gitImports?.git(repository, "main", undefined, {
    commit,
    path: "counter",
  });
  await storage.gitImports?.install(pinned?.token ?? "", "counter");
  await storage.changePlugin("enable", "example.counter");
  const installed = await plugin(storage);

  // The host moves the list to a newer commit; the branch has moved further.
  const moved: Record<string, string> = {
    ...files,
    "/managed-plugins.json": policy([
      { id: "example.counter", ...entry, commit: next },
    ]),
    "https://api.github.com/repos/example-org/plugins/commits/refs/heads/main":
      "8".repeat(40),
    [`https://api.github.com/repos/example-org/plugins/compare/${next}...refs/heads/main?per_page=1`]:
      JSON.stringify({ status: "behind", behind_by: 0 }),
    [`${nextRaw}/manifest.json`]: files[`${raw}/manifest.json`] ?? "",
    [`${nextRaw}/plugin.js`]: "export function apply() { return 2; }",
  };
  const movedFetch = async (url: string | URL | Request) =>
    String(url) in moved
      ? new Response(moved[String(url)])
      : new Response("", { status: 404 });
  const reopened = createPluginStorage(bundled, {
    records,
    fetch: movedFetch as never,
  });
  const check = await reopened.gitImports?.checkGit(
    repository,
    "main",
    undefined,
    { path: "counter" },
  );
  expect(check?.commit).toBe(next);
  expect(check?.candidates[0]?.revision).not.toBe(installed?.revision);
  await expect(
    reopened.gitImports?.install(check?.token ?? "", "counter"),
  ).rejects.toThrow("expired");

  const update = await reopened.gitImports?.git(
    repository,
    "main",
    undefined,
    { path: "counter" },
  );
  await reopened.gitImports?.install(update?.token ?? "", "counter");
  expect(await plugin(reopened)).toMatchObject({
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

it("refuses to check a source the list does not name", async () => {
  await expect(
    open(memoryRecords()).gitImports?.checkGit(repository, "main", undefined, {
      path: "elsewhere",
    }),
  ).rejects.toThrow("plugin list doesn't name");
});
