// The shape of the generated completion index in `src/data/`, written by
// `tools/index/build.mjs`.

export interface LeanIndex {
  /// The Lean toolchain the index was extracted from.
  toolchain: string;
  /// Module names. Id 0 stands for all of `Init`, which is always imported.
  modules: string[];
  /// For each module id, the ids of the `Std` modules it imports directly.
  imports: number[][];
  /// For each namespace ("" is the root): the chunk holding its definitions,
  /// the chunk holding its theorems (-1 for none), and the modules that
  /// declare its members.
  namespaces: Record<string, [number, number, number[]]>;
}

/// One declaration: short name, kind (see `Kind`), module id, flags (see
/// `Flag`), signature without the name, docstring, and the type constant its
/// result type is headed by ("" when it is not a constant).
export type LeanEntry = [string, number, number, number, string, string, string];

/// Declarations by namespace.
export type LeanChunk = Record<string, LeanEntry[]>;

export const Kind = {
  Def: 0,
  Theorem: 1,
  Constructor: 2,
  Structure: 3,
  Class: 4,
  Type: 5,
  Axiom: 6,
} as const;

export const Flag = {
  /// `x.f` works for `x` of the namespace's type.
  Method: 1,
  /// Not reachable by its short name after `open`.
  Protected: 2,
} as const;
