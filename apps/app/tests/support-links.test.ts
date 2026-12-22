import { expect, test } from "bun:test";
import { supportLinkUrl } from "../src/app/lib/feedback";

const unbranded = { branded: false, feedbackUrl: null, docsUrl: null };
const brandedWithoutLinks = { branded: true, feedbackUrl: null, docsUrl: null };
const brandedWithLinks = {
  branded: true,
  feedbackUrl: "https://help.example.org/feedback",
  docsUrl: "https://help.example.org/docs",
};

test("OpenWork keeps its own feedback, docs and issue links", () => {
  const feedback = new URL(supportLinkUrl({ kind: "feedback", entrypoint: "settings", deployment: "desktop", appVersion: "1.2.3" }, unbranded) ?? "");
  expect(feedback.origin + feedback.pathname).toBe("https://openworklabs.com/feedback");
  expect(feedback.searchParams.get("entrypoint")).toBe("settings");
  expect(feedback.searchParams.get("appVersion")).toBe("1.2.3");
  expect(supportLinkUrl({ kind: "docs" }, unbranded)).toBe("https://openworklabs.com/docs");
  expect(supportLinkUrl({ kind: "docs", path: "/start-here/import-claude-history" }, unbranded))
    .toBe("https://openworklabs.com/docs/start-here/import-claude-history");
  expect(supportLinkUrl({ kind: "issue" }, unbranded)).toBe("https://github.com/different-ai/openwork/issues/new?template=bug.yml");
});

test("a branded build without its own links opens nothing", () => {
  expect(supportLinkUrl({ kind: "feedback", entrypoint: "status-bar" }, brandedWithoutLinks)).toBeNull();
  expect(supportLinkUrl({ kind: "docs" }, brandedWithoutLinks)).toBeNull();
  expect(supportLinkUrl({ kind: "issue" }, brandedWithoutLinks)).toBeNull();
});

test("a branded build opens only the organization's links, unchanged", () => {
  expect(supportLinkUrl({ kind: "feedback", entrypoint: "status-bar", appVersion: "1.2.3" }, brandedWithLinks))
    .toBe("https://help.example.org/feedback");
  expect(supportLinkUrl({ kind: "docs" }, brandedWithLinks)).toBe("https://help.example.org/docs");
});

test("a branded build never opens OpenWork's deep docs or issue tracker", () => {
  expect(supportLinkUrl({ kind: "docs", path: "/start-here/import-claude-history" }, brandedWithLinks)).toBeNull();
  expect(supportLinkUrl({ kind: "issue" }, brandedWithLinks)).toBeNull();
});

test("outside the desktop app the links stay OpenWork's", () => {
  expect(supportLinkUrl({ kind: "docs" })).toBe("https://openworklabs.com/docs");
});
