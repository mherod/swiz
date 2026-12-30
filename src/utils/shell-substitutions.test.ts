import { describe, expect, test } from "bun:test"
import {
  substitutionBodies,
  substitutionBodiesWithHeredocs,
  substitutionSpans,
} from "./shell-substitutions.ts"

test("substitution spans exclude delimiters and distinguish repeated text", () => {
  const command = 'echo "run a" "$(run a)" $(run a) `run a`'
  expect(substitutionSpans(command)).toEqual([
    { value: "run a", start: 16, end: 21 },
    { value: "run a", start: 26, end: 31 },
    { value: "run a", start: 34, end: 39 },
  ])
})

describe("substitutionBodies", () => {
  test.each([
    ["unquoted", "echo $(run a)", ["run a"]],
    ["double-quoted", 'echo "$(run a)"', ["run a"]],
    ["backticks", 'echo "`run a`"', ["run a"]],
    ["process substitution", "diff <(run a) >(run b)", ["run a", "run b"]],
    ["several", 'echo "$(run a)" $(run b)', ["run a", "run b"]],
    ["between apostrophes in double quotes", `echo "it's $(run a) it's"`, ["run a"]],
    ["after an escaped apostrophe", "echo it\\'s $(run a) it\\'s", ["run a"]],
    ["after an escaped quote", 'echo "say \\"hi\\" $(run a)"', ["run a"]],
    ["after an ANSI-C string", "echo $'it\\'s' $(run a) 'x'", ["run a"]],
    ["after an apostrophe in a comment", "# don't\necho $(run a) # don't", ["run a"]],
    ["after an unpaired apostrophe", "echo ' $(run a)", ["run a"]],
    /** Arithmetic can hold a substitution, so callers get to see it. */
    ["inside arithmetic", "echo $((1 + $(run a)))", ["(1 + $(run a))"]],
    ["with brackets inside", 'echo "$( (run a); run b )"', [" (run a); run b "]],
    ["with a quoted bracket inside", `echo "$(printf ')'; run a)"`, ["printf ')'; run a"]],
  ])("finds a command %s", (_name, command, bodies) => {
    expect(substitutionBodies(command)).toEqual(bodies)
  })

  test.each([
    ["single quotes", "echo '$(run a)'"],
    ["no substitution", 'echo "it\'s (fine)" $HOME'],
    ["an empty substitution", "echo $( )"],
  ])("finds nothing in %s", (_name, command) => {
    expect(substitutionBodies(command)).toEqual([])
  })

  test("returns the outer body, which yields the inner one", () => {
    const [outer] = substitutionBodies('echo "$(echo "$(run a)")"')
    expect(outer).toBe('echo "$(run a)"')
    expect(substitutionBodies(outer!)).toEqual(["run a"])
  })

  test("nested backticks lose one level of escaping", () => {
    const [outer] = substitutionBodies("echo `echo \\`run a\\``")
    expect(substitutionBodies(outer!)).toEqual(["run a"])
  })

  test("heredoc text does not end the substitution early", () => {
    const body = "cat <<'EOF'\ndon't stop :)\nEOF\n"
    expect(substitutionBodies(`git commit -m "$(${body})" && echo $(run a)`)).toEqual([
      body,
      "run a",
    ])
  })
})

test("only heredocs the shell expands are searched", () => {
  const heredoc = (tag: string) => `cat <<${tag}\nit's "$(run a)" it's\nEOF\n`
  expect(substitutionBodiesWithHeredocs(heredoc("EOF"))).toEqual(["run a"])
  expect(substitutionBodiesWithHeredocs(heredoc("'EOF'"))).toEqual([])
})
