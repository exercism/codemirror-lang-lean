import { describe, expect, test } from "bun:test";
import { EditorState } from "@codemirror/state";
import { LRLanguage, ensureSyntaxTree } from "@codemirror/language";
import { CompletionContext } from "@codemirror/autocomplete";
import { leanCompletionSource, declarationAt } from "../src/completion";
import { parser } from "./parser";

const lang = LRLanguage.define({ parser });

function stateOf(doc: string) {
  const pos = doc.lastIndexOf("|");
  const state = EditorState.create({ doc: doc.slice(0, pos) + doc.slice(pos + 1), extensions: lang });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return { state, pos };
}

async function complete(doc: string, explicit = false) {
  const { state, pos } = stateOf(doc);
  const result = await leanCompletionSource(new CompletionContext(state, pos, explicit));
  return result ? result.options.map((o) => o.label) : null;
}

async function hover(doc: string) {
  const { state, pos } = stateOf(doc);
  const d = await declarationAt(state, pos);
  return d && `${d.title} ${d.signature}`;
}

describe("namespace members", () => {
  test("List.", async () => {
    const labels = await complete("def f := List.|");
    expect(labels).toContain("map");
    expect(labels).toContain("foldl");
    expect(labels).toContain("length_append"); // theorems are included
    expect(labels).not.toContain("rec");
    expect(labels).not.toContain("map_1");
  });
  test("a partly typed member", async () => {
    expect(await complete("#eval String.spl|")).toContain("splitOn");
  });
  test("nested namespaces are offered", async () => {
    expect(await complete("#eval Std.|")).toContain("Format");
  });
  test("Std modules need their import", async () => {
    expect(await complete("#eval Std.HashMap.|")).toBeNull();
    const labels = await complete("import Std.Data.HashMap\n#eval Std.HashMap.|");
    expect(labels).toContain("insert");
    expect(labels).toContain("emptyWithCapacity");
  });
  test("open makes a namespace reachable by its short name", async () => {
    const labels = await complete("import Std.Data.HashMap\nopen Std\n#eval HashMap.|");
    expect(labels).toContain("insert");
  });
  test("the file's own namespaces", async () => {
    const doc = "structure Point where\n  x : Nat\n  y : Nat\n\ndef Point.add (p q : Point) : Point := ⟨p.x + q.x, p.y + q.y⟩\n#eval Point.|";
    const labels = await complete(doc);
    expect(labels).toContain("add");
    expect(labels).toContain("x");
  });
  test("nothing in comments and strings", async () => {
    expect(await complete("-- List.|")).toBeNull();
    expect(await complete('#eval "List.|"')).toBeNull();
  });
  test("nothing while an abbreviation is typed", async () => {
    expect(await complete("def f : Nat \\to|")).toBeNull();
  });
});

describe("dot completion on values", () => {
  test("a binder's annotation", async () => {
    const labels = await complete("def f (xs : List Nat) : Nat :=\n  xs.|");
    expect(labels).toContain("map");
    expect(labels).toContain("length");
    expect(labels).not.toContain("nil"); // not a method
  });
  test("literals", async () => {
    expect(await complete('#eval "abc".|')).toContain("splitOn");
    expect(await complete("#eval [1, 2].|")).toContain("reverse");
    expect(await complete("#eval #[1, 2].|")).toContain("push");
    expect(await complete("#eval 'a'.|")).toContain("isDigit");
  });
  test("the result of a call", async () => {
    expect(await complete('def f (s : String) := (s.splitOn ",").|')).toContain("map");
    expect(await complete('def f (s : String) := s.splitOn "," |>.|')).toContain("map");
    expect(await complete("def f (s : String) := s.toList.|")).toContain("reverse");
  });
  test("a type ascription", async () => {
    expect(await complete("#eval (x : Array Nat).|")).toContain("push");
  });
  test("let with a type", async () => {
    expect(await complete("def f : IO Unit := do\n  let mut acc : Array Nat := #[]\n  acc.|")).toContain("push");
  });
  test("the file's structure", async () => {
    const doc = "structure Point where\n  x : Nat\n  y : Nat\n\ndef Point.norm (p : Point) : Nat := p.x\ndef f (p : Point) := p.|";
    const labels = await complete(doc);
    expect(labels).toContain("x");
    expect(labels).toContain("norm");
  });
  test("an abbreviation for a type", async () => {
    expect(await complete("abbrev Board := Array (Array Nat)\ndef f (b : Board) := b.|")).toContain("push");
  });
  test("an unknown type lists nothing", async () => {
    expect(await complete("def f := g.|")).toBeNull();
    expect(await complete("def f (x : α) := x.|")).toBeNull();
  });
  test("numbers and leading dots list nothing", async () => {
    expect(await complete("#eval 2.|")).toBeNull();
    expect(await complete("def f : Option Nat := .|")).toBeNull();
  });
});

describe("plain names", () => {
  test("locals, declarations and the standard library", async () => {
    const doc = "def helper (n : Nat) : Nat := n\ndef f (count : Nat) : Nat :=\n  co|";
    const labels = await complete(doc);
    expect(labels).toContain("count");
    expect(labels).toContain("helper");
    expect(labels).toContain("List");
  });
  test("one letter does not open the list", async () => {
    expect(await complete("def f := c|")).toBeNull();
    expect(await complete("def f := c|", true)).not.toBeNull();
  });
  test("not where a new name is written", async () => {
    expect(await complete("def hel|")).toBeNull();
    expect(await complete("def f := fun ac|")).toBeNull();
    expect(await complete("namespace Bob\ndef x := 1\nend Bo|")).toBeNull();
  });
  test("names of an open namespace", async () => {
    expect(await complete("open List\n#eval repl|")).toContain("replicate");
  });
  test("imports", async () => {
    expect(await complete("import Std.Data.Ha|")).toContain("Std.Data.HashMap");
  });
});

describe("hover", () => {
  test("a qualified name", async () => {
    expect(await hover("#eval List.ma|p")).toStartWith("def List.map {α : Type u_1}");
  });
  test("a method on an annotated value", async () => {
    expect(await hover('def f (s : String) := s.split|On ","')).toStartWith("def String.splitOn (s : String)");
  });
  test("a type", async () => {
    expect(await hover("def f (n : Na|t) := n")).toStartWith("inductive Nat");
  });
  test("the file's own definition", async () => {
    expect(await hover("def helper (n : Nat) : Nat := n\n#eval hel|per 2")).toBe("def helper (n : Nat) : Nat");
  });
  test("nothing on keywords and in comments", async () => {
    expect(await hover("de|f f := 1")).toBeNull();
    expect(await hover("-- List.ma|p")).toBeNull();
  });
});
