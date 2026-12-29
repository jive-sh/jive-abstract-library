import { expect, test } from "bun:test";
import { Schema } from "effect";
import { AssembleConfig, BuildPlan, BuildPlanTask, PlanOrdering, RunsOn } from "./build-plan";

const decodeBuildPlan = Schema.decodeUnknownOption(BuildPlan, { onExcessProperty: "error" });
const decodeRunsOn = Schema.decodeUnknownOption(RunsOn, { onExcessProperty: "error" });
const decodeTask = Schema.decodeUnknownOption(BuildPlanTask, { onExcessProperty: "error" });
const decodeAssemble = Schema.decodeUnknownOption(AssembleConfig, { onExcessProperty: "error" });
const decodeOrdering = Schema.decodeUnknownOption(PlanOrdering, { onExcessProperty: "error" });

test("RunsOn accepts runner string, non-empty label array, or { group, labels } object", () => {
  expect(decodeRunsOn("ubuntu-latest")._tag).toBe("Some");
  expect(decodeRunsOn(["ubuntu-latest", "arm64"])._tag).toBe("Some");
  expect(decodeRunsOn({ group: "large-runners" })._tag).toBe("Some");
  expect(decodeRunsOn({ labels: "macos-latest" })._tag).toBe("Some");
  expect(decodeRunsOn({ labels: ["macos-latest", "arm64"] })._tag).toBe("Some");
  expect(decodeRunsOn({ group: "large-runners", labels: ["ubuntu-latest"] })._tag).toBe("Some");

  for (const invalid of ["", [], [""], {}, { group: "" }, { labels: [] }, { group: "g", extra: true }]) {
    expect(decodeRunsOn(invalid)._tag).toBe("None");
  }
});

test("PlanOrdering accepts parallel or sequential only", () => {
  expect(decodeOrdering("parallel")._tag).toBe("Some");
  expect(decodeOrdering("sequential")._tag).toBe("Some");
  expect(decodeOrdering("serial")._tag).toBe("None");
});

test("BuildPlanTask and AssembleConfig reject excess keys, null requiredSecrets, and artifact-unsafe task ids", () => {
  expect(decodeTask({ id: "linux-x64", runsOn: "ubuntu-latest" })._tag).toBe("Some");
  expect(decodeTask({ id: "darwin-arm64", runsOn: "ubuntu-latest", requiredSecrets: [] })._tag).toBe("Some");
  expect(decodeTask({ id: "windows-x64", runsOn: "ubuntu-latest", requiredSecrets: ["SIGN_KEY"] })._tag).toBe("Some");

  for (const badId of ["", "linux x64", "linux/x64", "win:64", "a*b", "a?b", "a<b", "a>b", "a|b", 'a"b', "a\\b"]) {
    expect(decodeTask({ id: badId, runsOn: "ubuntu-latest" })._tag).toBe("None");
  }
  expect(decodeTask({ id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [""] })._tag).toBe("None");
  expect(decodeTask({ id: "linux-x64", runsOn: "ubuntu-latest", extra: true })._tag).toBe("None");
  expect(decodeTask(JSON.parse('{"id":"linux-x64","runsOn":"ubuntu-latest","requiredSecrets":null}'))._tag).toBe("None");

  expect(decodeAssemble({ runsOn: "ubuntu-latest" })._tag).toBe("Some");
  expect(decodeAssemble({ runsOn: "ubuntu-latest", requiredSecrets: [] })._tag).toBe("Some");
  expect(decodeAssemble({ runsOn: "ubuntu-latest", extra: true })._tag).toBe("None");
  expect(decodeAssemble(JSON.parse('{"runsOn":"ubuntu-latest","requiredSecrets":null}'))._tag).toBe("None");
});

test("BuildPlan accepts multi-platform parallel plans and empty skip plans, and enforces assemble + unique ids", () => {
  expect(
    decodeBuildPlan({
      tasks: [
        { id: "darwin-arm64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
      ],
      ordering: "parallel",
      assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
    })._tag,
  ).toBe("Some");

  expect(decodeBuildPlan({ tasks: [], ordering: "parallel" })._tag).toBe("Some");

  // Missing assemble when tasks is non-empty.
  expect(decodeBuildPlan({ tasks: [{ id: "base", runsOn: "ubuntu-latest" }], ordering: "parallel" })._tag).toBe("None");
  // Duplicate task ids.
  expect(
    decodeBuildPlan({
      tasks: [
        { id: "linux-x64", runsOn: "ubuntu-latest" },
        { id: "linux-x64", runsOn: "ubuntu-latest" },
      ],
      ordering: "parallel",
      assemble: { runsOn: "ubuntu-latest" },
    })._tag,
  ).toBe("None");
  // Excess top-level property.
  expect(decodeBuildPlan({ tasks: [], ordering: "parallel", unknownField: true })._tag).toBe("None");
});
