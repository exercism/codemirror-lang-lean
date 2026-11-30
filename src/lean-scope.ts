// A light reading of a Lean file, without Lean: its imports, the names it
// declares, which namespaces are open at a position, and the local names and
// type annotations around a position. Completion and hover use it to know
// what a name refers to. It works on the text, not the syntax tree, so it
// also copes with a file that is half typed.

import type { Text } from "@codemirror/state";

export type UserDeclKind =
  | "def"
  | "theorem"
  | "structure"
  | "inductive"
  | "class"
  | "instance"
  | "opaque"
  | "axiom"
  | "field"
  | "constructor";

export interface UserDecl {
  /// Full name, with the namespace it was declared in.
  name: string;
  kind: UserDeclKind;
  /// What follows the name in the declaration, up to `:=` or `where`.
  header: string;
  /// The result type as written ("" when there is none), or for a field
  /// its type. A structure's or an inductive type's is its own name.
  type: string;
  /// Position of the declaration in the document.
  from: number;
  /// For a definition, the rest of the line after `:=`. Lets
  /// `abbrev Board := Array (Array Cell)` count as an array.
  body?: string;
}

export interface FileInfo {
  /// Cleaned text: comments, string and character contents blanked out, so
  /// that positions still line up with the document.
  code: string;
  imports: string[];
  decls: UserDecl[];
  /// Every namespace the file declares something in, including the names of
  /// its structures and inductive types.
  namespaces: Set<string>;
  /// Positions where a `namespace`, `section`, `end` or `open` command
  /// starts, with what it does, in document order.
  commands: { pos: number; kind: "namespace" | "section" | "end" | "open"; names: string[] }[];
  /// Positions where a top-level command starts.
  commandStarts: number[];
}

const infoCache = new WeakMap<Text, FileInfo>();

export function fileInfo(doc: Text): FileInfo {
  let info = infoCache.get(doc);
  if (!info) {
    info = analyse(doc.toString());
    infoCache.set(doc, info);
  }
  return info;
}

/// Identifier characters, as in the grammar's `idRest` (see ident-utils.ts).
export const identChar = /[\p{L}\p{N}_'!?₀-₉ₐ-ₜᵢ-ᵪⱼ]/u;
export const identRe = "[\\p{L}_][\\p{L}\\p{N}_'!?₀-₉ₐ-ₜᵢ-ᵪⱼ]*";
const qualifiedRe = `${identRe}(?:\\.${identRe})*`;

export const keywords = new Set(
  (
    "at by calc deriving do else end example extends fun have if import in " +
    "inductive instance let match mut namespace open return section show " +
    "structure then theorem universe variable where with def abbrev class " +
    "for unless try catch finally break continue termination_by " +
    "decreasing_by partial private protected noncomputable axiom opaque"
  ).split(" ")
);

/// Blanks out comments, and the contents of strings and characters, keeping
/// every other character where it was.
export function stripComments(text: string): string {
  const out = text.split("");
  let i = 0;
  const blank = (from: number, to: number) => {
    for (let j = from; j < to && j < out.length; j++) if (out[j] !== "\n") out[j] = " ";
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "-" && text[i + 1] === "-") {
      const end = text.indexOf("\n", i);
      const to = end < 0 ? text.length : end;
      blank(i, to);
      i = to;
    } else if (c === "/" && text[i + 1] === "-") {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === "/" && text[j + 1] === "-") (depth++, (j += 2));
        else if (text[j] === "-" && text[j + 1] === "/") (depth--, (j += 2));
        else j++;
      }
      blank(i, j);
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"' && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
    } else if (c === "'" && (i === 0 || !identChar.test(text[i - 1]))) {
      // A character literal, not the prime in `x'`.
      const m = /^'(?:\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)|[^\\'\n])'/u.exec(text.slice(i, i + 10));
      if (m) {
        blank(i + 1, i + m[0].length - 1);
        i += m[0].length;
      } else i++;
    } else i++;
  }
  return out.join("");
}

const declRe = new RegExp(
  String.raw`^([ \t]*)(?:@\[[^\]\n]*\][ \t\n]*)?(?:(?:private|protected|noncomputable|partial|unsafe|nonrec|scoped|local)[ \t]+)*` +
    String.raw`(def|theorem|lemma|abbrev|structure|inductive|class[ \t]+inductive|class|instance|opaque|axiom)\b[ \t]*`,
  "gmu"
);

/// The part of `text` before the first `stop` that is not nested in
/// brackets.
function untilTopLevel(text: string, stop: (s: string, i: number) => boolean): string {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if ("([{⦃⟨".includes(c)) depth++;
    else if (")]}⦄⟩".includes(c)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && stop(text, i)) return text.slice(0, i);
  }
  return text;
}

/// The result type in a declaration header: what follows its last `:` that
/// is not inside brackets.
export function resultType(header: string): string {
  let depth = 0;
  let colon = -1;
  for (let i = 0; i < header.length; i++) {
    const c = header[i];
    if ("([{⦃⟨".includes(c)) depth++;
    else if (")]}⦄⟩".includes(c)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && c === ":" && header[i + 1] !== "=" && header[i + 1] !== ":" && header[i - 1] !== ":")
      colon = i;
  }
  return colon < 0 ? "" : header.slice(colon + 1).trim();
}

function analyse(text: string): FileInfo {
  const code = stripComments(text);
  const imports: string[] = [];
  const decls: UserDecl[] = [];
  const namespaces = new Set<string>();
  const commands: FileInfo["commands"] = [];
  const commandStarts: number[] = [];

  // Namespace and section commands, line by line.
  const stack: { kind: "namespace" | "section"; parts: number }[] = [];
  let current: string[] = [];
  const nsAt: { pos: number; ns: string }[] = [{ pos: 0, ns: "" }];
  let pos = 0;
  for (const line of code.split("\n")) {
    const lineStart = pos;
    pos += line.length + 1;
    if (/^\S/.test(line)) commandStarts.push(lineStart);
    let m: RegExpExecArray | null;
    if ((m = /^\s*import\s+(.*)$/.exec(line))) {
      for (const name of m[1].split(/\s+/)) if (name && name !== "runtime") imports.push(name);
    } else if ((m = new RegExp(`^\\s*namespace\\s+(${qualifiedRe})`, "u").exec(line))) {
      const parts = m[1].split(".");
      stack.push({ kind: "namespace", parts: parts.length });
      current = current.concat(parts);
      for (let i = 1; i <= current.length; i++) namespaces.add(current.slice(0, i).join("."));
      commands.push({ pos: lineStart, kind: "namespace", names: [m[1]] });
      nsAt.push({ pos: lineStart, ns: current.join(".") });
    } else if (/^\s*section\b/.test(line)) {
      stack.push({ kind: "section", parts: 0 });
      commands.push({ pos: lineStart, kind: "section", names: [] });
    } else if (/^\s*end\b/.test(line)) {
      const top = stack.pop();
      if (top) current = current.slice(0, current.length - top.parts);
      commands.push({ pos: lineStart, kind: "end", names: [] });
      nsAt.push({ pos: lineStart, ns: current.join(".") });
    } else if ((m = /^\s*open\s+(.*)$/.exec(line))) {
      const names: string[] = [];
      const words = m[1].replace(/\([^)]*\)/g, " ").split(/\s+/);
      for (const w of words) {
        if (w === "in" || w === "hiding" || w === "renaming" || w === "scoped" || w === "→") break;
        if (new RegExp(`^${qualifiedRe}$`, "u").test(w)) names.push(w);
      }
      commands.push({ pos: lineStart, kind: "open", names });
    }
  }
  const namespaceAt = (p: number) => {
    let ns = "";
    for (const e of nsAt) if (e.pos <= p) ns = e.ns;
    return ns;
  };

  // Declarations.
  declRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(code))) {
    const indent = m[1].length;
    const keyword = m[2].replace(/\s+/g, " ");
    const rest = code.slice(m.index + m[0].length, m.index + m[0].length + 2000);
    const nameMatch = new RegExp(`^(?:_root_\\.)?(${qualifiedRe})`, "u").exec(rest);
    if (!nameMatch || keywords.has(nameMatch[1])) continue;
    const ns = namespaceAt(m.index);
    const short = nameMatch[1];
    const name = rest.startsWith("_root_.") || !ns ? short : `${ns}.${short}`;
    const afterName = rest.slice(nameMatch[0].length);
    const header = untilTopLevel(afterName, (s, i) =>
      s.startsWith(":=", i) || /^where\b/.test(s.slice(i, i + 6)) || (s[i] === "|" && /\n\s*$/.test(s.slice(0, i))) ||
      (s[i] === "\n" && /^\S/.test(s.slice(i + 1, i + 2)))
    ).trim().replace(/\s+/g, " ");
    const kind: UserDeclKind =
      keyword === "lemma" ? "theorem"
      : keyword === "abbrev" ? "def"
      : keyword === "class inductive" ? "inductive"
      : (keyword as UserDeclKind);
    const isType = kind === "structure" || kind === "inductive" || kind === "class";
    const assign = afterName.indexOf(":=");
    const body = assign >= 0 && header.length <= assign ? afterName.slice(assign + 2).split("\n")[0].trim() : "";
    decls.push({ name, kind, header, type: isType ? name : resultType(header), from: m.index, body });
    const dot = name.lastIndexOf(".");
    if (dot > 0) for (let p = name.slice(0, dot); p; p = p.includes(".") ? p.slice(0, p.lastIndexOf(".")) : "") namespaces.add(p);
    if (!isType) continue;
    namespaces.add(name);

    // Fields and constructors: the indented lines that follow.
    const bodyStart = m.index + m[0].length + nameMatch[0].length;
    const lines = code.slice(bodyStart).split("\n");
    let offset = bodyStart;
    const bodyLines: { text: string; from: number }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (i > 0 && l.trim() && l.length - l.trimStart().length <= indent && !l.trimStart().startsWith("|")) break;
      bodyLines.push({ text: l, from: offset });
      offset += l.length + 1;
    }
    const block = bodyLines.map((l) => l.text).join("\n");
    if (kind === "inductive") {
      const ctorRe = new RegExp(`\\|\\s*(${identRe})([^|\\n]*)`, "gu");
      let c: RegExpExecArray | null;
      while ((c = ctorRe.exec(block))) {
        const h = c[2].trim();
        decls.push({ name: `${name}.${c[1]}`, kind: "constructor", header: h, type: resultType(h) || name, from: bodyStart + c.index });
      }
    } else {
      const where = block.search(/\bwhere\b/);
      if (where < 0) continue;
      let at = 0;
      for (const l of bodyLines) {
        at = l.from;
        if (l.from - bodyStart < where) {
          if (l.from - bodyStart + l.text.length < where) continue;
        }
        const segment = l.from - bodyStart < where ? l.text.slice(where - (l.from - bodyStart) + 5) : l.text;
        const ctor = new RegExp(`^\\s*(${identRe})\\s*::`, "u").exec(segment);
        if (ctor) {
          decls.push({ name: `${name}.${ctor[1]}`, kind: "constructor", header: "", type: name, from: at });
          continue;
        }
        const f = new RegExp(`^\\s*((?:${identRe}\\s+)*${identRe})\\s*:\\s*(.+?)(?:\\s*:=.*)?$`, "u").exec(segment);
        if (!f || /^\s*deriving\b/.test(segment)) continue;
        for (const field of f[1].split(/\s+/)) {
          if (keywords.has(field)) continue;
          decls.push({ name: `${name}.${field}`, kind: "field", header: `: ${f[2].trim()}`, type: f[2].trim(), from: at });
        }
      }
    }
  }
  return { code, imports, decls, namespaces, commands, commandStarts };
}

/// The namespace and the open namespaces at `pos`, innermost first.
export function scopeAt(info: FileInfo, pos: number): { namespace: string; opens: string[] } {
  const frames: { ns: string[]; opens: string[] }[] = [{ ns: [], opens: [] }];
  for (const c of info.commands) {
    if (c.pos >= pos) break;
    const top = frames[frames.length - 1];
    if (c.kind === "namespace") frames.push({ ns: top.ns.concat(c.names[0].split(".")), opens: [] });
    else if (c.kind === "section") frames.push({ ns: top.ns, opens: [] });
    else if (c.kind === "end") {
      if (frames.length > 1) frames.pop();
    } else top.opens.push(...c.names);
  }
  const namespace = frames[frames.length - 1].ns.join(".");
  const opens: string[] = [];
  for (let i = frames.length - 1; i >= 0; i--) opens.push(...frames[i].opens.slice().reverse());
  return { namespace, opens };
}

export interface Local {
  name: string;
  /// The annotated type, as written, or "" when there is none.
  type: string;
}

/// The local names bound before `pos` in the command that contains it:
/// binders, `let`, `have`, `fun`, `for` and match patterns. Later ones come
/// last, so they win.
export function localsAt(info: FileInfo, pos: number): Local[] {
  let start = 0;
  for (const s of info.commandStarts) if (s <= pos) start = s;
  const text = info.code.slice(start, pos);
  const locals: Local[] = [];
  const add = (name: string, type: string) => {
    if (!keywords.has(name) && name !== "_") locals.push({ name, type });
  };
  const id = identRe;
  const patterns: [RegExp, (m: RegExpExecArray) => void][] = [
    // (a b : T), {a : T}, ⦃a : T⦄, [inst : C α]
    [new RegExp(`[({⦃\\[]\\s*((?:${id}\\s+)*${id})\\s*:\\s*([^()\\[\\]{}⦃⦄]*(?:\\([^()]*\\)[^()\\[\\]{}⦃⦄]*)*)`, "gu"),
      (m) => m[1].split(/\s+/).forEach((n) => add(n, m[2].trim()))],
    // let x : T := …, let mut x := …, have h : P := …
    [new RegExp(`\\b(?:let|have)\\s+(?:mut\\s+)?(${id})\\s*(?::\\s*([^=\\n]*?))?\\s*(?::=|←|<-)`, "gu"),
      (m) => add(m[1], (m[2] ?? "").trim())],
    // let some x := …, let (a, b) := …, let ⟨a, b⟩ := …
    [new RegExp(`\\blet\\s+(?:mut\\s+)?((?:some\\s+|[(⟨])[^=\\n]*?)\\s*(?::=|←|<-)`, "gu"),
      (m) => (m[1].match(new RegExp(id, "gu")) ?? []).forEach((n) => n !== "some" && add(n, ""))],
    // fun x y =>, fun ⟨a, b⟩ =>
    [new RegExp(`\\b(?:fun|λ)\\s+([^=]*?)=>`, "gu"),
      (m) => (m[1].replace(/:[^)]*/g, "").match(new RegExp(`(?<![.\\p{L}])${id}`, "gu")) ?? []).forEach((n) => add(n, ""))],
    // for x in …, for h : x in …
    [new RegExp(`\\bfor\\s+(?:${id}\\s*:\\s*)?(${id}|\\([^)]*\\)|⟨[^⟩]*⟩)\\s+in\\b`, "gu"),
      (m) => (m[1].match(new RegExp(id, "gu")) ?? []).forEach((n) => add(n, ""))],
    // | pattern => (match arms)
    [new RegExp(`\\|\\s*([^|\\n]*?)=>`, "gu"),
      (m) =>
        (m[1].match(new RegExp(`(?<![.\\p{L}\\p{N}_])${id}`, "gu")) ?? []).forEach((n) => {
          if (/^\p{Ll}/u.test(n) && !keywords.has(n)) add(n, "");
        })],
  ];
  // Each pattern scans the whole command; sort by position so later wins.
  const found: { at: number; run: () => void }[] = [];
  for (const [re, f] of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const match = m;
      found.push({ at: match.index, run: () => f(match) });
    }
  }
  found.sort((a, b) => a.at - b.at).forEach((f) => f.run());
  return locals;
}
