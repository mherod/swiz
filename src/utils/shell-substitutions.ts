/**
 * Finds the commands a shell runs inside `$(…)`, backticks and `<(…)`/`>(…)`, following quotes so
 * an apostrophe in double-quoted text never hides one.
 */

import { splitHeredocBodies } from "./shell-heredocs.ts"
import type { ShellTokenSpan } from "./shell-patterns.ts"

interface Scan {
  text: string
  /** Character that ends this context, or null to read to the end. */
  close: string | null
  /** Inside double quotes or a heredoc body, where apostrophes are ordinary characters. */
  quoted: boolean
  comment: boolean
  depth: number
  bodies: ShellTokenSpan[]
}

type Step = (scan: Scan, index: number) => number | null

/** An escaped `$` or backtick is still reported: callers are guards, so a doubt means inspect it. */
const skipEscape: Step = ({ text }, index) =>
  text[index] === "\\" && /['"\\()#]/.test(text[index + 1] ?? "") ? index + 2 : null

const skipSingleQuotes: Step = ({ text, quoted }, index) => {
  if (quoted || text[index] !== "'") return null
  const ansi = text[index - 1] === "$"
  const literal = ansi ? /'(?:[^'\\]|\\[\s\S])*'/y : /'[^']*'/y
  literal.lastIndex = index
  /** An unpaired apostrophe is a syntax error, so keep reading instead of skipping the rest. */
  return literal.test(text) ? literal.lastIndex : index + 1
}

const scanDoubleQuotes: Step = (scan, index) => {
  if (scan.quoted || scan.text[index] !== '"') return null
  return scanUntil({ ...scan, close: '"', quoted: true, depth: 0 }, index + 1) + 1
}

const takeSubstitution: Step = ({ text, bodies }, index) => {
  if (!/[$<>]/.test(text[index]!) || text[index + 1] !== "(") return null
  const rest = text.slice(index + 2)
  /** Heredoc text can hold unpaired quotes and brackets that do not end the substitution. */
  const { command } = splitHeredocBodies(rest)
  const end = scanUntil(
    { text: command, close: ")", quoted: false, comment: false, depth: 0, bodies: [] },
    0
  )
  const start = index + 2
  bodies.push({ value: rest.slice(0, end), start, end: start + end })
  return index + 2 + end + 1
}

const takeBackticks: Step = ({ text, bodies }, index) => {
  if (text[index] !== "`") return null
  const match = /^`((?:[^`\\]|\\[\s\S])*)`/.exec(text.slice(index))
  if (!match) return index + 1
  bodies.push({
    value: match[1]!.replace(/\\([`\\$])/g, "$1"),
    start: index + 1,
    end: index + match[0].length - 1,
  })
  return index + match[0].length
}

const STEPS: Step[] = [
  skipEscape,
  takeSubstitution,
  takeBackticks,
  skipSingleQuotes,
  scanDoubleQuotes,
]
/** Quotes in a comment are ordinary characters, as in "don't". */
const COMMENT_STEPS: Step[] = [takeSubstitution, takeBackticks]

function startsComment({ text, quoted }: Scan, index: number): boolean {
  return !quoted && text[index] === "#" && (index === 0 || /[\s;&|(]/.test(text[index - 1]!))
}

/** Track plain brackets, so a subshell inside `$(…)` does not end it early. */
function closesAt(scan: Scan, index: number): boolean {
  const char = scan.text[index]
  if (scan.comment) return false
  if (char === scan.close && scan.depth === 0) return true
  if (scan.close !== ")") return false
  if (char === "(") scan.depth++
  if (char === ")") scan.depth--
  return false
}

/** Collect substitutions until the context closes, and return where it closed. */
function scanUntil(scan: Scan, start: number): number {
  let index = start
  while (index < scan.text.length) {
    if (scan.text[index] === "\n") scan.comment = false
    else if (startsComment(scan, index)) scan.comment = true
    if (closesAt(scan, index)) return index
    index = nextIndex(scan, index)
  }
  return scan.text.length
}

function nextIndex(scan: Scan, index: number): number {
  for (const step of scan.comment ? COMMENT_STEPS : STEPS) {
    const next = step(scan, index)
    if (next !== null) return next
  }
  return index + 1
}

/**
 * The outermost substitution bodies in a command. Each body is itself a command: pass it back in to
 * reach the ones nested inside it. Set `quoted` for text the shell expands without honouring
 * quotes, such as an unquoted heredoc body.
 */
export function substitutionSpans(command: string, quoted = false): ShellTokenSpan[] {
  const bodies: ShellTokenSpan[] = []
  scanUntil({ text: command, close: null, quoted, comment: false, depth: 0, bodies }, 0)
  return bodies.filter(({ value }) => value.trim())
}

export function substitutionBodies(command: string, quoted = false): string[] {
  return substitutionSpans(command, quoted).map(({ value }) => value)
}

/** Like `substitutionBodies`, but skips heredoc text that the shell does not expand. */
export function substitutionBodiesWithHeredocs(command: string): string[] {
  const parsed = splitHeredocBodies(command)
  return [
    ...substitutionBodies(parsed.command),
    ...parsed.heredocs
      .filter((heredoc) => !heredoc.quoted)
      .flatMap((heredoc) => substitutionBodies(heredoc.body, true)),
  ]
}
