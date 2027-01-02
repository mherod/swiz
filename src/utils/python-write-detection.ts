/**
 * Find the files that a Python script writes.
 *
 * Agents usually write `p = "README.md"` and later `open(p, "w")`, or loop over a list of paths.
 * This follows names back to the strings they can hold. It does not run or fully parse Python, so
 * a path that comes from anywhere else is left out.
 */

import type { FileWrite } from "./source-write-detection.ts"

/** Text inside brackets, with one more level of brackets allowed. */
const INSIDE = String.raw`(?:[^()\n]|\([^()\n]*\))*`
/** `path`, `Path("a.md")` or `(root / "a.md")`. */
const OBJECT = String.raw`(?<![\w.])((?:[\w.]*\(${INSIDE}\)|[\w.]+))`
const WRITE_MODE = String.raw`(?:mode\s*=\s*)?["'](?:[wax]|r[bt]?\+)`

/** Each pattern captures the expression that names the written file. */
const WRITES: ReadonlyArray<{ api: string; re: RegExp }> = [
  {
    api: "open",
    re: new RegExp(
      String.raw`(?<![\w.])(?:io\.)?open\(\s*((?:[^(),\n]|\(${INSIDE}\))+),\s*${WRITE_MODE}`,
      "g"
    ),
  },
  { api: "Path.open", re: new RegExp(String.raw`${OBJECT}\.open\(\s*${WRITE_MODE}`, "g") },
  { api: "Path.write", re: new RegExp(String.raw`${OBJECT}\.write_(?:text|bytes)\(`, "g") },
  { api: "fileinput", re: /\bfileinput\.input\(([^()\n]*)\binplace\s*=\s*True/g },
  {
    api: "replace",
    re: new RegExp(
      String.raw`\b(?:shutil\.(?:copy\w*|move)|os\.(?:rename|replace))\([^,\n]+,\s*(${INSIDE})\)`,
      "g"
    ),
  },
]

/** The right side of an assignment, or what a loop goes through. Lists may cover several lines. */
const ASSIGNMENT_RE =
  /^[ \t]*(\w+)[ \t]*(?::[^=\n]+)?=(?!=)[ \t]*(\[[^\]]*\]|\{[^}]*\}|\([^)]*\)[^\n]*|[^\n]+)/gm
const LOOP_RE = /\bfor[ \t]+([\w \t,()]+?)[ \t]+in[ \t]+(\[[^\]]*\]|\([^)]*\)|[^\n]+?)[ \t]*:/g
const FUNCTION_RE = /\bdef[ \t]+(\w+)\(([^)]*)\)/g
/** A string, a script argument or a name. Names after a dot are attributes, so they are left out. */
const TOKEN_RE = /"([^"\\\n]*)"|'([^'\\\n]*)'|(\bsys\.argv\b(?:\[\d+\])?)|(?<![\w.])([A-Za-z_]\w*)/g
/** These give the file another name, so the strings no longer say where it is. */
const RENAMES_RE = /\.(?:with_\w+|replace|stem)\b/

const MAX_SCRIPT_LENGTH = 256 * 1024
const MAX_CANDIDATES = 64
const MAX_CYCLE_REVISITS = 64
const MAX_PATH_LENGTH = 300
const UNKNOWN = "…"

type Names = Map<string, Set<string>>

function addName(names: Names, name: string, expression: string): void {
  const existing = names.get(name)
  if (existing) existing.add(expression)
  else names.set(name, new Set([expression]))
}

/** `def edit(path, old, new)` gets its path from calls such as `edit("README.md", …)`. */
function addParameters(script: string, names: Names): void {
  for (const [, name, parameters = ""] of script.matchAll(FUNCTION_RE)) {
    const calls = script.matchAll(new RegExp(String.raw`(?<!def )\b${name}\(([^()]{1,500})`, "g"))
    const given = [...calls].map(([, text = ""]) => text)
    for (const parameter of parameters.split(",")) {
      const [word] = /\w+/.exec(parameter) ?? []
      if (word) for (const text of given) addName(names, word, text)
    }
  }
}

function collectNames(script: string): Names {
  const names: Names = new Map()
  for (const [, name, value] of script.matchAll(ASSIGNMENT_RE)) addName(names, name!, value!)
  for (const [, loop, value] of script.matchAll(LOOP_RE)) {
    for (const [name] of loop!.matchAll(/\w+/g)) addName(names, name, value!)
  }
  addParameters(script, names)
  return names
}

/** Cap distinct alternatives as we collect them, before expanding another name or path part. */
function candidates(groups: Iterable<string[]>): string[] {
  const result = new Set<string>()
  for (const group of groups) {
    for (const value of group) {
      result.add(value)
      if (result.size === MAX_CANDIDATES) return [...result]
    }
  }
  return [...result]
}

function* references(expressions: Set<string>): Generator<string> {
  for (const expression of expressions) {
    if (RENAMES_RE.test(expression)) continue
    for (const token of expression.matchAll(TOKEN_RE)) {
      const [, , , , name] = token
      if (name) yield name
    }
  }
}

interface Binding {
  name: string
  expressions: Set<string>
  dependencies: SetIterator<string>
  inputs: Map<string, string[]>
  cyclic: boolean
}

function binding(name: string, expressions: Set<string>): Binding {
  return {
    name,
    expressions,
    dependencies: new Set(references(expressions)).values(),
    inputs: new Map(),
    cyclic: false,
  }
}

type Lookup = (name: string) => string[] | undefined

class PythonPaths {
  // Acyclic results are valid everywhere. For cycles, keep the answer at a
  // write site separate from answers that skipped a reference to an ancestor.
  private readonly resolved = new Map<string, string[]>()
  private readonly roots = new Map<string, string[]>()
  private readonly partial = new Map<string, string[]>()
  private remainingRevisits = MAX_CYCLE_REVISITS

  constructor(
    private readonly names: Names,
    private readonly args: string[]
  ) {}

  /**
   * Resolve shared names once, dependencies first. Walking every path to the
   * same name takes exponential time on the daemon's event loop, even with a
   * single output string. An explicit stack also handles long chains.
   */
  private resolve(root: string): string[] {
    const cached = this.resolved.get(root) ?? this.roots.get(root)
    const expressions = this.names.get(root)
    if (cached || !expressions) return cached ?? []
    const stack = [binding(root, expressions)]
    const active = new Set([root])
    for (;;) {
      const current = stack.at(-1)!
      const dependency = current.dependencies.next()
      if (!dependency.done) {
        this.visit(dependency.value, current, stack, active)
        continue
      }
      stack.pop()
      active.delete(current.name)
      const values = this.finish(current)
      const parent = stack.at(-1)
      if (!parent) {
        if (current.cyclic) this.roots.set(root, values)
        return values
      }
      parent.inputs.set(current.name, values)
      if (current.cyclic) parent.cyclic = true
    }
  }

  private visit(name: string, parent: Binding, stack: Binding[], active: Set<string>): void {
    const expressions = this.names.get(name)
    if (!expressions) return
    if (active.has(name)) {
      parent.cyclic = true
      return
    }
    const cached = this.resolved.get(name)
    if (cached) {
      parent.inputs.set(name, cached)
      return
    }
    // A cycle depends on which ancestors we skipped. Re-evaluate from a
    // different branch, but bound those extra visits across the whole script.
    const partial = this.partial.get(name)
    if (partial && this.remainingRevisits === 0) {
      parent.inputs.set(name, partial)
      parent.cyclic = true
      return
    }
    if (partial) this.remainingRevisits--
    active.add(name)
    stack.push(binding(name, expressions))
  }

  private finish({ name, expressions, inputs, cyclic }: Binding): string[] {
    const groups = expressions
      .values()
      .map((value) => this.strings(value, (key) => inputs.get(key)))
    const values = candidates(groups)
    if (cyclic) this.partial.set(name, values)
    else this.resolved.set(name, values)
    return values
  }

  /** Every string that an expression may hold. */
  strings(expression: string, lookup: Lookup = (name) => this.resolve(name)): string[] {
    if (RENAMES_RE.test(expression)) return []
    const parts = expression
      .matchAll(TOKEN_RE)
      .map((token) => this.tokenStrings(token, lookup))
      .filter((values) => values.length > 0)
    // `root / "docs" / name` and `os.path.join(root, name)` build one path from several parts.
    const joins = /["'\w)]\s*\/\s*["'\w(]|\bjoin\(/.test(
      expression.replace(/"[^"]*"|'[^']*'/g, '""')
    )
    return joins ? joinParts(parts) : candidates(parts)
  }

  private tokenStrings(token: RegExpMatchArray, lookup: Lookup): string[] {
    const [, double, single, argument, name] = token
    const literal = double ?? single
    if (literal !== undefined) return [literal.replace(/\{[^{}]*\}/g, UNKNOWN)]
    if (argument) return this.args
    return name ? (lookup(name) ?? []) : []
  }
}

function joinPath(parent: string, name: string): string {
  // Keep an overlong prefix invalid without letting repeated joins double its size.
  return name.startsWith("/") ? name : `${parent}/${name}`.slice(0, MAX_PATH_LENGTH + 1)
}

function joinParts(parts: Iterable<string[]>): string[] {
  let paths: string[] = []
  for (const names of parts) {
    if (!paths.length) paths = candidates([names])
    else {
      const joined = paths.values().map((path) => names.map((name) => joinPath(path, name)))
      paths = candidates(joined)
    }
  }
  return paths
}

/** Replacement text and file modes are strings too. Keep only what can be a path. */
function canBePath(value: string): boolean {
  return value.length <= MAX_PATH_LENGTH && /[\w*]/.test(value) && !/[\n<>|"';=]/.test(value)
}

/** List every write call in a Python script, with the paths that each call can receive. */
export function findPythonWrites(script: string, args: string[] = []): FileWrite[] {
  if (script.length > MAX_SCRIPT_LENGTH) return []
  const calls = WRITES.flatMap(({ api, re }) =>
    [...script.matchAll(re)].map(([, expression = ""]) => ({ api, expression }))
  )
  if (calls.length === 0) return []
  const paths = new PythonPaths(collectNames(script), candidates([args]))
  return calls.map(({ api, expression }) => ({
    api,
    targets: paths.strings(expression).filter(canBePath),
  }))
}
