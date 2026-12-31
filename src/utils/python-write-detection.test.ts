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
