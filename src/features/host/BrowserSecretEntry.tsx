import { type FormEvent, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import type { BrowserEntryForm } from "./browser-secrets";
import { clearField, SecretField } from "./SecretEntryForm";

/** The browser's credential form, in a dialog over this page. It settles
 * once a value is saved or the form is cancelled. */
export function showSecretEntry(
  form: BrowserEntryForm,
): Promise<"saved" | "cancelled"> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  return new Promise((resolve) => {
    root.render(
      <BrowserSecretEntry
        form={form}
        onEnd={(outcome) => {
          queueMicrotask(() => {
            root.unmount();
            container.remove();
          });
          resolve(outcome);
        }}
      />,
    );
  });
}

function BrowserSecretEntry({
  form,
  onEnd,
}: {
  form: BrowserEntryForm;
  onEnd(outcome: "saved" | "cancelled"): void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const end = (outcome: "saved" | "cancelled") => {
    clearField(input);
    onEnd(outcome);
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const value = new TextEncoder().encode(input.current?.value ?? "");
    // The page keeps no copy in the field while it is saved.
    clearField(input);
    setBusy(true);
    setError(undefined);
    try {
      await form.submit(value);
      end("saved");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setBusy(false);
      input.current?.focus();
    } finally {
      value.fill(0);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) end("cancelled");
      }}
      title={form.plugin}
      description={`Sent only to ${form.origins.join(", ")}`}
      size="compact"
      preventClose={busy}
      actions={
        <>
          <Button disabled={busy} onClick={() => end("cancelled")}>
            Cancel
          </Button>
          <Button type="submit" form={id} variant="prominent" loading={busy}>
            {form.replace ? "Replace" : "Save"}
          </Button>
        </>
      }
    >
      <form id={id} onSubmit={save}>
        <SecretField input={input} label={form.label} error={error} />
      </form>
    </Dialog>
  );
}
