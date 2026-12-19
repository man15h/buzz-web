import { expect, it } from "vitest";
import { parseWebPolicy } from "./web-policy";

const commit = "0123456789abcdef0123456789abcdef01234567";
const repository = "example-org/plugins";
const parse = (value: unknown) =>
  parseWebPolicy(JSON.stringify(value), (id) => id === "buzz.channels");

it("reads the desktop schema with a server address and skips broken entries", () => {
  const policy = parse({
    version: 2,
    source: "Example Org",
    plugins: [
      {
        id: "example.agents",
        repository,
        reference: "v1.0.0",
        commit: commit.toUpperCase(),
        path: "plugins/agents",
        install: "automatic",
        userOrigin: "https://agents.example.org",
      },
      { id: "buzz.channels", repository, reference: "main", commit },
      {
        id: "example.ssh",
        repository: "git@example.org:a/b.git",
        reference: "main",
        commit,
      },
      {
        id: "example.url",
        url: "https://example.org/a.json",
        sha256: "a".repeat(64),
      },
      {
        id: "example.http",
        repository,
        reference: "main",
        commit,
        userOrigin: "http://agents.example.org",
      },
    ],
  });
  expect(policy.entries).toEqual([
    {
      id: "example.agents",
      repository: "https://github.com/example-org/plugins",
      reference: "v1.0.0",
      commit,
      path: "plugins/agents",
      install: "automatic",
      userOrigin: "https://agents.example.org",
    },
  ]);
  expect(policy.problems).toHaveLength(4);
  // Version 1 only recommends.
  const [recommended] = parse({
    version: 1,
    source: "Example Org",
    plugins: [
      {
        id: "example.agents",
        repository,
        reference: "main",
        commit,
        install: "automatic",
      },
    ],
  }).entries;
  expect(recommended).not.toHaveProperty("install");
  for (const broken of [
    { version: 3, source: "Example Org", plugins: [] },
    { version: 1, plugins: [] },
    [],
  ])
    expect(() => parse(broken)).toThrow();
});
