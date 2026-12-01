// Completion and signature hovers for Lean without a Lean server, from an
// index of the standard library generated at build time (`tools/index/`)
// and a light reading of the file (`lean-scope.ts`).
//
// - `List.` lists the namespace's definitions and theorems.
// - `xs.` lists `List`'s methods when the file says what `xs` is: a type
//   annotation, a literal, or the result type of the previous call. When the
//   type cannot be told, it lists nothing.
// - A name on its own completes to local names, the file's declarations,
//   open namespaces and the standard library's top level.
// - `Std` names appear only once the file imports the module declaring them.
//
// Completions are offered through `languageData`, so they show in whatever
// `autocompletion()` the editor already has (basicSetup's, on Exercism).

import type {
  Completion,
  CompletionContext,
  CompletionResult,
  CompletionSource,
} from "@codemirror/autocomplete";
import {
  closeCompletion,
  completionStatus,
  selectedCompletion,
} from "@codemirror/autocomplete";
import { Prec, type EditorState, type Extension } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { EditorView, hoverTooltip, ViewPlugin, type Command } from "@codemirror/view";
import { Flag, Kind, type LeanEntry } from "./completion-types";
import { indexIfLoaded, loadIndex, Visibility } from "./lean-index";
import {
  fileInfo,
  identChar,
  identRe,
  keywords,
  localsAt,
  scopeAt,
  type FileInfo,
  type Local,
  type UserDecl,
} from "./lean-scope";

// ---------------------------------------------------------------------------
// What a name refers to.

interface Context {
  state: EditorState;
  info: FileInfo;
  vis: Visibility;
  namespace: string;
  opens: string[];
  pos: number;
}

const visCache = new WeakMap<FileInfo, Visibility>();

async function contextAt(state: EditorState, pos: number): Promise<Context> {
  const index = await loadIndex();
  const info = fileInfo(state.doc);
  let vis = visCache.get(info);
  if (!vis || vis.index !== index) {
    vis = new Visibility(index, info.imports);
    visCache.set(info, vis);
  }
  const { namespace, opens } = scopeAt(info, pos);
  return { state, info, vis, namespace, opens, pos };
}

/// The namespaces a name written in the file may stand for, in the order
/// Lean tries them: inside the current namespace and its parents, then as
/// written, then inside each open namespace.
function candidates(cx: Context, name: string): string[] {
  if (name.startsWith("_root_.")) return [name.slice(7)];
  const out: string[] = [];
  const parts = cx.namespace ? cx.namespace.split(".") : [];
  for (let i = parts.length; i > 0; i--) out.push(parts.slice(0, i).join(".") + "." + name);
  out.push(name);
  for (const o of cx.opens) out.push(o + "." + name);
  return out;
}

function isNamespace(cx: Context, full: string): boolean {
  return cx.vis.hasNamespace(full) || cx.info.namespaces.has(full);
}

/// The namespace `name` refers to, if it is one.
function resolveNamespace(cx: Context, name: string): string | null {
  for (const c of candidates(cx, name)) if (isNamespace(cx, c)) return c;
  return null;
}

function split(full: string): [string, string] {
  const dot = full.lastIndexOf(".");
  return dot < 0 ? ["", full] : [full.slice(0, dot), full.slice(dot + 1)];
}

type Decl =
  | { from: "index"; ns: string; entry: LeanEntry }
  | { from: "file"; decl: UserDecl }
  | { from: "local"; local: Local };

function userDecl(cx: Context, full: string): UserDecl | undefined {
  return cx.info.decls.find((d) => d.name === full);
}

async function lookup(cx: Context, full: string): Promise<Decl | null> {
  const decl = userDecl(cx, full);
  if (decl) return { from: "file", decl };
  const [ns, short] = split(full);
  if (!cx.vis.hasNamespace(ns)) return null;
  const entry = await cx.vis.lookup(ns, short);
  return entry ? { from: "index", ns, entry } : null;
}

/// The declaration `name` (as written at the position) refers to.
async function resolveDecl(cx: Context, name: string): Promise<Decl | null> {
  if (!name.includes(".")) {
    const local = localsAt(cx.info, cx.pos).reverse().find((l) => l.name === name);
    if (local) return { from: "local", local };
  }
  for (const c of candidates(cx, name)) {
    const d = await lookup(cx, c);
    if (d) {
      // After `open`, a protected name needs its namespace.
      if (d.from === "index" && d.entry[3] & Flag.Protected && !name.includes(".") && c !== name)
        continue;
      return d;
    }
  }
  return null;
}

/// The namespace of the type a type expression is headed by: `List` for
/// `List (Nat × Nat)`, `Prod` for `Nat × Nat`.
function typeHead(cx: Context, type: string, depth = 0): string | null {
  let t = type.trim();
  while (t.startsWith("(") && t.endsWith(")")) t = t.slice(1, -1).trim();
  if (!t || depth > 4) return null;
  let level = 0;
  for (const c of t) {
    if ("([{".includes(c)) level++;
    else if (")]}".includes(c)) level--;
    else if (level === 0 && c === "×") return "Prod";
    else if (level === 0 && c === "→") return null;
  }
  const m = new RegExp(`^(?:_root_\\.)?(${identRe}(?:\\.${identRe})*)`, "u").exec(t);
  if (!m) return null;
  // A type defined as another (`abbrev Board := Array (Array Cell)`).
  for (const c of candidates(cx, m[1])) {
    const d = userDecl(cx, c);
    if (d && d.kind === "def" && d.body) return typeHead(cx, d.body, depth + 1);
  }
  return resolveNamespace(cx, m[1]);
}

/// The type a declaration gives: a variable's type, a function's result.
function declType(cx: Context, d: Decl): string | null {
  if (d.from === "local") return d.local.type ? typeHead(cx, d.local.type) : null;
  if (d.from === "file") return d.decl.type ? typeHead(cx, d.decl.type) : null;
  const ret = d.entry[6];
  return ret && isNamespace(cx, ret) ? ret : null;
}

/// The result type of `x.name` for `x` of type `type`.
async function memberType(cx: Context, type: string, name: string): Promise<string | null> {
  const d = await lookup(cx, `${type}.${name}`);
  return d ? declType(cx, d) : null;
}

const closers: Record<string, string> = { ")": "(", "]": "[", "}": "{", "⟩": "⟨" };

/// Where the term that ends at `end` starts: `xs.map f` has two terms, this
/// finds the last. Brackets and strings count as one piece.
function termStart(code: string, end: number): number {
  let i = end - 1;
  while (i >= 0) {
    const c = code[i];
    if (closers[c]) {
      let depth = 0;
      let j = i;
      for (; j >= 0; j--) {
        if (code[j] === c) depth++;
        else if (code[j] === closers[c] && --depth === 0) break;
      }
      if (j < 0) return i + 1;
      i = j - 1;
      if (code[j] === "[" && code[i] === "#") i--;
    } else if (c === '"') {
      const j = code.lastIndexOf('"', i - 1);
      if (j < 0) return i + 1;
      i = j - 1;
    } else if (c === "'" && (i === 0 || !identChar.test(code[i - 1]) || code[i - 2] === "'")) {
      // The end of a character literal (its contents are blanked out).
      const j = code.lastIndexOf("'", i - 1);
      if (j < 0 || i - j > 12) return i + 1;
      i = j - 1;
    } else if (identChar.test(c) || c === ".") {
      i--;
    } else break;
  }
  return i + 1;
}

/// The type of the value `text` stands for, as far as the file tells.
async function exprType(cx: Context, text: string): Promise<string | null> {
  let t = text.trim();
  if (!t) return null;
  // `a |>.f`: the result of `f` on `a`.
  const pipe = lastTopLevel(t, "|>.");
  if (pipe >= 0) {
    const m = new RegExp(`^(${identRe})`, "u").exec(t.slice(pipe + 3));
    const left = await exprType(cx, t.slice(0, pipe));
    return m && left ? memberType(cx, left, m[1]) : null;
  }
  // `f <| x` and `f $ x`: what `f` gives.
  for (const op of ["<|", "$"]) {
    const at = firstTopLevel(t, op);
    if (at >= 0) t = t.slice(0, at).trim();
  }
  // An application `f x y`: its head decides the type.
  const end = firstTermEnd(t);
  return termType(cx, t.slice(0, end));
}

function scanTopLevel(t: string, f: (i: number) => boolean): void {
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if ("([{⟨".includes(c)) depth++;
    else if (")]}⟩".includes(c)) depth--;
    else if (c === '"') {
      const j = t.indexOf('"', i + 1);
      i = j < 0 ? t.length : j;
    } else if (depth === 0 && f(i)) return;
  }
}

function lastTopLevel(t: string, s: string): number {
  let found = -1;
  scanTopLevel(t, (i) => (t.startsWith(s, i) && (found = i), false));
  return found;
}

function firstTopLevel(t: string, s: string): number {
  let found = -1;
  scanTopLevel(t, (i) => t.startsWith(s, i) && ((found = i), true));
  return found;
}

/// The end of the first term in `t` (a name, a literal or a bracketed
/// group, with any `.field`s after it).
function firstTermEnd(t: string): number {
  let i = 0;
  const openers: Record<string, string> = { "(": ")", "[": "]", "{": "}", "⟨": "⟩" };
  const skipGroup = () => {
    const open = t[i];
    const close = openers[open];
    let depth = 0;
    for (; i < t.length; i++) {
      if (t[i] === '"') {
        const j = t.indexOf('"', i + 1);
        i = j < 0 ? t.length - 1 : j;
      } else if (t[i] === open) depth++;
      else if (t[i] === close && --depth === 0) {
        i++;
        return;
      }
    }
  };
  if (t.startsWith("#[")) i++;
  if (/^[sfm]!"/.test(t.slice(i))) i += 2;
  if (openers[t[i]]) skipGroup();
  else if (t[i] === '"') {
    const j = t.indexOf('"', i + 1);
    i = j < 0 ? t.length : j + 1;
  } else if (t[i] === "'") {
    const j = t.indexOf("'", i + 2);
    i = j < 0 ? t.length : j + 1;
  }
  while (i < t.length && (identChar.test(t[i]) || t[i] === ".")) i++;
  return i;
}

/// The type of one term: a literal, a bracketed expression, or a name with
/// `.field`s after it.
async function termType(cx: Context, term: string): Promise<string | null> {
  let base: string | null = null;
  let rest = term;
  const openers: Record<string, string> = { "(": ")", "[": "]", "⟨": "⟩" };
  if (/^[sfm]!"/.test(term) || term.startsWith('"')) {
    base = "String";
    rest = term.slice(term.indexOf('"', term.indexOf('"') + 1) + 1);
  } else if (term.startsWith("'")) {
    base = "Char";
    rest = term.slice(term.indexOf("'", 2) + 1);
  } else if (term.startsWith("#[") || term[0] in openers) {
    const start = term.startsWith("#[") ? 1 : 0;
    const end = firstTermEnd(term.slice(start)) + start;
    // firstTermEnd includes the fields after the group; find the group's end.
    let depth = 0;
    let close = start;
    for (; close < end; close++) {
      if ("([{⟨".includes(term[close])) depth++;
      else if (")]}⟩".includes(term[close]) && --depth === 0) break;
    }
    const inner = term.slice(start + 1, close);
    rest = term.slice(close + 1);
    if (start === 1) base = "Array";
    else if (term[0] === "[") base = "List";
    else if (term[0] === "(") {
      const colon = lastTopLevelColon(inner);
      base = colon >= 0 ? typeHead(cx, inner.slice(colon + 1)) : await exprType(cx, inner);
    } else return null;
  } else if (/^\d/.test(term)) {
    return null;
  } else {
    const parts = term.split(".");
    if (parts.some((p) => !p)) return null;
    // The longest prefix that names a namespace; the part after it is a
    // declaration in it.
    let used = 0;
    for (let k = parts.length - 1; k >= 1; k--) {
      const ns = resolveNamespace(cx, parts.slice(0, k).join("."));
      if (!ns) continue;
      const d = await lookup(cx, `${ns}.${parts[k]}`);
      if (d) {
        base = declType(cx, d);
        used = k + 1;
        break;
      }
    }
    if (!used) {
      const d = await resolveDecl(cx, parts[0]);
      if (!d) return null;
      base = declType(cx, d);
      used = 1;
    }
    rest = parts.slice(used).map((p) => "." + p).join("");
  }
  for (const field of rest.split(".").slice(1)) {
    if (!base) return null;
    if (!field) return null;
    base = await memberType(cx, base, field);
  }
  return rest && !rest.startsWith(".") ? null : base;
}

function lastTopLevelColon(t: string): number {
  let found = -1;
  scanTopLevel(t, (i) => {
    if (t[i] === ":" && t[i + 1] !== "=" && t[i + 1] !== ":" && t[i - 1] !== ":") found = i;
    return false;
  });
  return found;
}

/// What is written before the dot at `dot`: a namespace (`List.`), a value
/// whose type the file tells (`xs.`), or neither.
async function beforeDot(
  cx: Context,
  dot: number
): Promise<{ namespace: string } | { type: string } | null> {
  const code = cx.info.code;
  const start = termStart(code, dot);
  const term = code.slice(start, dot);
  if (!term) {
    // `x |>.f`
    if (code.slice(Math.max(0, dot - 2), dot) === "|>") {
      const lineStart = code.lastIndexOf("\n", dot) + 1;
      let from = lineStart;
      // The expression starts after the last `:=`, `←`, `(` … on the line.
      scanTopLevel(code.slice(lineStart, dot - 2), (i) => {
        const s = code.slice(lineStart + i, lineStart + i + 2);
        if (s === ":=" || s === "<-" || s === "=>") from = lineStart + i + 2;
        else if ("←,".includes(code[lineStart + i])) from = lineStart + i + 1;
        return false;
      });
      const left = code.slice(from, dot - 2);
      const t = await exprType(cx, left);
      return t ? { type: t } : null;
    }
    return null;
  }
  if (/^\d+$/.test(term)) return null;
  if (new RegExp(`^${identRe}(?:\\.${identRe})*$`, "u").test(term)) {
    const ns = resolveNamespace(cx, term);
    if (ns && !localsAt(cx.info, cx.pos).some((l) => l.name === term)) return { namespace: ns };
  }
  const type = await termType(cx, term);
  return type ? { type } : null;
}

// ---------------------------------------------------------------------------
// Completion.

/// Names Exercism's Lean solutions use most, ranked a little higher.
const common = new Set(
  (
    "map foldl foldr filter length size push toList toArray get get! getD set " +
    "modify contains insert erase find? any all reverse take drop zip range " +
    "sum join splitOn toNat toInt toString append replicate isEmpty head? " +
    "getLast? ofList toUpper toLower isDigit isAlpha trim mk some none ok " +
    "error val run fst snd isSome isNone foldlM forM mapM count"
  ).split(" ")
);

const kindType = ["function", "constant", "enum", "class", "class", "type", "constant"];

function sigDetail(sig: string): string {
  return sig.length > 40 ? sig.slice(0, 39) + "…" : sig;
}

function entryOption(ns: string, e: LeanEntry, method: boolean): Completion {
  const [name, kind, , flags, sig, doc] = e;
  const full = ns ? `${ns}.${name}` : name;
  let boost = 0;
  if (kind === Kind.Theorem) boost = -20;
  else if (kind === Kind.Axiom) boost = -10;
  else {
    boost = kind === Kind.Def || kind === Kind.Constructor ? 10 : 8;
    if (common.has(name)) boost += 10;
    if (/(?:Aux|Impl|TR|Unchecked|_aux)$|^aux|Imp$/.test(name)) boost -= 8;
  }
  return {
    label: name,
    detail: sigDetail(sig),
    type: kind === Kind.Def && method && flags & Flag.Method ? "method" : kindType[kind],
    boost,
    info: () => renderDoc(`${kindWord(kind)} ${full}`, sig, doc),
  };
}

function kindWord(kind: number): string {
  return ["def", "theorem", "constructor", "structure", "class", "inductive", "axiom"][kind] ?? "def";
}

function userOption(cx: Context, d: UserDecl, label: string): Completion {
  const kind = d.kind;
  return {
    label,
    detail: sigDetail(d.header),
    type:
      kind === "field" ? "property"
      : kind === "constructor" ? "enum"
      : kind === "theorem" ? "constant"
      : kind === "structure" || kind === "class" ? "class"
      : kind === "inductive" ? "type"
      : "function",
    boost: kind === "theorem" ? 0 : 30,
    info: () => renderDoc(`${kind} ${d.name}`, d.header, ""),
  };
}

function namespaceOption(label: string): Completion {
  return { label, type: "namespace", boost: 6 };
}

const wordRe = new RegExp(`${identRe}$`, "u");
const validFor = new RegExp(`^[\\p{L}\\p{N}_'!?₀-₉ₐ-ₜᵢ-ᵪⱼ]*$`, "u");

const nonCode = new Set([
  "LineComment", "BlockComment", "DocComment", "ModuleDoc", "String", "RawString",
  "Char", "CharEscape", "StringInterp", "InterpolatedString",
]);

function inCode(state: EditorState, pos: number): boolean {
  for (let n: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (n.name === "InterpBraces") return true;
    if (nonCode.has(n.name)) {
      // At the very end of a closed string or char the cursor is outside it.
      if ((n.name === "String" || n.name === "Char") && n.to === pos && pos - n.from > 1) return true;
      return false;
    }
  }
  return true;
}

/// Members of `ns` for `Ns.` (all of them) or `x.` (methods only).
async function memberOptions(cx: Context, ns: string, methods: boolean) {
  const { entries, complete } = await cx.vis.members(ns, 80);
  const options: Completion[] = [];
  for (const e of entries) if (!methods || e[3] & Flag.Method) options.push(entryOption(ns, e, methods));
  for (const d of cx.info.decls) {
    const [dns, short] = split(d.name);
    if (dns !== ns) continue;
    if (methods && (d.kind === "constructor" || d.kind === "structure" || d.kind === "inductive")) continue;
    options.push(userOption(cx, d, short));
  }
  if (!methods) {
    for (const child of cx.vis.childNamespaces(ns)) options.push(namespaceOption(child));
    for (const n of cx.info.namespaces) {
      const [parent, short] = split(n);
      if (parent === ns && !options.some((o) => o.label === short)) options.push(namespaceOption(short));
    }
  }
  return { options, complete };
}

/// Names that complete on their own.
async function nameOptions(cx: Context) {
  const options: Completion[] = [];
  const seen = new Set<string>();
  const add = (o: Completion) => {
    if (seen.has(o.label)) return;
    seen.add(o.label);
    options.push(o);
  };
  for (const l of localsAt(cx.info, cx.pos).reverse())
    add({
      label: l.name,
      type: "variable",
      detail: l.type ? sigDetail(": " + l.type) : undefined,
      boost: 40,
    });
  // The file's declarations, by the names that reach them from here.
  const prefixes = ["", ...candidates(cx, "").map((c) => c.slice(0, -1)).filter(Boolean)];
  for (const d of cx.info.decls) {
    for (const p of prefixes) {
      if (p && !d.name.startsWith(p + ".")) continue;
      const label = p ? d.name.slice(p.length + 1) : d.name;
      if (!label) continue;
      add(userOption(cx, d, label));
    }
  }
  let complete = true;
  const scopes = [...new Set(["", ...prefixes])];
  for (const ns of scopes) {
    const r = await cx.vis.members(ns, ns === "" ? 80 : 0);
    complete &&= r.complete;
    const opened = ns !== "" && !cx.namespace.startsWith(ns);
    for (const e of r.entries) {
      if (opened && e[3] & Flag.Protected) continue;
      add(entryOption(ns, e, false));
    }
  }
  for (const ns of cx.vis.childNamespaces("")) add(namespaceOption(ns));
  for (const k of completionKeywords) add({ label: k, type: "keyword", boost: 5 });
  return { options, complete };
}

const completionKeywords = [
  "def", "theorem", "structure", "inductive", "abbrev", "instance", "class",
  "namespace", "open", "import", "where", "deriving", "match", "with", "fun",
  "let", "have", "show", "if", "then", "else", "do", "for", "in", "return",
  "unless", "mut", "by", "termination_by", "decreasing_by", "partial",
  "private", "protected", "example", "section", "variable", "universe",
  "calc", "exact", "intro", "induction", "cases", "simp", "omega", "decide",
  "rfl", "sorry", "try", "catch", "finally", "break", "continue",
  "syntax", "macro", "macro_rules", "notation", "elab", "deriving", "extends",
];

/// Words after which a new name is being written, not an existing one used.
const binding = /(?:^|[^\p{L}\p{N}_'!?])(?:end|def|theorem|lemma|abbrev|structure|inductive|class|instance|namespace|section|fun|λ|let|mut|have|for|axiom|opaque|example|variable|universe)\s+$/u;

export const leanCompletionSource: CompletionSource = async (
  context: CompletionContext
): Promise<CompletionResult | null> => {
  const { state, pos, explicit } = context;
  const line = state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  // A `\` abbreviation is being typed.
  if (/\\[^\s\\]*$/.test(before)) return null;
  if (!inCode(state, pos)) return null;
  void loadIndex();

  const word = wordRe.exec(before)?.[0] ?? "";
  const from = pos - word.length;
  const charBefore = before[before.length - word.length - 1];

  // `import Std.Data.Ha`
  const importLine = /^\s*import\s+(?:\S+\s+)*([\w.]*)$/.exec(before);
  if (importLine) {
    const index = await loadIndex();
    const start = pos - importLine[1].length;
    return {
      from: start,
      options: index.modules
        .filter((m) => m !== "Init" && !/\.Internal\b|\.Basic$|Lemmas$|Raw/.test(m))
        .map((m) => ({ label: m, type: "namespace" })),
      validFor: /^[\w.]*$/,
    };
  }

  if (charBefore === ".") {
    // `def Point.` names something new.
    const head = before.slice(0, before.length - word.length - 1).replace(new RegExp(`(?:${identRe}\\.)*${identRe}$`, "u"), "");
    if (binding.test(head)) return null;
    const cx = await contextAt(state, pos);
    if (context.aborted) return null;
    const what = await beforeDot(cx, from - 1);
    if (!what) return null;
    if ("namespace" in what) {
      const { options, complete } = await memberOptions(cx, what.namespace, false);
      return { from, options, validFor: complete ? validFor : undefined };
    }
    const { options, complete } = await memberOptions(cx, what.type, true);
    return { from, options, validFor: complete ? validFor : undefined };
  }

  if (!explicit && word.length < 2) return null;
  if (/^\d/.test(word)) return null;
  if (binding.test(before.slice(0, before.length - word.length))) return null;
  const cx = await contextAt(state, pos);
  if (context.aborted) return null;
  if (/^\s*(?:open|export)\b/.test(before)) {
    const options = cx.vis.childNamespaces("").map(namespaceOption);
    for (const n of cx.info.namespaces) if (!n.includes(".")) options.push(namespaceOption(n));
    return { from, options, validFor };
  }
  // Start loading a namespace's members as soon as its name is typed.
  if (cx.vis.hasNamespace(word)) cx.vis.prefetch(word);
  const { options, complete } = await nameOptions(cx);
  return { from, options, validFor: complete ? validFor : undefined };
};

// ---------------------------------------------------------------------------
// Hover: the signature and documentation of the name under the pointer.

/// The declaration the name at `pos` refers to, with its full name.
export async function declarationAt(
  state: EditorState,
  pos: number
): Promise<{ from: number; to: number; title: string; signature: string; doc: string } | null> {
  if (!inCode(state, pos + 1) && !inCode(state, pos)) return null;
  const info = fileInfo(state.doc);
  const code = info.code;
  if (!identChar.test(code[pos] ?? "")) return null;
  let from = pos;
  let to = pos;
  while (from > 0 && identChar.test(code[from - 1])) from--;
  while (to < code.length && identChar.test(code[to])) to++;
  const name = code.slice(from, to);
  if (keywords.has(name) || /^\d/.test(name)) return null;
  const cx = await contextAt(state, from);

  let decl: Decl | null = null;
  let full = name;
  if (code[from - 1] === ".") {
    const what = await beforeDot(cx, from - 1);
    if (!what) return null;
    const ns = "namespace" in what ? what.namespace : what.type;
    full = `${ns}.${name}`;
    decl = await lookup(cx, full);
  } else {
    decl = await resolveDecl(cx, name);
    if (!decl) {
      const ns = resolveNamespace(cx, name);
      if (ns) {
        full = ns;
        decl = await lookup(cx, ns);
      }
    }
  }
  if (!decl) return null;
  if (decl.from === "local") {
    if (!decl.local.type) return null;
    return { from, to, title: name, signature: ": " + decl.local.type, doc: "" };
  }
  if (decl.from === "file")
    return { from, to, title: `${decl.decl.kind} ${decl.decl.name}`, signature: decl.decl.header, doc: "" };
  const [short, kind, , , sig, doc] = decl.entry;
  const fullName = decl.ns ? `${decl.ns}.${short}` : short;
  return { from, to, title: `${kindWord(kind)} ${fullName}`, signature: sig, doc };
}

function signatureHover(): Extension {
  return hoverTooltip(async (view, pos, side) => {
    const at = side < 0 ? pos - 1 : pos;
    const found = await declarationAt(view.state, at);
    if (!found) return null;
    return {
      pos: found.from,
      end: found.to,
      above: true,
      create: () => ({ dom: renderDoc(found.title, found.signature, found.doc) }),
    };
  });
}

// ---------------------------------------------------------------------------
// Showing a declaration: its signature, then its docstring. Docstrings are
// Markdown; this renders the parts Lean's use (paragraphs, lists, code),
// building DOM nodes, never HTML from the text.

export function renderDoc(title: string, signature: string, doc: string): HTMLElement {
  const dom = document.createElement("div");
  dom.className = "cm-lean-doc";
  const sig = document.createElement("div");
  sig.className = "cm-lean-doc-signature";
  const name = document.createElement("strong");
  name.textContent = title;
  sig.append(name, signature ? " " + signature : "");
  dom.append(sig);
  if (doc) renderMarkdown(dom, doc);
  return dom;
}

function renderMarkdown(dom: HTMLElement, md: string) {
  const lines = md.split("\n");
  let para: string[] = [];
  let list: HTMLElement | null = null;
  const flush = () => {
    if (para.length) {
      const p = document.createElement("p");
      inline(p, para.join(" "));
      dom.append(p);
      para = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*```/.exec(line);
    if (fence) {
      flush();
      list = null;
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      const pre = document.createElement("pre");
      pre.textContent = code.join("\n");
      dom.append(pre);
      continue;
    }
    const item = /^\s*[*-]\s+(.*)$/.exec(line);
    if (item) {
      flush();
      if (!list) {
        list = document.createElement("ul");
        dom.append(list);
      }
      const li = document.createElement("li");
      inline(li, item[1]);
      list.append(li);
      continue;
    }
    if (!line.trim()) {
      flush();
      list = null;
      continue;
    }
    const heading = /^#+\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      list = null;
      const h = document.createElement("p");
      const b = document.createElement("strong");
      inline(b, heading[1]);
      h.append(b);
      dom.append(h);
      continue;
    }
    if (list && /^\s+\S/.test(line)) {
      inline(list.lastElementChild as HTMLElement, " " + line.trim());
      continue;
    }
    list = null;
    para.push(line.trim());
  }
  flush();
}

// Lean's docstrings come as Markdown with punctuation escaped (`pat\.`,
// `mis\-match`), so a backslash before ASCII punctuation outside code is
// dropped, as CommonMark does.
const unescape = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, "$1");

function inline(parent: HTMLElement, text: string) {
  const re = /\\([!-/:-@[-`{-~])|`([^`]+)`|\*\*((?:\\.|[^*])+)\*\*|\[((?:\\.|[^\]])+)\]\([^)]*\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    if (m[1] !== undefined) {
      parent.append(m[1]);
    } else if (m[2] !== undefined) {
      const c = document.createElement("code");
      c.textContent = m[2];
      parent.append(c);
    } else if (m[3] !== undefined) {
      const b = document.createElement("strong");
      b.textContent = unescape(m[3]);
      parent.append(b);
    } else parent.append(unescape(m[4]));
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

const docTheme = EditorView.baseTheme({
  ".cm-lean-doc": {
    maxWidth: "36em",
    maxHeight: "22em",
    overflowY: "auto",
    padding: "4px 8px",
    fontSize: "90%",
    lineHeight: "1.4",
    whiteSpace: "normal",
  },
  ".cm-lean-doc-signature": {
    fontFamily: "monospace",
    whiteSpace: "pre-wrap",
    paddingBottom: "4px",
  },
  ".cm-lean-doc p": { margin: "4px 0" },
  ".cm-lean-doc ul": { margin: "4px 0", paddingLeft: "1.4em" },
  ".cm-lean-doc pre": { margin: "4px 0", whiteSpace: "pre-wrap" },
  ".cm-lean-doc code, .cm-lean-doc pre": { fontFamily: "monospace" },
  // The completion list's info panel.
  ".cm-completionInfo .cm-lean-doc": { padding: "0", maxHeight: "none" },
  // Signatures make the list wide; keep room for the info panel beside it.
  "&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul": { maxWidth: "min(30em, 95vw)" },
});

/// Starts loading the index once the editor is focused, so that the first
/// completion does not wait for it.
const prefetch = ViewPlugin.define((view) => {
  const start = () => {
    if (!indexIfLoaded()) void loadIndex().catch(() => {});
  };
  if (view.hasFocus) start();
  view.dom.addEventListener("focusin", start, { once: true });
  return {};
});

/// Whether the person has moved through the open list (arrow keys) or
/// asked for it (Ctrl+Space) since they last typed.
const chose = new WeakMap<EditorView, boolean>();

/// What Enter does while the list is open. The list opens by itself, so
/// Enter mostly arrives meaning "new line":
/// - after a dot (`xs.fo`), Enter accepts a suggestion that extends the
///   word, as in VS Code;
/// - for a name on its own, Enter accepts only once the person has moved
///   through the list or opened it with Ctrl+Space, because the list cannot
///   know every name (a syntax category, a name from another file) and would
///   otherwise turn `term` into `termination_by` at the end of a line;
/// - at the end of a word that is already complete, Enter starts a new line.
const enterKeepsWord: Command = (view) => {
  const { state } = view;
  // "pending" too: the list stays open while it is being updated, and Enter
  // would accept from it.
  if (completionStatus(state) === null) return false;
  const selected = selectedCompletion(state);
  const sel = state.selection.main;
  if (!selected || !sel.empty) return false;
  const line = state.doc.lineAt(sel.head);
  const before = line.text.slice(0, sel.head - line.from);
  const word = wordRe.exec(before)?.[0] ?? "";
  const afterDot = before[before.length - word.length - 1] === ".";
  const extends_ = !!word && selected.label.startsWith(word) && selected.label !== word;
  if (chose.get(view) && selected.label !== word) return false;
  if (afterDot && extends_) return false;
  if (!word && !chose.get(view) && !afterDot) return false;
  closeCompletion(view);
  return false;
};

export interface LeanCompletionConfig {
  /// Hovering a name shows its signature and documentation. Default true.
  hover?: boolean;
}

/// Completion and signature hovers, as an extension. `lean()` includes it.
export function leanCompletion(
  languageData: (data: Record<string, unknown>) => Extension,
  config: LeanCompletionConfig = {}
): Extension {
  return [
    languageData({ autocomplete: leanCompletionSource }),
    // A DOM handler, not a keymap: autocompletion() binds Enter in a keymap
    // of the highest precedence that comes earlier in Exercism's setup, and
    // all keymaps run after the DOM handlers.
    Prec.highest(
      EditorView.domEventHandlers({
        keydown(event, view) {
          const plain = !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
          if (event.key === "Enter" && plain) enterKeepsWord(view);
          else if (/^(ArrowUp|ArrowDown|PageUp|PageDown)$/.test(event.key)) {
            if (completionStatus(view.state) !== null) chose.set(view, true);
          } else if (event.key === " " && event.ctrlKey) chose.set(view, true);
          else if (event.key.length === 1 || event.key === "Backspace") chose.set(view, false);
          return false;
        },
      })
    ),
    config.hover === false ? [] : signatureHover(),
    docTheme,
    prefetch,
  ];
}
