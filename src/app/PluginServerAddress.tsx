import { useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import type { PluginManifest } from "../plugins/api";
import type { InstallOptions } from "../plugins/types";
import { httpsOrigin } from "../plugins/browser-store";
import { Callout } from "../shared/design-system/ui/Callout";
import { Field } from "../shared/design-system/ui/Field";
import { Input } from "../shared/design-system/ui/Input";

/** Install requests from this plugin's listings are Community Marketplace ones. */
export const COMMUNITY_MARKETPLACE_ID = "buzz.community-marketplace";
export const FOLDER_SOURCE = "a folder on this computer";

/** A Git source as `host/owner/repository`, for the outside-source warning. */
export function gitSourceLabel(repository: string) {
  const text = repository
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(text);
  if (scp) return `${scp[1]}/${scp[2]}`;
  if (/^[\w.-]+\/[\w.-]+$/.test(text)) return `github.com/${text}`;
  try {
    const url = new URL(text);
    if (url.host) return `${url.host}${url.pathname}`.replace(/\/+$/, "");
  } catch {}
  return text;
}

/** Whether a source needs the outside-source warning: anything but a Community
 * Marketplace listing or a repository Block publishes on GitHub. */
export function outsideSource(label: string, marketplace: boolean) {
  return (
    !marketplace && !label.toLowerCase().startsWith("github.com/block/")
  );
}

/** The server address a `host.userOrigin` plugin is installed with. */
export function useServerAddress(saved: string | null | undefined) {
  const [value, setValue] = useState(saved ?? "");
  const [touched, setTouched] = useState(false);
  const typed = value.trim().replace(/\/+$/, "");
  const origin = httpsOrigin(typed) ? typed : undefined;
  return {
    value,
    origin,
    showError: touched && !!value.trim() && !origin,
    set: setValue,
    touch: () => setTouched(true),
  };
}
export type ServerAddress = ReturnType<typeof useServerAddress>;

/** The install review's warning and server address, above its access list. */
export function PluginInstallTrust({
  manifest,
  source,
  warn,
  address,
  disabled = false,
}: {
  manifest: PluginManifest;
  /** Where the plugin comes from, as `gitSourceLabel` or `FOLDER_SOURCE`. */
  source: string;
  warn: boolean;
  address: ServerAddress;
  disabled?: boolean;
}) {
  const asks = manifest.host?.userOrigin === true;
  if (!warn && !asks) return null;
  return (
    <>
      {warn && (
        <Callout title="Not from the Community Marketplace">
          <p>
            {isTauri()
              ? `This plugin comes from ${source}. It runs inside Buzz, so it can read everything you see and act as you. Install it only if you trust whoever wrote it.`
              : `This plugin comes from ${source}. On the web it runs inside this page, so it can read everything you see in Buzz and ask your Nostr extension to sign as you. Install it only if you trust whoever wrote it.`}
          </p>
        </Callout>
      )}
      {asks && (
        <Field
          label="Server address"
          description="Your own server, as an https address. The plugin can connect only to this address."
          error={
            address.showError
              ? "Use an https address, such as https://agents.example.org."
              : undefined
          }
        >
          <Input
            type="url"
            value={address.value}
            disabled={disabled}
            placeholder="https://agents.example.org"
            autoComplete="url"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) => address.set(event.target.value)}
            onBlur={address.touch}
          />
        </Field>
      )}
    </>
  );
}

/** Install options for `manifest`; undefined while a required address is invalid. */
export function installOptions(
  manifest: PluginManifest,
  address: ServerAddress,
): InstallOptions | undefined {
  if (manifest.host?.userOrigin !== true) return {};
  return address.origin ? { userOrigin: address.origin } : undefined;
}
