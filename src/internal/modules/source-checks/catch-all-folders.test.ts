import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { findCatchAllFolders, refuseCatchAllFolders } from "./catch-all-folders";

test.each([
  { name: "utils", trackedFiles: ["src/utils/format.ts"], refused: ["src/utils"] },
  { name: "common", trackedFiles: ["src/internal/common/json.ts", "src/internal/common/layer.ts"], refused: ["src/internal/common"] },
  { name: "shared", trackedFiles: ["packages/shared/index.ts"], refused: ["packages/shared"] },
  { name: "helpers", trackedFiles: ["lib/helpers/dates.js"], refused: ["lib/helpers"] },
  { name: "a name in another case", trackedFiles: ["src/Utils/format.ts"], refused: ["src/Utils"] },
  { name: "one inside another", trackedFiles: ["src/common/helpers/a.ts", "src/common/b.ts"], refused: ["src/common", "src/common/helpers"] },
  { name: "a folder that holds no code", trackedFiles: ["docs/shared/diagram.png"], refused: ["docs/shared"] },
])("refuses a folder named $name, once", ({ trackedFiles, refused }) => {
  expect(findCatchAllFolders(trackedFiles)).toEqual(refused);
});

test.each([
  { name: "names that only start like one", trackedFiles: ["src/utilities/a.ts", "src/commonality/b.ts", "src/shared-state/c.ts"] },
  { name: "a file named like one", trackedFiles: ["src/common.ts", "src/utils.test.ts", "helpers"] },
  { name: "a folder inside a test fixture", trackedFiles: ["test/fixtures/common/a.ts", "test/fixture/app/src/utils/b.ts"] },
  { name: "a package with none", trackedFiles: ["src/messaging/kafka.ts", "README.md"] },
])("leaves $name alone", ({ trackedFiles }) => {
  expect(findCatchAllFolders(trackedFiles)).toEqual([]);
});

test("says, for each folder, to move each file to the module that owns it", () => {
  const refused = Effect.runSync(Effect.result(refuseCatchAllFolders(["src/utils", "src/internal/common"])));
  expect(Result.isFailure(refused) ? refused.failure : "").toBe(
    "A folder is named for what its files do, never utils, common, shared or helpers, so the audit refuses:" +
      "\n  src/utils/: move each file to the module that owns its concept" +
      "\n  src/internal/common/: move each file to the module that owns its concept",
  );
  expect(Result.isSuccess(Effect.runSync(Effect.result(refuseCatchAllFolders([]))))).toBe(true);
});
