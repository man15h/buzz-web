// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RegisteredPanel } from "../../features/panels/service";
import { PanelTitleBarStart } from "./PanelLaunchers";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const panel = (
  id: string,
  titleBarStart?: RegisteredPanel["titleBarStart"],
): RegisteredPanel => ({
  id,
  key: `fixture:${id}`,
  pluginId: "fixture",
  revision: "1",
  title: id,
  matches: () => false,
  ...(titleBarStart && { titleBarStart }),
  component: () => null,
});

it("renders title bar start controls, isolating one that fails", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { container } = render(
    <div>
      <PanelTitleBarStart
        panels={[
          panel("plain"),
          panel("recent", () => <nav aria-label="Recent" />),
          panel("broken", () => {
            throw new Error("broken");
          }),
        ]}
      />
    </div>,
  );
  expect(screen.getByRole("navigation", { name: "Recent" })).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent(
    "broken controls unavailable",
  );
  expect(container.firstElementChild?.childElementCount).toBe(2);
});

it("leaves the slot empty while no control renders anything", () => {
  const { container } = render(
    <div>
      <PanelTitleBarStart
        panels={[panel("plain"), panel("idle", () => null)]}
      />
    </div>,
  );
  expect(container.firstElementChild).toBeEmptyDOMElement();
});
