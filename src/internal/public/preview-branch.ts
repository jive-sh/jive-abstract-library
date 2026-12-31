import { createHash } from "node:crypto";
import { PREVIEW_ENVIRONMENT } from "./manifest";

const READABLE_LENGTH = 60;
const HASH_LENGTH = 8;

/**
 * A git branch's name as lowercase letters, digits and hyphens: readable text plus a hash of the exact name, since
 * lowercasing and replacing the other characters would otherwise let two branches (`Fix_A`, `fix-a`) share one preview.
 * Deployments and npm tags are found by it, so what it answers for a branch must never change.
 */
export function branchPreviewIdentifier(branch: string): string {
  const readable = branch
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, READABLE_LENGTH);
  const hash = createHash("sha256").update(branch).digest("hex").slice(0, HASH_LENGTH);
  return `branch-${readable === "" ? "" : `${readable}-`}${hash}`;
}

/** What every branch's tag starts with. An abstract that sets the tag refuses an environment named so, since its name is its tag. */
export const PREVIEW_BRANCH_TAG_PREFIX = `${PREVIEW_ENVIRONMENT}-branch-`;

/**
 * The npm dist-tag that names the newest preview of a package on a git branch, such as
 * `preview-branch-new-login-1a2b3c4d`. One abstract sets it when it publishes a branch's preview, and another finds the
 * preview of the branch it is on by it. It is never a version or version range, which npm refuses as a tag, nor `latest`
 * or a commit's `preview-<sha>`.
 */
export const previewBranchTag = (branch: string): string => `${PREVIEW_ENVIRONMENT}-${branchPreviewIdentifier(branch)}`;
