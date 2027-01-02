import { describe, expect, test } from "bun:test"
import { findPythonWrites } from "./python-write-detection.ts"

const targets = (script: string, args?: string[]) =>
  findPythonWrites(script, args).flatMap((write) => write.targets)

describe("findPythonWrites", () => {
  test.each([
    ["a literal", `open("a.md", "w").write(text)`],
    ["a mode keyword", `open("a.md", mode="a")`],
    ["read and write mode", `open('a.md', 'r+')`],
    ["a variable", `p = "a.md"\nwith open(p, "w") as f:\n    f.write(text)`],
    ["a Path", `Path("a.md").write_text(text)`],
    ["a Path variable", `p = Path("a.md")\np.write_text(p.read_text().replace("x", "y"))`],
    ["Path.open", `Path("a.md").open("w")`],
    ["a script argument", `import sys\nopen(sys.argv[1], "w")`],
    ["an in-place filter", `for line in fileinput.input("a.md", inplace=True): print(line)`],
    ["a file moved into place", `os.replace(tmp, "a.md")`],
    ["a helper", `def fix(path, old):\n    open(path, "w")\n\nfix("a.md", "x")`],
  ])("finds %s", (_label, script) => {
    expect(targets(script, ["a.md"])).toContain("a.md")
  })

  test("builds paths from their parts", () => {
    expect(targets(`(root / "docs" / "a.md").write_text(x)`)).toEqual(["docs/a.md"])
    expect(targets(`root = Path("/repo")\n(root / "a.md").write_text(x)`)).toEqual(["/repo/a.md"])
    expect(targets(`open(os.path.join("docs", "a.md"), "w")`)).toEqual(["docs/a.md"])
    expect(targets(`open(f"{root}/a.md", "w")`)).toEqual(["…/a.md"])
  })

  test("follows a loop over several lines", () => {
    const list = `edits = [\n    ("a.md", "x = 1", "y"),\n    ("b.md", "z", "w"),\n]\n`
    const script = `${list}for path, old, new in edits:\n    open(path, "w").write(new)`
    expect(targets(script)).toEqual(expect.arrayContaining(["a.md", "b.md"]))
  })

  test("resolves shared names and dense cycles without blocking the caller", async () => {
    // A timeout on this test's own JS thread cannot interrupt a synchronous scan.
    const cycle = Array.from({ length: 220 }, (_, i) => `v${i}`)
    const script = [
      'p0 = "a.md"',
      "p1 = p0",
      ...Array.from({ length: 36 }, (_, i) => `p${i + 2} = p${i + 1} or p${i}`),
      'open(p37, "w")',
      ...cycle.map((name) => `${name} = [${cycle.join(",")}]`),
      'v0 = "b.md"',
      'open(v0, "w")',
    ].join("\n")
    const detector = new URL("./python-write-detection.ts", import.meta.url).href
    const code = `import { findPythonWrites } from ${JSON.stringify(detector)}
      console.log(JSON.stringify(findPythonWrites(await Bun.stdin.text())))`
    const proc = Bun.spawn([process.execPath, "-e", code], {
      stdin: new Blob([script]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 2_000,
      killSignal: "SIGKILL",
    })
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited
    expect({ exit: proc.exitCode, stderr }).toEqual({ exit: 0, stderr: "" })
    expect(JSON.parse(stdout)).toEqual([
      { api: "open", targets: ["a.md"] },
      { api: "open", targets: ["b.md"] },
    ])
  })

  test("duplicate alternatives do not crowd out a later target", () => {
    const names = Array(70).fill("first").join(", ")
    const script = `first = "a.md"\nfiles = [${names}, "b.md"]\nopen(files, "w")`
    expect(targets(script)).toEqual(["a.md", "b.md"])
    const args = [...Array(70).fill("a.md"), "b.md"]
    expect(targets('open("docs" / sys.argv[1], "w")', args)).toEqual(["docs/a.md", "docs/b.md"])
  })

  test("retains repeated components and separate writes through a cycle", () => {
    const script = [
      "a = b",
      "b = a",
      'a = "sub"',
      'pair = b / a / "x.md"',
      'open(pair, "w")',
      'open(a / a / "y.md", "w")',
      'open(b / "z.md", "w")',
    ]
    expect(targets(script.join("\n"))).toEqual(["sub/sub/x.md", "sub/sub/y.md", "sub/z.md"])
  })

  test("limits path combinations and refuses to turn overlong paths into shorter targets", () => {
    const choices = Array.from({ length: 64 }, (_, i) => `"part${i}"`).join(", ")
    const script = `a = [${choices}]\nopen(a / a, "w")`
    expect(targets(script)).toEqual(Array.from({ length: 64 }, (_, i) => `part0/part${i}`))
    const long = Array.from({ length: 36 }, (_, i) => `p${i + 1} = p${i} / p${i}`)
    expect(targets(['p0 = "a"', ...long, 'open(p36 / "a.md", "w")'].join("\n"))).toEqual([])
  })

  test("follows long chains without exhausting the JS stack", () => {
    const aliases = Array.from({ length: 5_000 }, (_, i) => `p${i + 1} = p${i}`)
    expect(targets(['p0 = "a.md"', ...aliases, 'open(p5000, "w")'].join("\n"))).toEqual(["a.md"])
  })

  test.each([
    ["a read", `open("a.md").read()`],
    ["an explicit read mode", `open("a.md", "r")`],
    ["an unknown path", `open(path, "w")`],
    ["a new name", `p = Path("a.md")\np.with_suffix(".html").write_text(x)`],
    ["a file that is only read", `s = open("a.md").read()\nopen("b.md", "w").write(s)`],
    ["a variable that refers to itself", `p = p\nopen(p, "w")`],
  ])("leaves out %s", (_label, script) => {
    expect(targets(script)).not.toContain("a.md")
  })

  test("stays fast on long input", () => {
    const start = performance.now()
    findPythonWrites(`x = "${"a".repeat(100_000)}"\nopen(${"(".repeat(5_000)}\nopen(x, "w")`)
    expect(performance.now() - start).toBeLessThan(1_000)
  })
})
