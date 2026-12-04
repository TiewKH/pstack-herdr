// The fork's release is a merge of upstream pstack-claude. tools/release.mjs
// check accepts that merge beside upstream's fragment fold, and nothing else.
import { expect, test } from "bun:test";

import { checkPullRequest } from "../tools/release.mjs";

const BASE = { version: "0.9.144", changelog: "# CHANGES\n\n## 0.9.144 - pstack-herdr: merge pstack-claude 0.9.143\n\nText.\n", fragments: [] };
const merged = (heading, rest = "") =>
  BASE.changelog.replace("## 0.9.144", `${heading}\n\nText.\n\n### pstack-claude 0.9.175 - Changelog fragments\n\nText.\n\n${rest}## 0.9.144`);
const MERGE = "## 0.9.176 - pstack-herdr: merge pstack-claude 0.9.175";

test("a merge of upstream is a release, with upstream's unreleased fragments left in changes/", () => {
  const head = { version: "0.9.176", changelog: merged(MERGE), fragments: ["vibe-powershell-hook.md"] };
  expect(checkPullRequest(BASE, head)).toEqual([]);
});

test("an author who cannot push cannot ship the merge", () => {
  const head = { version: "0.9.176", changelog: merged(MERGE), fragments: [] };
  expect(checkPullRequest(BASE, head, { releaseAllowed: false })).toEqual([expect.stringContaining("only a maintainer's release fold does that")]);
});

test.each([
  ["another title", merged("## 0.9.176 - Herdr fixes"), "0.9.176"],
  ["a version other than the heading's", merged(MERGE), "0.9.177"],
  ["an upstream entry left as a release heading", merged(MERGE, "## 0.9.175 - Changelog fragments\n\nText.\n\n"), "0.9.176"],
])("a bump with %s is still refused", (_, changelog, version) => {
  expect(checkPullRequest(BASE, { version, changelog, fragments: [] })).toEqual([expect.stringContaining("but this is not a release fold")]);
});
