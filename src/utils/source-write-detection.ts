/**
 * Find the files that a script writes through Node, Bun or Deno.
 *
 * Agents rarely write `Bun.write("src/a.ts", ...)`. The path is usually a constant, a loop
 * variable or a helper's parameter, so this parses the script and works out which paths each
 * write call can receive. Parts it cannot work out become `…`: `join(root, "src/a.ts")` is
 * reported as `…/src/a.ts` when `root` is unknown.
 *
 * Paths can also live in another module. A patch tool that runs
 * `import(process.argv[2])` gets its paths from an edit list, so modules are read too.
 */

import { dirname, normalize, resolve } from "node:path"
import type TS from "typescript"

export interface FileWrite {
  /** The call that writes the file, e.g. `Bun.write`. */
  api: string
  /** Paths the call can receive. Empty when nothing about the path is known. */
  targets: string[]
}

export interface SourceWrite {
  api: string
  target: string
}

export interface ScriptContext {
  /** Where the script lives. Sets `import.meta.dir` and whether JSX is parsed. */
  path?: string
  /** Arguments passed to the script, which can name the files it writes. */
  args?: string[]
  /** Folder the script runs in, which is what `process.cwd()` returns. */
  cwd?: string
  /** Reads a module that the script loads. Reads from disk by default. */
  readModule?: (path: string) => Promise<string>
}

/** What an expression may hold. Several candidates are possible, so values travel in arrays. */
type Value =
  | { kind: "text"; text: string }
  | { kind: "list"; items: Value[][] }
  | { kind: "record"; fields: Map<string, Value[]> }

type Source = () => Value[]

interface WriteTarget {
  api: string
  path: TS.Expression
  /** The path comes from the object, as in `Bun.file(path).write(...)`. */
  onReceiver?: boolean
}

/** js, jsx, mjs, cjs, ts, tsx, mts and cts. */
const SOURCE_EXT = "(?:[jt]sx?|[cm][jt]s)"
const SOURCE_PATH_RE = new RegExp(
  String.raw`\.(?:${SOURCE_EXT}|\{[^{}]*\b${SOURCE_EXT}\b[^{}]*\})$`
)
const SOURCE_SUFFIX_RE = new RegExp(String.raw`\.${SOURCE_EXT}\b`)
/** Cheap check that keeps the parser out of almost every script. */
const WRITE_CALL_RE =
  /\b(?:writeFile|appendFile|writeTextFile)(?:Sync)?\b|\bcreateWriteStream\b|\bwrite(?:r?\s*\(|\s+as\b)/
const MODULE_PATH_RE = new RegExp(String.raw`\.${SOURCE_EXT}$`)
const MAX_SCRIPT_LENGTH = 512 * 1024
const MAX_CANDIDATES = 64
const MAX_MODULES = 16
const TEMP_FOLDER = "/tmp/script"
const UNKNOWN = "…"

const FS_WRITES = new Set([
  // How `import { write } from "bun"` is recorded.
  "Bun.write",
  "writeFile",
  "writeFileSync",
  "appendFile",
  "appendFileSync",
  "createWriteStream",
])
const DENO_WRITES = new Set(["writeFile", "writeFileSync", "writeTextFile", "writeTextFileSync"])
const TEMP_FOLDER_CALLS = new Set([
  "tmpdir",
  "mkdtemp",
  "mkdtempSync",
  "makeTempDir",
  "makeTempDirSync",
])
/** Calls whose result still names the file given as their first argument. */
const FIRST_ARGUMENT_CALLS = new Set([
  "file",
  "normalize",
  "realpath",
  "realpathSync",
  "fileURLToPath",
  "pathToFileURL",
  "String",
])
const GLOB_CALLS = new Set(["glob", "globSync", "fg"])
/** Calls that keep the receiver's paths, though perhaps fewer or in another order. */
const RECEIVER_CALLS = new Set([
  "concat",
  "flat",
  "reverse",
  "sort",
  "toReversed",
  "toSorted",
  "toString",
  "trim",
])
const ITERATION_CALLS = new Set(["forEach", "map", "flatMap", "filter", "some", "every"])
const ARGV_OWNERS = new Set(["process", "Bun"])

const text = (value: string): Value => ({ kind: "text", text: value })

function texts(values: Value[]): string[] {
  return values.flatMap((value) => (value.kind === "text" ? [value.text] : []))
}

function items(values: Value[]): Value[] {
  return values.flatMap((value) => (value.kind === "list" ? value.items.flat() : []))
}

function field(values: Value[], name: string): Value[] {
  return values.flatMap((value) => (value.kind === "record" ? (value.fields.get(name) ?? []) : []))
}

function itemAt(values: Value[], index: number): Value[] {
  return values.flatMap((value) => (value.kind === "list" ? (value.items[index] ?? []) : []))
}

/** Every combination of the parts, with unknown parts marked. */
function combine(parts: Value[][], separator = ""): Value[] {
  let results: string[] = [""]
  for (const [index, part] of parts.entries()) {
    const options = texts(part)
    if (options.length === 0) options.push(UNKNOWN)
    const glue = index === 0 ? "" : separator
    results = results
      .flatMap((prefix) => options.map((option) => prefix + glue + option))
      .slice(0, MAX_CANDIDATES)
  }
  return results.map(text)
}

function recordEntries(values: Value[], pick: (key: string, value: Value[]) => Value[]): Value[] {
  return values.flatMap((value): Value[] =>
    value.kind === "record"
      ? [{ kind: "list", items: [...value.fields].map(([key, entry]) => pick(key, entry)) }]
      : []
  )
}

/** `Object.keys(files)` and `map.keys()` both yield the first half of each entry. */
function entryValues(method: string, receiver: Value[], argument: Value[]): Value[] {
  const isRecord = argument.some((value) => value.kind === "record")
  if (method === "entries") {
    if (!isRecord) return receiver
    return recordEntries(argument, (key, value) => [{ kind: "list", items: [[text(key)], value] }])
  }
  if (isRecord) {
    return recordEntries(argument, (key, value) => (method === "keys" ? [text(key)] : value))
  }
  return [{ kind: "list", items: [itemAt(items(receiver), method === "keys" ? 0 : 1)] }]
}

/** Keep the unknown start of a path: `normalize("…/../a.ts")` would otherwise drop it. */
function tidy(path: string): string {
  return path.startsWith(UNKNOWN) ? path : normalize(path)
}

/** The modules a script loads. Unread ones are listed in `missing` for the next pass. */
class ScriptModules {
  readonly missing = new Set<string>()
  private readonly opened = new Map<string, ScriptPaths>()

  constructor(
    private readonly ts: typeof TS,
    private readonly files: ReadonlyMap<string, string>,
    private readonly context: ScriptContext
  ) {}

  open(path: string, script: string): ScriptPaths {
    const source = this.ts.createSourceFile(path, script, this.ts.ScriptTarget.Latest, true)
    return new ScriptPaths(this.ts, source, { ...this.context, path }, this)
  }

  exports(path: string): Value[] {
    const script = this.files.get(path)
    if (script === undefined) {
      this.missing.add(path)
      return []
    }
    const module = this.opened.get(path) ?? this.open(path, script)
    this.opened.set(path, module)
    return module.exports()
  }
}

class ScriptPaths {
  private readonly scriptPath: string
  private readonly exportSources = new Map<string, Source>()
  private exported: Value[] | undefined
  /** Declared names by enclosing scope, so equal names in two functions stay separate. */
  private readonly bindings = new Map<TS.Node, Map<string, Source[]>>()
  /** Later assignments and `push`, `add` or `set` calls. */
  private readonly additions = new Map<string, Source[]>()
  private readonly calls = new Map<string, TS.CallExpression[]>()
  private readonly returns = new Map<string, TS.Expression[]>()
  private readonly importedNames = new Map<string, string>()
  private readonly known = new Map<TS.Node, Value[]>()
  private readonly writeCalls: TS.CallExpression[] = []

  constructor(
    private readonly ts: typeof TS,
    source: TS.SourceFile,
    private readonly context: ScriptContext,
    private readonly modules: ScriptModules
  ) {
    this.scriptPath = context.path ?? source.fileName
    this.collect(source)
  }

  exports(): Value[] {
    if (this.exported) return this.exported
    // Modules that import each other stop here instead of looping.
    this.exported = []
    const fields = new Map([...this.exportSources].map(([name, source]) => [name, source()]))
    this.exported = [{ kind: "record", fields }]
    return this.exported
  }

  fileWrites(): FileWrite[] {
    return this.writeCalls.flatMap((call) => {
      const write = this.writeTarget(call)
      if (!write) return []
      const targets = texts(this.evaluate(write.path)).map(tidy)
      // `.write()` also exists on streams and responses, so an unknown receiver is no evidence.
      if (targets.length === 0 && write.onReceiver) return []
      return [{ api: write.api, targets }]
    })
  }

  private get scriptFolder(): Value {
    return text(dirname(this.scriptPath))
  }

  // ── Collecting declarations and calls ──────────────────────────────────────

  private collect(node: TS.Node): void {
    const { ts } = this
    if (ts.isVariableDeclaration(node)) this.collectVariable(node)
    else if (ts.isBinaryExpression(node)) this.collectAssignment(node)
    else if (ts.isImportDeclaration(node)) this.collectImport(node)
    else if (ts.isExportAssignment(node)) {
      this.exportSources.set("default", () => this.evaluate(node.expression))
    } else if (ts.isExportSpecifier(node)) this.collectExport(node)
    else if (ts.isCallExpression(node)) this.collectCall(node)
    else if (ts.isReturnStatement(node)) this.collectReturn(node)
    else if (this.isFunction(node)) this.collectFunction(node)
    ts.forEachChild(node, (child) => this.collect(child))
  }

  private collectImport(node: TS.ImportDeclaration): void {
    const { ts } = this
    const { importClause, moduleSpecifier } = node
    if (!importClause || !ts.isStringLiteral(moduleSpecifier)) return
    const from = moduleSpecifier.text
    const load = () => this.moduleValues(from)
    if (importClause.name) this.bind(importClause.name, () => field(load(), "default"))
    const names = importClause.namedBindings
    if (!names) return
    if (ts.isNamespaceImport(names)) this.bind(names.name, load)
    else this.collectNamedImports(names, from, load)
  }

  private collectNamedImports(names: TS.NamedImports, from: string, load: Source): void {
    for (const { name, propertyName } of names.elements) {
      const imported = (propertyName ?? name).text
      this.importedNames.set(name.text, from === "bun" ? `Bun.${imported}` : imported)
      if (/^[./]/.test(from)) this.bind(name, () => field(load(), imported))
    }
  }

  private collectExport(node: TS.ExportSpecifier): void {
    const local = node.propertyName ?? node.name
    if (node.parent.parent.moduleSpecifier || !this.ts.isIdentifier(local)) return
    this.exportSources.set(node.name.text, () => this.identifierValues(local))
  }

  private isFunction(
    node: TS.Node
  ): node is TS.FunctionDeclaration | TS.ArrowFunction | TS.FunctionExpression {
    const { ts } = this
    return (
      ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)
    )
  }

  private collectVariable(node: TS.VariableDeclaration): void {
    const { ts } = this
    const { name, initializer } = node
    const statement = node.parent.parent
    if (ts.isForOfStatement(statement)) {
      this.bind(name, () => items(this.evaluate(statement.expression)))
    } else if (initializer) {
      this.bind(name, () => this.evaluate(initializer))
    }
    const exported =
      ts.isVariableStatement(statement) &&
      statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
    if (exported && ts.isIdentifier(name)) {
      this.exportSources.set(name.text, () => this.identifierValues(name))
    }
  }

  private collectAssignment(node: TS.BinaryExpression): void {
    if (node.operatorToken.kind !== this.ts.SyntaxKind.EqualsToken) return
    const source = () => this.evaluate(node.right)
    if (this.ts.isIdentifier(node.left)) this.append(this.additions, node.left.text, source)
    else if (node.left.getText() === "module.exports") this.exportSources.set("default", source)
  }

  private collectCall(node: TS.CallExpression): void {
    const { ts } = this
    this.writeCalls.push(node)
    if (ts.isIdentifier(node.expression)) {
      this.append(this.calls, node.expression.text, node)
      return
    }
    if (!ts.isPropertyAccessExpression(node.expression)) return
    const { expression: owner, name } = node.expression
    if (!ts.isIdentifier(owner)) return
    if (name.text === "push" || name.text === "add") {
      this.append(this.additions, owner.text, () => [
        { kind: "list", items: node.arguments.map((argument) => this.evaluate(argument)) },
      ])
    } else if (name.text === "set") {
      this.append(this.additions, owner.text, () => {
        const entry = node.arguments.map((argument) => this.evaluate(argument))
        return [{ kind: "list", items: [[{ kind: "list", items: entry }]] }]
      })
    }
  }

  private collectReturn(node: TS.ReturnStatement): void {
    if (!node.expression) return
    let owner: TS.Node = node.parent
    while (owner.parent && !this.isFunction(owner)) owner = owner.parent
    const name = this.functionName(owner)
    if (name) this.append(this.returns, name, node.expression)
  }

  private collectFunction(
    node: TS.FunctionDeclaration | TS.ArrowFunction | TS.FunctionExpression
  ): void {
    const name = this.functionName(node)
    if (name && node.body && !this.ts.isBlock(node.body)) {
      this.append(this.returns, name, node.body)
    }
    for (const [index, parameter] of node.parameters.entries()) {
      const { initializer } = parameter
      if (initializer) this.bind(parameter.name, () => this.evaluate(initializer))
      this.bind(parameter.name, () => this.argumentValues(node, name, index))
    }
  }

  private functionName(node: TS.Node): string | undefined {
    const { ts } = this
    if (ts.isFunctionDeclaration(node)) return node.name?.text
    const declaration = node.parent
    if (!declaration || !ts.isVariableDeclaration(declaration)) return undefined
    return ts.isIdentifier(declaration.name) ? declaration.name.text : undefined
  }

  /** What callers pass to a parameter: named helpers, or a callback given to `forEach`. */
  private argumentValues(node: TS.Node, name: string | undefined, index: number): Value[] {
    if (name) {
      return (this.calls.get(name) ?? []).flatMap((call) => {
        const argument = call.arguments[index]
        return argument ? this.evaluate(argument) : []
      })
    }
    const call = node.parent
    if (index !== 0 || !this.ts.isCallExpression(call)) return []
    if (!this.ts.isPropertyAccessExpression(call.expression)) return []
    if (!ITERATION_CALLS.has(call.expression.name.text)) return []
    return items(this.evaluate(call.expression.expression))
  }

  private append<T>(map: Map<string, T[]>, key: string, value: T): void {
    const existing = map.get(key)
    if (existing) existing.push(value)
    else map.set(key, [value])
  }

  private isScope(node: TS.Node): boolean {
    const { ts } = this
    return (
      ts.isFunctionLike(node) ||
      ts.isBlock(node) ||
      ts.isSourceFile(node) ||
      ts.isForOfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node)
    )
  }

  private bind(name: TS.BindingName, source: Source): void {
    const { ts } = this
    if (ts.isIdentifier(name)) {
      let scope: TS.Node = name
      while (scope.parent && !this.isScope(scope)) scope = scope.parent
      const names = this.bindings.get(scope) ?? new Map<string, Source[]>()
      this.bindings.set(scope, names)
      this.append(names, name.text, source)
      return
    }
    for (const [index, element] of name.elements.entries()) {
      if (!ts.isBindingElement(element)) continue
      if (ts.isArrayBindingPattern(name)) {
        this.bind(element.name, () => itemAt(source(), index))
        continue
      }
      const key = element.propertyName ?? element.name
      if (ts.isIdentifier(key)) this.bind(element.name, () => field(source(), key.text))
    }
  }

  // ── Recognizing writes ─────────────────────────────────────────────────────

  private writeTarget(call: TS.CallExpression): WriteTarget | null {
    const { ts } = this
    const callee = call.expression
    const path = call.arguments[0]
    if (ts.isPropertyAccessExpression(callee)) return this.methodWriteTarget(callee, path)
    if (!path || !ts.isIdentifier(callee)) return null
    const name = this.importedNames.get(callee.text) ?? callee.text
    return FS_WRITES.has(name) ? { api: name, path } : null
  }

  private methodWriteTarget(
    callee: TS.PropertyAccessExpression,
    path: TS.Expression | undefined
  ): WriteTarget | null {
    const owner = this.ts.isIdentifier(callee.expression) ? callee.expression.text : ""
    const method = callee.name.text
    if (method === "writer" || (method === "write" && owner !== "Bun")) {
      return { api: `Bun.file().${method}`, path: callee.expression, onReceiver: true }
    }
    if (!path) return null
    if (method === "write") return { api: "Bun.write", path }
    if (owner === "Deno") return DENO_WRITES.has(method) ? { api: `Deno.${method}`, path } : null
    return FS_WRITES.has(method) ? { api: method, path } : null
  }

  // ── Working out values ─────────────────────────────────────────────────────

  private evaluate(node: TS.Expression): Value[] {
    const known = this.known.get(node)
    if (known) return known
    // Recursive helpers and self-referencing variables stop here instead of looping.
    this.known.set(node, [])
    const values = this.evaluateNode(node).slice(0, MAX_CANDIDATES)
    this.known.set(node, values)
    return values
  }

  private evaluateNode(node: TS.Expression): Value[] {
    const { ts } = this
    if (ts.isStringLiteralLike(node)) return [text(node.text)]
    if (ts.isIdentifier(node)) return this.identifierValues(node)
    if (ts.isTemplateExpression(node)) return this.templateValues(node)
    if (ts.isBinaryExpression(node)) return this.binaryValues(node)
    if (ts.isConditionalExpression(node)) {
      return [...this.evaluate(node.whenTrue), ...this.evaluate(node.whenFalse)]
    }
    if (ts.isCallExpression(node)) return this.callValues(node)
    return this.structureValues(node)
  }

  private structureValues(node: TS.Expression): Value[] {
    const { ts } = this
    if (ts.isArrayLiteralExpression(node)) return this.arrayValues(node)
    if (ts.isObjectLiteralExpression(node)) return this.objectValues(node)
    if (ts.isPropertyAccessExpression(node)) return this.propertyValues(node)
    if (ts.isElementAccessExpression(node)) return this.elementValues(node)
    if (ts.isNewExpression(node)) return this.constructedValues(node)
    return this.isWrapper(node) ? this.evaluate(node.expression) : []
  }

  /** `await x`, `(x)`, `x as T`, `x satisfies T` and `x!` all hold the value of `x`. */
  private isWrapper(node: TS.Expression): node is TS.ParenthesizedExpression {
    const { ts } = this
    return (
      ts.isAwaitExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node)
    )
  }

  /** `new Map(entries)`, `new Bun.Glob(pattern)` or `new URL("../a.ts", import.meta.url)`. */
  private constructedValues(node: TS.NewExpression): Value[] {
    const [first, base] = node.arguments ?? []
    if (!first) return []
    if (!base || node.expression.getText() !== "URL") return this.evaluate(first)
    const folders = texts(this.evaluate(base)).map((path) => text(dirname(path)))
    return this.resolved([folders, this.evaluate(first)])
  }

  /** What a module exports, by the path given to `import`, `import()` or `require`. */
  private moduleValues(specifier: string): Value[] {
    const path = specifier.replace(/^file:\/\//, "").replace(/\?.*$/, "")
    const isFile = /^\.{0,2}\//.test(path) && MODULE_PATH_RE.test(path) && !path.includes(UNKNOWN)
    return isFile ? this.modules.exports(resolve(dirname(this.scriptPath), path)) : []
  }

  /** Join parts as `path.resolve` does: a later absolute part replaces the earlier ones. */
  private resolved(parts: Value[][]): Value[] {
    return texts(combine(parts, "\n")).map((joined) => {
      const names = joined.split("\n")
      const start = names.findLastIndex((name) => name.startsWith("/"))
      return text(names.slice(Math.max(start, 0)).join("/"))
    })
  }

  private identifierValues(node: TS.Identifier): Value[] {
    const name = node.text
    if (name === "__dirname") return [this.scriptFolder]
    if (name === "__filename") return [text(this.scriptPath)]
    let scope: TS.Node | undefined = node
    while (scope && !this.bindings.get(scope)?.has(name)) scope = scope.parent
    const declared = (scope && this.bindings.get(scope)?.get(name)) ?? []
    return [...declared, ...(this.additions.get(name) ?? [])].flatMap((source) => source())
  }

  private templateValues(node: TS.TemplateExpression): Value[] {
    const spans = node.templateSpans.flatMap((span) => [
      this.evaluate(span.expression),
      [text(span.literal.text)],
    ])
    return combine([[text(node.head.text)], ...spans])
  }

  private binaryValues(node: TS.BinaryExpression): Value[] {
    const { SyntaxKind } = this.ts
    const operator = node.operatorToken.kind
    const sides = [this.evaluate(node.left), this.evaluate(node.right)]
    if (operator === SyntaxKind.PlusToken) return combine(sides)
    if (operator === SyntaxKind.BarBarToken || operator === SyntaxKind.QuestionQuestionToken) {
      return sides.flat()
    }
    return []
  }

  private arrayValues(node: TS.ArrayLiteralExpression): Value[] {
    const entries = node.elements.flatMap((element) =>
      this.ts.isSpreadElement(element)
        ? items(this.evaluate(element.expression)).map((value) => [value])
        : [this.evaluate(element)]
    )
    return [{ kind: "list", items: entries }]
  }

  private objectValues(node: TS.ObjectLiteralExpression): Value[] {
    const { ts } = this
    const fields = new Map<string, Value[]>()
    for (const property of node.properties) {
      if (ts.isShorthandPropertyAssignment(property)) {
        fields.set(property.name.text, this.identifierValues(property.name))
      } else if (ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name)) {
        fields.set(property.name.text, this.evaluate(property.initializer))
      }
    }
    return [{ kind: "record", fields }]
  }

  private propertyValues(node: TS.PropertyAccessExpression): Value[] {
    const { ts } = this
    const name = node.name.text
    if (ts.isMetaProperty(node.expression)) return this.importMetaValues(name)
    const owner = ts.isIdentifier(node.expression) ? node.expression.text : ""
    const args = this.argumentsOf(owner, name)
    if (args) return args
    const values = this.evaluate(node.expression)
    // `pathToFileURL(path).href` and `new URL(...).pathname` still name the file.
    if (name === "href" || name === "pathname") return values
    return field(values, name)
  }

  private importMetaValues(name: string): Value[] {
    if (name === "dir" || name === "dirname") return [this.scriptFolder]
    return ["url", "path", "filename"].includes(name) ? [text(this.scriptPath)] : []
  }

  /** `process.argv` and `Bun.argv` start with the runtime and the script. `Deno.args` does not. */
  private argumentsOf(owner: string, name: string): Value[] | null {
    const args = (this.context.args ?? []).map((arg) => [text(arg)])
    if (name === "args" && owner === "Deno") return [{ kind: "list", items: args }]
    if (name !== "argv" || !ARGV_OWNERS.has(owner)) return null
    return [{ kind: "list", items: [[], [], ...args] }]
  }

  private elementValues(node: TS.ElementAccessExpression): Value[] {
    const owner = this.evaluate(node.expression)
    const index = node.argumentExpression
    if (this.ts.isNumericLiteral(index)) return itemAt(owner, Number(index.text))
    // An index that varies, such as `files[i]`, can reach every entry.
    return [...texts(this.evaluate(index)).flatMap((key) => field(owner, key)), ...items(owner)]
  }

  private callValues(node: TS.CallExpression): Value[] {
    const { ts } = this
    const callee = node.expression
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return this.loadedValues(node)
    if (ts.isIdentifier(callee)) {
      const own = this.returns.get(callee.text)
      if (own) return own.flatMap((expression) => this.evaluate(expression))
      if (callee.text === "require") {
        const loaded = this.loadedValues(node)
        return [...field(loaded, "default"), ...loaded]
      }
      const name = this.importedNames.get(callee.text) ?? callee.text
      return this.pathCallValues(name.replace(/^Bun\./, ""), node)
    }
    if (!ts.isPropertyAccessExpression(callee)) return []
    const receiver = this.evaluate(callee.expression)
    return this.methodValues(callee.name.text, receiver, node)
  }

  private loadedValues(node: TS.CallExpression): Value[] {
    const [specifier] = node.arguments
    if (!specifier) return []
    return texts(this.evaluate(specifier)).flatMap((path) => this.moduleValues(path))
  }

  private pathCallValues(name: string, node: TS.CallExpression): Value[] {
    const first = node.arguments[0]
    if (TEMP_FOLDER_CALLS.has(name)) return [text(TEMP_FOLDER)]
    const folder = text(this.context.cwd ?? UNKNOWN)
    if (name === "cwd") return [folder]
    const parts = node.arguments.map((argument) => this.evaluate(argument))
    if (name === "join") return combine(parts, "/")
    if (name === "resolve") return this.resolved([[folder], ...parts])
    if (!first) return []
    if (name === "dirname") return texts(this.evaluate(first)).map((path) => text(dirname(path)))
    if (FIRST_ARGUMENT_CALLS.has(name)) return this.evaluate(first)
    if (!GLOB_CALLS.has(name)) return []
    const patterns = this.evaluate(first)
    return [{ kind: "list", items: [[...patterns, ...items(patterns)]] }]
  }

  private methodValues(name: string, receiver: Value[], node: TS.CallExpression): Value[] {
    if (RECEIVER_CALLS.has(name)) return receiver
    const first = node.arguments[0]
    const argument = first ? this.evaluate(first) : []
    const isList = receiver.some((value) => value.kind === "list")
    if (name === "join" && isList) return joinLists(receiver, argument)
    const entries = () => entryValues(name, receiver, argument)
    const scan = (): Value[] => [{ kind: "list", items: [receiver] }]
    const map = () => this.mapValues(first)
    const replace = () => this.replaceValues(receiver, node)
    const methods = new Map<string, Source>([
      ["entries", entries],
      ["keys", entries],
      ["values", entries],
      ["scan", scan],
      ["scanSync", scan],
      ["map", map],
      ["flatMap", map],
      ["replace", replace],
      ["replaceAll", replace],
      ["filter", () => this.filterValues(receiver, first)],
      ["slice", () => this.sliceValues(receiver, first)],
      ["split", () => this.splitValues(receiver, argument)],
    ])
    return methods.get(name)?.() ?? this.pathCallValues(name, node)
  }

  /** `readdirSync(dir).filter((f) => f.endsWith(".ts"))` names its files only in the filter. */
  private filterValues(receiver: Value[], callback: TS.Expression | undefined): Value[] {
    if (items(receiver).length > 0 || !callback) return receiver
    const suffix = SOURCE_SUFFIX_RE.exec(callback.getText().replaceAll("\\.", "."))?.[0]
    return suffix ? [{ kind: "list", items: [[text(`*${suffix}`)]] }] : receiver
  }

  private mapValues(callback: TS.Expression | undefined): Value[] {
    if (!callback || !this.ts.isArrowFunction(callback)) return []
    if (this.ts.isBlock(callback.body)) return []
    return [{ kind: "list", items: [this.evaluate(callback.body)] }]
  }

  private sliceValues(receiver: Value[], start: TS.Expression | undefined): Value[] {
    const from = start && this.ts.isNumericLiteral(start) ? Number(start.text) : 0
    return receiver.map((value) =>
      value.kind === "list" ? { kind: "list", items: value.items.slice(from) } : value
    )
  }

  private splitValues(receiver: Value[], separator: Value[]): Value[] {
    const [by] = texts(separator)
    if (by === undefined) return []
    return texts(receiver).map((value) => ({
      kind: "list",
      items: value.split(by).map((part) => [text(part)]),
    }))
  }

  /** `path.replace(/\.ts$/, ".json")` writes JSON, so a new extension wins over the old one. */
  private replaceValues(receiver: Value[], node: TS.CallExpression): Value[] {
    const [pattern, replacement] = node.arguments
    const [to] = replacement ? texts(this.evaluate(replacement)) : []
    if (!pattern || to === undefined) return receiver
    const [from] = texts(this.evaluate(pattern))
    if (from !== undefined)
      return texts(receiver).map((value) => text(value.replace(from, () => to)))
    return /^\.\w+$/.test(to) ? [text(to)] : receiver
  }
}

function joinLists(receiver: Value[], separator: Value[]): Value[] {
  const [by = ","] = texts(separator)
  return receiver.flatMap((value) => (value.kind === "list" ? combine(value.items, by) : []))
}

/** List every write call in a script. Returns nothing for scripts that cannot be read. */
export async function findFileWrites(
  script: string,
  context: ScriptContext = {}
): Promise<FileWrite[]> {
  if (script.length > MAX_SCRIPT_LENGTH || !WRITE_CALL_RE.test(script)) return []
  // Loaded on demand: most hook runs never reach a script that writes files.
  const { default: ts } = await import("typescript")
  const files = new Map<string, string>()
  const read = async (path: string) => files.set(path, await readModuleText(path, context))
  try {
    for (;;) {
      const modules = new ScriptModules(ts, files, context)
      const writes = modules.open(context.path ?? `${UNKNOWN}/script.ts`, script).fileWrites()
      const missing = [...modules.missing].slice(0, MAX_MODULES - files.size)
      if (missing.length === 0) return writes
      await Promise.all(missing.map(read))
    }
  } catch {
    return []
  }
}

/** An unreadable module exports nothing, so the paths it would supply stay unknown. */
async function readModuleText(path: string, context: ScriptContext): Promise<string> {
  try {
    const content = await (context.readModule?.(path) ?? Bun.file(path).text())
    return content.length > MAX_SCRIPT_LENGTH ? "" : content
  } catch {
    return ""
  }
}

/** List the JS/TS files a script writes. Other file types and unknown paths are left out. */
export async function findSourceWrites(
  script: string,
  context: ScriptContext = {}
): Promise<SourceWrite[]> {
  const found = new Map<string, SourceWrite>()
  for (const { api, targets } of await findFileWrites(script, context)) {
    for (const target of targets) {
      if (SOURCE_PATH_RE.test(target)) found.set(`${api}\n${target}`, { api, target })
    }
  }
  return [...found.values()]
}
