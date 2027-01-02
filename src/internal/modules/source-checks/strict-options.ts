import { Effect, Option, Record } from "effect";
import type { EffectGen } from "effective-modules";
import { relative, resolve, sep } from "node:path";
import type { CompilerOptions } from "typescript";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { shippedPackageDir } from "../installed-package/shipped-package";
import { type BuiltOwnPackage, TSCONFIG_FILE, readTsconfigChain } from "../typescript/tsconfig";
import type { LibraryModules } from "../index";

/** The options `strict` turns on, each unless a config sets it itself: those TypeScript 5.9 marks as strict flags. */
const UNDER_STRICT = [
  "noImplicitAny",
  "strictNullChecks",
  "strictFunctionTypes",
  "strictBindCallApply",
  "strictPropertyInitialization",
  "strictBuiltinIteratorReturn",
  "noImplicitThis",
  "useUnknownInCatchVariables",
  "alwaysStrict",
] as const;

/**
 * The options that decide how much the type check finds: TypeScript's "Type Checking" options, and the one about imports that
 * the shared tsconfig turns on beside them. Those about what TypeScript reads and emits, such as `lib`, `types` or `jsx`, are
 * a package's own.
 *
 * `noUnusedLocals` and `noUnusedParameters` are left out, though the shared tsconfig turns them on: the shared lint finds the
 * same unused names in every file but those Convex generates (bunfig.toml), and no package can switch it off. A package that
 * imports generated files with unused names, as a Convex backend does, can turn them off. The one name it then leaves unrefused
 * is an unused `private` member: the lint finds an unused `#private` one only (bunfig.toml says why).
 */
const CHECKING = [
  "strict",
  ...UNDER_STRICT,
  "allowUnreachableCode",
  "allowUnusedLabels",
  "exactOptionalPropertyTypes",
  "noFallthroughCasesInSwitch",
  "noImplicitOverride",
  "noImplicitReturns",
  "noPropertyAccessFromIndexSignature",
  "noUncheckedIndexedAccess",
  "noUncheckedSideEffectImports",
] as const;

type CheckingOption = (typeof CHECKING)[number];

const isUnderStrict = (name: CheckingOption): boolean => UNDER_STRICT.some((each) => each === name);

/** An option's value after every extends: what the config says, or for one that `strict` turns on, what `strict` says. */
function valueOf(input: { readonly options: CompilerOptions; readonly name: CheckingOption }): Option.Option<boolean> {
  const { options, name } = input;
  const maybeSet = Option.fromUndefinedOr(options[name]);
  return isUnderStrict(name) ? Option.orElse(maybeSet, () => Option.fromUndefinedOr(options.strict)) : maybeSet;
}

/** An option that makes a config check less than the shared one. None is a value no config in its chain sets. */
export interface RelaxedOption {
  readonly name: CheckingOption;
  readonly maybeValue: Option.Option<boolean>;
  readonly shared: boolean;
}

/**
 * The options that make `options` check less than `shared`, the shared tsconfig's. One that `strict` turns on counts only where
 * the config sets it itself: otherwise it has the value of `strict`, which counts on its own.
 */
export function findRelaxedOptions(input: { readonly options: CompilerOptions; readonly shared: CompilerOptions }): ReadonlyArray<RelaxedOption> {
  return CHECKING.flatMap((name) => {
    const maybeShared = valueOf({ options: input.shared, name });
    if (Option.isNone(maybeShared)) return [];
    const maybeValue = valueOf({ options: input.options, name });
    const isSetHere = !isUnderStrict(name) || Option.isSome(Option.fromUndefinedOr(input.options[name]));
    return isSetHere && !Option.contains(maybeValue, maybeShared.value) ? [{ name, maybeValue, shared: maybeShared.value }] : [];
  });
}

const SHARED = `${PACKAGE_NAME}/${TSCONFIG_FILE}`;

/**
 * Fails when the tsconfig.json at `tsconfig` checks less than this library's, after every extends, naming each option, its
 * value and the config of its chain that sets it. So a package can't type-check with less than the shared options, whether
 * it overrides one or extends nothing.
 */
export function* refuseRelaxedOptions(input: {
  readonly rootDir: string;
  readonly tsconfig: string;
  readonly maybeBuiltOwn: Option.Option<BuiltOwnPackage>;
}): EffectGen<void, string, LibraryModules.OSPlatform> {
  const { rootDir, tsconfig, maybeBuiltOwn } = input;
  const shared = yield* readTsconfigChain(resolve(yield* shippedPackageDir(), TSCONFIG_FILE));
  const { options, configs } = yield* readTsconfigChain(tsconfig, maybeBuiltOwn);
  const relaxed = findRelaxedOptions({ options, shared: shared.options });
  if (relaxed.length === 0) return;
  const shown = (path: string) => relative(rootDir, path).split(sep).join("/");
  const lines = relaxed.map(({ name, maybeValue, shared: value }) => {
    const setIn = configs
      .filter(({ writtenOptions }) => Option.exists(Record.get(writtenOptions, name), (written) => Option.exists(maybeValue, (own) => own === written)))
      .map(({ path }) => shown(path));
    const where = setIn.length === 0 ? "" : ` in ${setIn.join(", ")}`;
    return `${name} is ${Option.match(maybeValue, { onNone: () => "unset", onSome: String })}${where}, where ${SHARED} has ${value}`;
  });
  const advice = `Extend ${SHARED}, or the ${TSCONFIG_FILE} of the abstract the package is built with, and take out what turns these off`;
  return yield* Effect.fail([`${shown(tsconfig)} type-checks less than ${SHARED}, with what it extends:`, ...lines, advice].join("\n    "));
}
