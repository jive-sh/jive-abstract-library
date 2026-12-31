import { expect, test } from "bun:test";
import { PREVIEW_BRANCH_TAG_PREFIX, branchPreviewIdentifier, previewBranchTag } from "./preview-branch";
import { releaseDistTag } from "./release";

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const branches = [
  { branch: "new-login", readable: "new-login-" },
  { branch: "feature/New Login", readable: "feature-new-login-" },
  { branch: "main", readable: "main-" },
  { branch: "latest", readable: "latest-" },
  { branch: "1.2.3", readable: "1-2-3-" },
  { branch: "v2", readable: "v2-" },
  { branch: "x", readable: "x-" },
  { branch: "日本語", readable: "" },
  { branch: "--", readable: "" },
  { branch: `${"long-".repeat(60)}end`, readable: `${"long-".repeat(12)}-` },
];

test.each(branches)("the tag of $branch is lowercase letters, digits and hyphens after a word no version starts with", ({ branch, readable }) => {
  const tag = previewBranchTag(branch);
  expect(tag).toMatch(/^preview-branch-[a-z0-9-]*[0-9a-f]{8}$/);
  expect(tag.slice(0, -8)).toBe(`${PREVIEW_BRANCH_TAG_PREFIX}${readable}`);
});

test("a branch's names never change, since existing deployments and tags are found by them", () => {
  expect(branchPreviewIdentifier("main")).toBe("branch-main-0d6e4079");
  expect(branchPreviewIdentifier("feature/Fix_A")).toBe("branch-feature-fix-a-991825ac");
  expect(branchPreviewIdentifier("日本語")).toBe("branch-77710aed");
  expect(previewBranchTag("feature/Fix_A")).toBe("preview-branch-feature-fix-a-991825ac");
});

test("branches that read alike get tags of their own, and none is the tag of a commit or of latest", () => {
  const alike = ["Fix_A", "fix-a", "fix/a", "fix a"].map(previewBranchTag);
  expect(new Set(alike).size).toBe(alike.length);
  expect(alike).not.toContain(releaseDistTag("Preview", SHA));
  expect(previewBranchTag("latest")).not.toBe(releaseDistTag("latest", SHA));
});
