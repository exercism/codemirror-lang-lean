// Loads the generated index of Lean's `Init` and `Std` libraries (see
// `tools/index/`) in pieces, the first time it is needed, and answers which
// namespaces and declarations a file can see given its `import` lines.

import type { LeanChunk, LeanEntry, LeanIndex } from "./completion-types";

type Loaders = typeof import("./data/loaders.js");

let loaders: Promise<Loaders> | null = null;
let index: Promise<LeanIndex> | null = null;
let loadedIndex: LeanIndex | null = null;
const chunks = new Map<number, Promise<LeanChunk>>();
const loadedChunks = new Map<number, LeanChunk>();

function getLoaders(): Promise<Loaders> {
  return (loaders ??= import("./data/loaders.js"));
}

/// The index of namespaces. Loads it on first use.
export function loadIndex(): Promise<LeanIndex> {
  return (index ??= getLoaders()
    .then((l) => l.index())
    .then((m) => (loadedIndex = m.default)));
}

/// The index, if it has been loaded already.
export function indexIfLoaded(): LeanIndex | null {
  return loadedIndex;
}

function loadChunk(id: number): Promise<LeanChunk> {
  let chunk = chunks.get(id);
  if (!chunk) {
    chunk = getLoaders()
      .then((l) => l.chunks[id]())
      .then((m) => {
        loadedChunks.set(id, m.default);
        return m.default;
      });
    chunks.set(id, chunk);
  }
  return chunk;
}

/// Which modules a file sees: all of `Init`, and the `Std` modules its
/// `import` lines name, with everything those import in turn. Imports of
/// other modules (the exercise's own, `Lean`) add nothing.
export class Visibility {
  readonly modules: Set<number>;

  constructor(readonly index: LeanIndex, imports: readonly string[]) {
    const ids = new Map(index.modules.map((m, i) => [m, i]));
    const seen = new Set<number>([0]);
    const todo = imports.map((m) => ids.get(m)).filter((i): i is number => i !== undefined);
    while (todo.length) {
      const id = todo.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      todo.push(...index.imports[id]);
    }
    this.modules = seen;
  }

  /// Whether the namespace has a member the file can see.
  hasNamespace(ns: string): boolean {
    const info = this.index.namespaces[ns];
    return !!info && info[2].some((m) => this.modules.has(m));
  }

  /// The visible namespaces directly inside `ns` ("" for the top level).
  childNamespaces(ns: string): string[] {
    const prefix = ns ? ns + "." : "";
    const children = new Set<string>();
    for (const name of Object.keys(this.index.namespaces)) {
      if (!name || !name.startsWith(prefix)) continue;
      if (!this.hasNamespace(name)) continue;
      const rest = name.slice(prefix.length);
      const dot = rest.indexOf(".");
      children.add(dot < 0 ? rest : rest.slice(0, dot));
    }
    return [...children];
  }

  /// The members of `ns` the file can see. Theorems are only included once
  /// their chunk has arrived, unless `waitForTheorems` is set; `complete`
  /// says whether they were.
  async members(
    ns: string,
    waitForTheorems: boolean | number = false
  ): Promise<{ entries: LeanEntry[]; complete: boolean }> {
    const info = this.index.namespaces[ns];
    if (!info || !this.hasNamespace(ns)) return { entries: [], complete: true };
    const [defId, theoremId] = info;
    const defs = defId < 0 ? [] : ((await loadChunk(defId))[ns] ?? []);
    let theorems: LeanEntry[] = [];
    let complete = true;
    if (theoremId >= 0) {
      const pending = loadChunk(theoremId);
      if (waitForTheorems === true) {
        theorems = (await pending)[ns] ?? [];
      } else {
        const chunk =
          loadedChunks.get(theoremId) ??
          (waitForTheorems
            ? await Promise.race([
                pending,
                new Promise<undefined>((r) => setTimeout(r, waitForTheorems)),
              ])
            : undefined);
        if (chunk) theorems = chunk[ns] ?? [];
        else complete = false;
      }
    }
    const visible = (e: LeanEntry) => this.modules.has(e[2]);
    return { entries: defs.concat(theorems).filter(visible), complete };
  }

  /// Starts loading the members of `ns`, if it is a namespace, so that the
  /// list is ready by the time the dot is typed.
  prefetch(ns: string): void {
    const info = this.index.namespaces[ns];
    if (!info) return;
    for (const id of [info[0], info[1]]) if (id >= 0) void loadChunk(id).catch(() => {});
  }

  /// The declaration `name` in `ns`, if the file can see it.
  async lookup(ns: string, name: string): Promise<LeanEntry | null> {
    const { entries } = await this.members(ns, true);
    return entries.find((e) => e[0] === name) ?? null;
  }
}
