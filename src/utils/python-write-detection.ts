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
const MAX_PATH_LENGTH = 300
const UNKNOWN = "…"

type Names = Map<string, string[]>

function addName(names: Names, name: string, expression: string): void {
  names.set(name, [...(names.get(name) ?? []), expression])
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

class PythonPaths {
  constructor(
    private readonly names: Names,
    private readonly args: string[]
  ) {}

  /** Every string that an expression may hold. */
  strings(expression: string, seen: ReadonlySet<string> = new Set()): string[] {
    if (RENAMES_RE.test(expression)) return []
    const parts = [...expression.matchAll(TOKEN_RE)]
      .map((token) => this.tokenStrings(token, seen))
      .filter((values) => values.length > 0)
    // `root / "docs" / name` and `os.path.join(root, name)` build one path from several parts.
    const joins = /["'\w)]\s*\/\s*["'\w(]|\bjoin\(/.test(
      expression.replace(/"[^"]*"|'[^']*'/g, '""')
    )
    return (joins ? joinParts(parts) : parts.flat()).slice(0, MAX_CANDIDATES)
  }

  private tokenStrings(token: RegExpMatchArray, seen: ReadonlySet<string>): string[] {
    const [, double, single, argument, name] = token
    const literal = double ?? single
    if (literal !== undefined) return [literal.replace(/\{[^{}]*\}/g, UNKNOWN)]
    if (argument) return this.args
    if (!name || seen.has(name)) return []
    const values = this.names.get(name) ?? []
    return values.flatMap((value) => this.strings(value, new Set([...seen, name])))
  }
}

function joinParts(parts: string[][]): string[] {
  const [first = [], ...rest] = parts
  return rest.reduce(
    (paths, names) =>
      paths
        .flatMap((path) => names.map((name) => (name.startsWith("/") ? name : `${path}/${name}`)))
        .slice(0, MAX_CANDIDATES),
    first
  )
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
  const paths = new PythonPaths(collectNames(script), args)
  return calls.map(({ api, expression }) => ({
    api,
    targets: [...new Set(paths.strings(expression).filter(canBePath))],
  }))
}
