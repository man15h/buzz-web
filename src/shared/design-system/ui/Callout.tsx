import type { ReactNode } from "react";
import { InfoIcon } from "../icons/index";

export const CALLOUT_TONES = ["warning"] as const;
export type CalloutTone = (typeof CALLOUT_TONES)[number];

/** A short, non-interactive notice inside a flow: a title and a sentence or two. */
export function Callout({
  title,
  children,
  tone = "warning",
}: {
  title: ReactNode;
  children: ReactNode;
  tone?: CalloutTone;
}) {
  return (
    <div data-buzz-ui="" className="buzz-callout" data-tone={tone} role="note">
      <InfoIcon size={16} className="buzz-callout-icon" />
      <div className="buzz-callout-text">
        <p className="buzz-callout-title">{title}</p>
        <div className="buzz-callout-body">{children}</div>
      </div>
    </div>
  );
}
