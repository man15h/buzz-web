import type { GitImports, PluginImports } from "./types";

// The browser adds and checks public GitHub repositories only; the form offers nothing else.
const gitOnlyAdapters = new WeakMap<GitImports, PluginImports>();
/** One adapter per browser Git import, so its update checks are shared too. */
export function gitOnlyImports(git: GitImports | undefined) {
  if (!git) return undefined;
  let adapter = gitOnlyAdapters.get(git);
  if (!adapter) {
    const desktopOnly = () =>
      Promise.reject(new Error("Use the Buzz desktop app for this source."));
    adapter = {
      folder: desktopOnly,
      checkPath: desktopOnly,
      checkFolder: desktopOnly,
      previewFolder: desktopOnly,
      files: desktopOnly,
      url: desktopOnly,
      checkGit: git.checkGit,
      git: git.git,
      install: git.install,
      discard: git.discard,
    };
    gitOnlyAdapters.set(git, adapter);
  }
  return adapter;
}
