/-
Writes every public declaration of Lean's `Init` and `Std` libraries, one JSON
object per line, for `build.mjs` to turn into the completion index.

Run with the toolchain in `lean-toolchain`, from this directory:
  lean --run extract.lean <declarations.jsonl> <modules.jsonl>
-/
import Lean
import Std
open Lean Meta

/-- Auxiliary declarations Lean generates or marks as internal. Nobody types
these names. -/
def isAuxiliary (env : Environment) (n : Name) : Bool :=
  n.isInternalDetail || n.isInternal || isPrivateName n ||
  isAuxRecursor env n || isNoConfusion env n || isMatcherCore env n ||
  n.components.any fun
    | .str _ s =>
      s.startsWith "_" || s.startsWith "match_" || s.startsWith "proof_" ||
      (s.startsWith "eq_" && (s.drop 3).all Char.isDigit) ||
      ["eq_def", "eq_unfold", "induct", "induct_unfolding", "mutual_induct",
       "fun_cases", "fun_cases_unfolding", "below", "ibelow", "brecOn",
       "binductionOn", "noConfusionType", "ctorIdx", "ctorElim",
       "ctorElimType", "congr_simp", "sizeOf_spec", "rec", "recOn",
       "casesOn", "Internal"].contains s
    | _ => false

/-- Whether `x.f` works for `x : Ns ..` and `f` in namespace `Ns`: some
explicit argument's type is headed by the declaration's own namespace. This is
the argument Lean's generalized field notation fills in. -/
def isMethod (name : Name) (ty : Expr) : Bool := Id.run do
  let ns := name.getPrefix
  if ns.isAnonymous then return false
  let mut t := ty
  for _ in [0:64] do
    match t with
    | .forallE _ d b bi =>
      -- `@& String` (a borrowed argument) is the type in an annotation.
      if bi.isExplicit && d.consumeMData.getAppFn.constName? == some ns then return true
      t := b
    | _ => return false
  return false

/-- The type constant at the head of the result type, if there is one: `List`
for `List.map`. It lets `(s.splitOn ",").` guess that the value is a list. -/
def resultHead (ty : Expr) : Option Name := Id.run do
  let mut t := ty
  for _ in [0:256] do
    match t with
    | .forallE _ _ b _ => t := b
    | .mdata _ e => t := e
    | _ => break
  if t.hasLooseBVars && t.getAppFn.isBVar then return none
  t.consumeMData.getAppFn.constName?

/-- Syntax and parser declarations (`List.«term_<+:_»`, `tacticSizeOf_list_dec`)
and instances by their generated names: not for typing. -/
def isNotation (n : Name) (ty : Expr) : Bool :=
  ty.isConstOf ``Lean.ParserDescr || ty.isConstOf ``Lean.TrailingParserDescr ||
  ty.isConstOf ``Lean.Parser.Parser || ty.isConstOf ``Lean.Parser.TrailingParser ||
  ty.isConstOf ``Lean.Macro || ty.isConstOf ``Lean.Elab.Term.TermElab ||
  match n with
  | .str _ s => s.startsWith "inst" && s.length > 4 && s.toList[4]!.isUpper
  | _ => false

def kindOf (env : Environment) (n : Name) : ConstantInfo → String
  | .thmInfo _ => "theorem"
  | .ctorInfo _ => "constructor"
  | .inductInfo _ =>
    if isClass env n then "class" else if isStructure env n then "structure" else "type"
  | .axiomInfo _ => "axiom"
  | _ => if isClass env n then "class" else "def"

unsafe def main (args : List String) : IO Unit := do
  let [declsPath, modsPath] := args | throw (IO.userError "usage: extract <decls.jsonl> <modules.jsonl>")
  initSearchPath (← findSysroot)
  enableInitializersExecution
  let env ← importModules #[{ module := `Init }, { module := `Std }] {} (loadExts := true)
  let ctx : Core.Context := { fileName := "<extract>", fileMap := default, maxHeartbeats := 0 }
  let instances := (instanceExtension.getState env).instanceNames
  let decls ← IO.FS.Handle.mk declsPath .write
  let mut count := 0
  let mut written : Std.HashMap Name Json := {}
  for (name, ci) in env.constants.toList do
    let some idx := env.getModuleIdxFor? name | continue
    let mod := env.header.moduleNames[idx.toNat]!
    unless mod.getRoot == `Init || mod.getRoot == `Std do continue
    if ci.isUnsafe || isAuxiliary env name || instances.contains name then continue
    if isNotation name ci.type then continue
    if Linter.isDeprecated env name then continue
    let doc ← findDocString? env name
    let sig ← try
        let (f, _) ← (PrettyPrinter.ppSignature name).run'.toIO ctx { env }
        pure (toString f.fmt)
      catch _ => pure ""
    let obj := Json.mkObj [
      ("name", name.toString), ("module", mod.toString),
      ("kind", kindOf env name ci), ("signature", sig), ("doc", doc.getD ""),
      ("method", isMethod name ci.type),
      ("returns", ((resultHead ci.type).map toString).getD ""), ("protected", isProtected env name)]
    decls.putStrLn obj.compress
    written := written.insert name obj
    count := count + 1
  -- `export Option (some none)` makes `some` a name for `Option.some`.
  for (alias, targets) in (getAliasState env).toList do
    let [target] := targets | continue
    let some obj := written[target]? | continue
    if isAuxiliary env alias then continue
    decls.putStrLn (obj.setObjVal! "name" alias.toString |>.setObjVal! "target" target.toString).compress
    count := count + 1
  let mods ← IO.FS.Handle.mk modsPath .write
  for i in [0:env.header.moduleNames.size] do
    let m := env.header.moduleNames[i]!
    let imports := env.header.moduleData[i]!.imports.map fun im => Json.str im.module.toString
    mods.putStrLn (Json.mkObj [("module", m.toString), ("imports", Json.arr imports)]).compress
  IO.println s!"{count} declarations"
