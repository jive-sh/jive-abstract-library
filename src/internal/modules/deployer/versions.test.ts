import { expect, test } from "bun:test";
import { Option } from "effect";
import { baseDistTag, baseVersion, baseVersionOf, platformDistTag, platformVersion, prereleaseOf } from "./versions";

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

test("the base version is recovered from what the build stamped", () => {
  expect(baseVersionOf("0.1.0-local")).toEqual(Option.some("0.1.0"));
  expect(baseVersionOf("0.1.0")).toEqual(Option.none());
});

test("latest drops the prerelease on the base package only", () => {
  const maybeLatest = prereleaseOf("latest", SHA);
  expect(maybeLatest).toEqual(Option.none());
  expect(baseVersion("0.1.0", maybeLatest)).toBe("0.1.0");
  expect(platformVersion("0.1.0", maybeLatest, "darwin-x64")).toBe("0.1.0-latest-darwin-x64");
  expect(baseDistTag(maybeLatest)).toBe("latest");
  expect(platformDistTag(maybeLatest, "darwin-x64")).toBe("latest-darwin-x64");
});

test("preview pins the version to the first 8 characters of the commit", () => {
  const maybePreview = prereleaseOf("Preview", SHA);
  expect(baseVersion("0.1.0", maybePreview)).toBe("0.1.0-preview-a1b2c3d4");
  expect(platformVersion("0.1.0", maybePreview, "linux-x64")).toBe("0.1.0-preview-a1b2c3d4-linux-x64");
  expect(baseDistTag(maybePreview)).toBe("preview-a1b2c3d4");
});

test("local and any other environment use the environment name verbatim", () => {
  const maybeLocal = prereleaseOf("local", SHA);
  expect(maybeLocal).toEqual(Option.some("local"));
  expect(baseVersion("0.1.0", maybeLocal)).toBe("0.1.0-local");
  expect(platformVersion("0.1.0", maybeLocal, "darwin-arm64")).toBe("0.1.0-local-darwin-arm64");
  const maybeBeta = prereleaseOf("beta", SHA);
  expect(baseVersion("0.1.0", maybeBeta)).toBe("0.1.0-beta");
  expect(platformDistTag(maybeBeta, "windows-x64")).toBe("beta-windows-x64");
});
