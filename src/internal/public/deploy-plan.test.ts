import { expect, test } from "bun:test";
import { Schema } from "effect";
import { DeployPlan, UnifiedDeployPlan, UnifiedDeployPlanTask } from "./deploy-plan";

const decodeLegacy = Schema.decodeUnknownOption(DeployPlan, { onExcessProperty: "error" });
const decodeUnified = Schema.decodeUnknownOption(UnifiedDeployPlan, { onExcessProperty: "error" });
const decodeUnifiedTask = Schema.decodeUnknownOption(UnifiedDeployPlanTask, { onExcessProperty: "error" });

test("accepts nothing to deploy, or a deploy with an absolute HTTP(S) URL", () => {
  expect(decodeLegacy({ deploy: false })._tag).toBe("Some");
  expect(decodeLegacy({ deploy: true, url: "https://www.npmjs.com/package/x/v/1.0.0" })._tag).toBe("Some");
  expect(decodeLegacy({ deploy: true, url: "http://localhost:8080/" })._tag).toBe("Some");
});

test("rejects a deploy without a usable URL", () => {
  for (const plan of [
    { deploy: true },
    { deploy: true, url: "" },
    { deploy: true, url: "/relative" },
    { deploy: true, url: "ftp://example.com" },
    { deploy: true, url: "https://example.com/a b" },
    { deploy: "true", url: "https://example.com" },
    "https://example.com",
  ]) {
    expect(decodeLegacy(plan)._tag).toBe("None");
  }
});

test("UnifiedDeployPlan accepts valid plans and rejects excess properties, null requiredSecrets, and bad URLs", () => {
  expect(decodeUnified({ tasks: [], ordering: "sequential" })._tag).toBe("Some");
  expect(
    decodeUnified({
      tasks: [
        {
          name: "Publish Tag latest",
          environment: "latest",
          url: "https://www.npmjs.com/package/jive-abstract-library/v/0.32.0",
          runsOn: "ubuntu-latest",
          requiredSecrets: ["NPM_TOKEN"],
        },
      ],
      ordering: "sequential",
    })._tag,
  ).toBe("Some");
  expect(
    decodeUnifiedTask({
      name: "Deploy Preview",
      environment: "Preview",
      url: "https://preview.example.com",
      runsOn: ["ubuntu-latest", "arm64"],
    })._tag,
  ).toBe("Some");

  expect(decodeUnified({ tasks: [], ordering: "parallel", extra: true })._tag).toBe("None");
  expect(
    decodeUnifiedTask({
      name: "Publish Tag latest",
      environment: "latest",
      url: "https://www.npmjs.com/package/x/v/1.0.0",
      runsOn: "ubuntu-latest",
      extra: 1,
    })._tag,
  ).toBe("None");
  expect(
    decodeUnifiedTask(
      JSON.parse(
        '{"name":"Publish Tag latest","environment":"latest","url":"https://www.npmjs.com/package/x/v/1.0.0","runsOn":"ubuntu-latest","requiredSecrets":null}',
      ),
    )._tag,
  ).toBe("None");
  expect(
    decodeUnifiedTask({
      name: "Publish Tag latest",
      environment: "latest",
      url: "not-a-url",
      runsOn: "ubuntu-latest",
      requiredSecrets: ["NPM_TOKEN"],
    })._tag,
  ).toBe("None");
  expect(
    decodeUnifiedTask({
      name: "Publish Tag latest",
      environment: "latest",
      url: "https://www.npmjs.com/package/x/v/1.0.0",
      runsOn: "ubuntu-latest",
      requiredSecrets: [""],
    })._tag,
  ).toBe("None");
});
