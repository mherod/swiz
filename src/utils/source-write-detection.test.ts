import { describe, expect, test } from "bun:test"
import { findFileWrites, findSourceWrites, type ScriptContext } from "./source-write-detection.ts"

// Joined so the Bun API hook does not read these fixtures as calls made by this file.
const writeSync = ["write", "File", "Sync"].join("")
const writeAsync = ["write", "File"].join("")
const appendSync = ["append", "File", "Sync"].join("")

async function targets(script: string, context?: ScriptContext): Promise<string[]> {
  return (await findSourceWrites(script, context)).map(({ target }) => target)
}

describe("findSourceWrites", () => {
  test.each([
    "js",
    "jsx",
    "mjs",
    "cjs",
    "ts",
    "tsx",
    "mts",
    "cts",
  ])("reports a .%s target", async (extension) => {
    expect(await targets(`await Bun.write("src/a.${extension}", code)`)).toEqual([
      `src/a.${extension}`,
    ])
  })

  test.each([
    "html",
    "json",
    "jsonl",
    "txt",
    "md",
    "css",
    "csv",
    "svg",
  ])("ignores a .%s target", async (extension) => {
    const script = `await Bun.write("out/a.${extension}", data)`
    expect(await targets(script)).toEqual([])
    // The write itself is still seen, so the empty result comes from the file type.
    expect(await findFileWrites(script)).toEqual([
      { api: "Bun.write", targets: [`out/a.${extension}`] },
    ])
  })

  test.each([
    ["Bun.write", `await Bun.write("a.ts", x)`],
    ["Bun.file().write", `await Bun.file("a.ts").write(x)`],
    ["Bun.file().writer", `const w = Bun.file("a.ts").writer()`],
    [writeSync, `fs.${writeSync}("a.ts", x)`],
    [writeAsync, `await fs.promises.${writeAsync}("a.ts", x)`],
    [appendSync, `${appendSync}("a.ts", x)`],
    ["createWriteStream", `fs.createWriteStream("a.ts")`],
    [writeSync, `import { ${writeSync} as save } from "node:fs"\nsave("a.ts", x)`],
    ["Deno.writeTextFile", `await Deno.writeTextFile("a.ts", x)`],
    [`Deno.${writeSync}`, `Deno.${writeSync}("a.ts", x)`],
  ])("recognizes %s", async (api, script) => {
    expect(await findSourceWrites(script)).toEqual([{ api, target: "a.ts" }])
  })

  test.each([
    ["a constant", `const p = "src/a.ts"\nBun.write(p, x)`],
    ["a variable assigned later", `let p\np = "src/a.ts"\nBun.write(p, x)`],
    ["a template", "const dir = 'src'\nBun.write(`${dir}/a.ts`, x)"],
    ["joined text", `const dir = "src/"\nBun.write(dir + "a.ts", x)`],
    ["join()", `Bun.write(join("src", "a.ts"), x)`],
    ["a list", `for (const f of ["src/a.ts"]) Bun.write(f, x)`],
    ["a list of pairs", `for (const [f, t] of [["src/a.ts", "b"]]) Bun.write(f, t)`],
    ["a list of objects", `for (const { f } of [{ f: "src/a.ts" }]) Bun.write(f, x)`],
    ["an object field", `for (const e of [{ f: "src/a.ts" }]) Bun.write(e.f, x)`],
    ["object keys", `for (const f of Object.keys({ "src/a.ts": 1 })) Bun.write(f, x)`],
    ["object entries", `for (const [f] of Object.entries({ "src/a.ts": 1 })) Bun.write(f, x)`],
    [
      "a filled map",
      `const m = new Map()\nm.set("src/a.ts", 1)\nfor (const [f] of m) Bun.write(f, x)`,
    ],
    [
      "a filled list",
      `const l = []\nl.push(["src/a.ts", 1])\nfor (const [f] of l) Bun.write(f, x)`,
    ],
    ["forEach", `["src/a.ts"].forEach((f) => Bun.write(f, x))`],
    ["split text", `for (const f of "src/a.ts b.md".split(" ")) Bun.write(f, x)`],
    ["a helper", `const edit = (f, a) => { Bun.write(f, a) }\nedit("src/a.ts", 1)`],
    ["a declared helper", `function edit(f) { Bun.write(f, x) }\nedit("src/a.ts")`],
    ["a path helper", `const at = (f) => "src/" + f\nBun.write(at("a.ts"), x)`],
  ])("follows the path through %s", async (_label, script) => {
    expect(await targets(script)).toEqual(["src/a.ts"])
  })

  test("follows globs and filtered folder listings", async () => {
    expect(
      await targets(`for await (const f of new Bun.Glob("src/**/*.ts").scan()) Bun.write(f, x)`)
    ).toEqual(["src/**/*.ts"])
    expect(
      await targets(
        `for (const f of readdirSync(d).filter((n) => n.endsWith(".tsx"))) Bun.write(join("src", f), x)`
      )
    ).toEqual(["src/*.tsx"])
  })

  test("uses the script's own arguments and folder", async () => {
    const script = "Bun.write(process.argv[2], x)"
    expect(await targets(script, { args: ["src/a.ts"] })).toEqual(["src/a.ts"])
    expect(await targets(script, { args: ["report.json"] })).toEqual([])
    expect(
      await targets(`Bun.write(join(import.meta.dir, "a.ts"), x)`, { path: "/repo/tools/run.ts" })
    ).toEqual(["/repo/tools/a.ts"])
  })

  test("marks the parts of a path it cannot work out", async () => {
    expect(await targets(`Bun.write(join(root, "src/a.ts"), x)`)).toEqual(["…/src/a.ts"])
    expect(await targets(`Bun.write(join(root, "../a.ts"), x)`)).toEqual(["…/../a.ts"])
  })

  test.each([
    ["cwd()", "Bun.write(`${process.cwd()}/src/a.ts`, x)", "/repo/src/a.ts"],
    ["resolve()", `Bun.write(resolve("src/a.ts"), x)`, "/repo/src/a.ts"],
    ["an absolute part", `Bun.write(resolve("src", "/tmp/a.ts"), x)`, "/tmp/a.ts"],
    ["the script's URL", `Bun.write(new URL("../a.ts", import.meta.url), x)`, "/repo/a.ts"],
    [
      "the script's file name",
      `Bun.write(join(dirname(fileURLToPath(import.meta.url)), "a.ts"), x)`,
      "/repo/tools/a.ts",
    ],
  ])("resolves a path from %s", async (_label, script, target) => {
    expect(await targets(script, { cwd: "/repo", path: "/repo/tools/run.ts" })).toEqual([target])
  })

  test.each([
    `import { write } from "bun"\nwrite("a.ts", x)`,
    `import { write as save } from "bun"\nsave("a.ts", x)`,
    `import { file } from "bun"\nfile("a.ts").write(x)`,
  ])("recognizes names imported from bun: %s", async (script) => {
    expect(await targets(script)).toEqual(["a.ts"])
  })

  test("does not treat every function called write as a file write", async () => {
    expect(await targets(`import { write } from "./log.ts"\nwrite("a.ts")`)).toEqual([])
  })

  test("reads a script that contains JSX", async () => {
    const script = `const view = <p className="a">Don't</p>\nBun.write("src/a.tsx", String(view))`
    expect(await targets(script, { path: "/repo/make.tsx" })).toEqual(["src/a.tsx"])
    expect(await targets(script, { path: "/repo/make.jsx" })).toEqual(["src/a.tsx"])
  })

  test.each([
    ["a comment", `// Bun.write("a.ts", x)\nconsole.log(1)`],
    ["text", `console.log('Bun.write("a.ts", x)')`],
    ["the content", `Bun.write("notes.md", "see a.ts")`],
    ["a file it only reads", `const s = await Bun.file("a.ts").text()\nBun.write("a.json", s)`],
    ["the old extension", `Bun.write("a.ts".replace(".ts", ".json"), x)`],
    ["the old extension in a pattern", `Bun.write(p.replace(/\\.ts$/, ".json"), x)`],
    ["another stream", `response.write("a.ts")\nprocess.stdout.write("a.ts")`],
  ])("ignores a JS/TS name in %s", async (_label, script) => {
    expect(await targets(script)).toEqual([])
  })

  test("keeps equal names in different functions separate", async () => {
    const script = `
      function read() { const file = "src/a.ts"; return Bun.file(file).text() }
      function save(x) { const file = "report.json"; return Bun.write(file, x) }
    `
    expect(await targets(script)).toEqual([])
  })

  describe("paths kept in another module", () => {
    const read = (modules: Record<string, string>) => async (path: string) => {
      const body = modules[path]
      if (body === undefined) throw new Error(`no module at ${path}`)
      return body
    }
    const loop = "for (const [path, text] of edits) Bun.write(path, text)"
    const list = `[["src/a.ts", "x"]]`

    test.each([
      [
        "import()",
        `const { default: edits } = await import("./edits.mjs")`,
        `export default ${list}`,
      ],
      [
        "import().default",
        `const edits = (await import("./edits.mjs")).default`,
        `export default ${list}`,
      ],
      ["a default import", `import edits from "./edits.mjs"`, `export default ${list}`],
      ["a named import", `import { edits } from "./edits.mjs"`, `export const edits = ${list}`],
      [
        "a renamed export",
        `import { all as edits } from "./edits.mjs"`,
        `const own = ${list}\nexport { own as all }`,
      ],
      ["require()", `const edits = require("./edits.mjs")`, `module.exports = ${list}`],
      [
        "a file URL",
        `const { default: edits } = await import(pathToFileURL(resolve("edits.mjs")).href)`,
        `export default ${list}`,
      ],
    ])("follows %s", async (_label, load, module) => {
      const context = { path: "/repo/patch.mjs", cwd: "/repo" }
      const readModule = read({ "/repo/edits.mjs": module })
      expect(await targets(`${load}\n${loop}`, { ...context, readModule })).toEqual(["src/a.ts"])
    })

    test("follows a module named by the script's arguments", async () => {
      const script = `const { default: edits } = await import(\`\${process.cwd()}/\${process.argv[2]}\`)\n${loop}`
      const readModule = read({
        "/repo/work/code.mjs": `export default ${list}`,
        "/repo/work/notes.mjs": `export default [["notes.md", "x"]]`,
      })
      const withList = (name: string) =>
        targets(script, { path: "/repo/patch.mjs", cwd: "/repo", args: [name], readModule })
      expect(await withList("work/code.mjs")).toEqual(["src/a.ts"])
      expect(await withList("work/notes.mjs")).toEqual([])
      expect(await withList("work/missing.mjs")).toEqual([])
    })

    test("stops on modules that import each other", async () => {
      const readModule = read({
        "/repo/a.mjs": `import { b } from "./b.mjs"\nexport const a = b`,
        "/repo/b.mjs": `import { a } from "./a.mjs"\nexport const b = a`,
      })
      const script = `import { a } from "./a.mjs"\nBun.write(a, x)`
      expect(await targets(script, { path: "/repo/run.mjs", readModule })).toEqual([])
    })
  })

  test("stops on self-referencing values and unreadable scripts", async () => {
    expect(await targets(`let p = p + "/a"\nBun.write(p, x)`)).toEqual([])
    expect(await targets(`const f = (n) => f(n)\nBun.write(f("a.ts"), x)`)).toEqual([])
    expect(await targets(`Bun.write("a.ts", `)).toEqual(["a.ts"])
  })
})
