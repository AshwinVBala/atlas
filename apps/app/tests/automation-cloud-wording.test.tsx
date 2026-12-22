/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

let cloudAutomationsEnabled: boolean | undefined = false;
const desktopConfig = await import("../src/react-app/domains/cloud/desktop-config-provider");
mock.module("../src/react-app/domains/cloud/desktop-config-provider", () => ({
  ...desktopConfig,
  useDesktopConfig: () => ({ loading: false, config: { automationsEnabled: true, cloudAutomationsEnabled } }),
}));

const { automationCreationPlacement, useCloudAutomationsOff } = await import("../src/react-app/domains/automations/automation-availability");
const { automationCanUseNote } = await import("../src/react-app/domains/automations/automation-editor");

function CreationNote() {
  const placement = automationCreationPlacement(useCloudAutomationsOff());
  return <p>{automationCanUseNote(placement === "desktop" ? "computer" : "cloud-computer")}</p>;
}

test("new Automations describe cloud runs only when the organization offers them", () => {
  cloudAutomationsEnabled = false;
  const off = renderToStaticMarkup(<CreationNote />);
  expect(off).not.toContain("cloud");
  expect(off).toContain("Needs");
  cloudAutomationsEnabled = undefined;
  expect(renderToStaticMarkup(<CreationNote />)).toContain("Runs on your cloud computer, even when your desktop is offline.");
  cloudAutomationsEnabled = true;
  expect(automationCreationPlacement(false)).toBe("cloud");
});
