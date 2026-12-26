import { Array as Arr, Effect, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import type { ArrowFunction, FunctionExpression, Identifier } from "typescript7/ast";
import { type Checker, SymbolFlags, TypeFlags } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, answerPerType, findingAt, hasPart, isEffects, partsOf } from "./typed-rule";
import { type CallbackUse, type ValueRead, callbackUse, valueReads } from "./value-reads";

/*
 * Finds the values that can be null or undefined with neither word written: `ages.get("ann")`, `names[0]`, what a library
 * returns. `bun lint` can't: Bun 1.5 tells a rule of ours a type's flags but not what a union is made of. Once it gives a
 * rule `type.types` and a type's alias, make this and option-names.ts rules in bunfig.toml and delete both, value-reads.ts,
 * typed-rule.ts, typed-rules.ts, type-checker.ts and the typescript7 dependency. Two open pull requests each add them:
 * https://github.com/oven-sh/bun/pull/51475 and https://github.com/oven-sh/bun/pull/51462.
 */

/** Effect's functions that take a value that can be null or undefined and return one that can't. */
const CONVERTERS: ReadonlyArray<string> = ["fromNullishOr", "fromUndefinedOr", "fromNullOr"];
/** Effect's functions that do that to what the function they are given returns. */
const RESULT_CONVERTERS: ReadonlyArray<string> = ["liftNullishOr", "flatMapNullishOr"];
/** Effect's functions whose result is what the function they are given returns. */
const RUNNERS: ReadonlyArray<string> = ["sync", "try", "promise", "tryPromise"];
interface Absence {
  readonly isNull: boolean;
  readonly isUndefined: boolean;
}

interface AbsentRead extends Absence {
  readonly read: ValueRead;
}

/** The reads whose type has null or undefined in it. */
function* absentReads(input: { readonly checker: Checker; readonly reads: ReadonlyArray<ValueRead> }): EffectGen<ReadonlyArray<AbsentRead>, string> {
  const { checker, reads } = input;
  if (reads.length === 0) return [];
  const types = yield* ask(() => checker.getTypeAtLocation(reads.map(({ typed }) => typed)));
  const absences = yield* answerPerType(types, (type) =>
    Effect.all({ isNull: hasPart(type, TypeFlags.Null), isUndefined: hasPart(type, TypeFlags.Undefined) }),
  );
  return Arr.zipWith(reads, absences, (read, absence) => ({ ...absence, read })).filter(({ isNull, isUndefined }) => isNull || isUndefined);
}

/** The names among `names` that are bound to one of Effect's own functions in `functions`, whatever they were imported as. */
function* effectNames(input: {
  readonly checker: Checker;
  readonly names: ReadonlyArray<Identifier>;
  readonly functions: ReadonlyArray<string>;
}): EffectGen<ReadonlySet<Identifier>, string> {
  const { checker, functions } = input;
  const names = input.names.filter((name) => functions.includes(name.text));
  if (names.length === 0) return new Set();
  const symbols = yield* ask(() => checker.getSymbolAtLocation(names));
  const bound = yield* Effect.filter(
    Arr.zip(names, symbols.map(Option.fromUndefinedOr)),
    ([, maybeLocal]) =>
      Effect.gen(function* () {
        if (Option.isNone(maybeLocal)) return false;
        const local = maybeLocal.value;
        return isEffects((local.flags & SymbolFlags.Alias) === 0 ? local : yield* ask(() => checker.getAliasedSymbol(local)));
      }),
    { concurrency: "unbounded" },
  );
  return new Set(bound.map(([name]) => name));
}

/** Whether what a function returns is dropped, because the place it is given to expects a function that returns nothing. */
function* isResultDropped(input: { readonly checker: Checker; readonly callback: ArrowFunction | FunctionExpression }): EffectGen<boolean, string> {
  const { checker, callback } = input;
  const maybeExpected = Option.fromUndefinedOr(yield* ask(() => checker.getContextualType(callback)));
  if (Option.isNone(maybeExpected)) return false;
  const signatures = yield* pipe(
    partsOf(maybeExpected.value),
    Effect.flatMap(Effect.forEach((part) => ask(() => part.getCallSignatures()), { concurrency: "unbounded" })),
    Effect.map((perPart) => perPart.flat()),
  );
  const returned = yield* Effect.forEach(signatures, (signature) => ask(() => checker.getReturnTypeOfSignature(signature)), { concurrency: "unbounded" });
  return yield* pipe(
    Effect.forEach(returned, (type) => hasPart(type, TypeFlags.Void)),
    Effect.map((voids) => voids.some((isVoid) => isVoid)),
  );
}

const messageFor = ({ isNull, isUndefined }: Absence): string => {
  if (isNull && isUndefined) return "This can be null or undefined: pass it to Option.fromNullishOr right here.";
  return isNull ? "This can be null: pass it to Option.fromNullOr right here." : "This can be undefined: pass it to Option.fromUndefinedOr right here.";
};

const checkFile = (file: CheckedFile): Effect.Effect<ReadonlyArray<Finding>, string> =>
  Effect.gen(function* () {
    const { source, checker } = file;
    const absent = (yield* absentReads({ checker, reads: valueReads(source) })).filter(({ read }) => !read.use.discarded);
    const converters = yield* effectNames({ checker, names: Arr.getSomes(absent.map(({ read }) => read.use.maybeReceiver)), functions: CONVERTERS });
    const uses = Arr.getSomes(absent.map(({ read }) => Option.flatMap(read.use.maybeReturnedFrom, callbackUse)));
    const calleesOf = (calls: ReadonlyArray<CallbackUse>) => Arr.getSomes(calls.map(({ maybeCallee }) => maybeCallee));
    const resultConverters = yield* effectNames({ checker, names: calleesOf(uses), functions: RESULT_CONVERTERS });
    const runners = yield* effectNames({ checker, names: calleesOf(uses.filter(({ ranForNothing }) => ranForNothing)), functions: RUNNERS });

    const isHandled = ({ read }: AbsentRead) =>
      Effect.gen(function* () {
        if (Option.exists(read.use.maybeReceiver, (name) => converters.has(name))) return true;
        if (Option.isNone(read.use.maybeReturnedFrom)) return false;
        const callback = read.use.maybeReturnedFrom.value;
        const isConvertedOrDropped = pipe(
          callbackUse(callback),
          Option.flatMap(({ maybeCallee }) => maybeCallee),
          Option.exists((name) => resultConverters.has(name) || runners.has(name)),
        );
        return isConvertedOrDropped || (yield* isResultDropped({ checker, callback }));
      });
    const unhandled = yield* Effect.filter(absent, (each) => Effect.map(isHandled(each), (handled) => !handled), { concurrency: "unbounded" });
    return unhandled.map((each) => findingAt({ rule: "no-inferred-nullish", file, node: each.read.node, message: messageFor(each) }));
  });

export const noInferredNullish: TypedRule = { name: "no-inferred-nullish", check: checkFile };
