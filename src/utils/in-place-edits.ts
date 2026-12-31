/**
 * Find commands that rewrite files in place, such as `sed -i` and `perl -pi`.
 *
 * They count wherever they run, so loops, `xargs` and `find -exec` are covered too.
 */

import { basename } from "node:path"
import { shellInvocations } from "./dependency-commands.ts"

/** Commands that run another command given in their arguments. */
const LAUNCHERS = new Set([
  "xargs",
  "find",
  "fd",
  "parallel",
  "timeout",
  "gtimeout",
  "nice",
  "time",
])

/**
 * `-i`, alone or grouped with other letters as in `-pi`. Letters that take a value end the group,
 * so the `i` in `-Mstrict` or `-rfileutils` does not count.
 */
const SED_FLAG_RE = /^-(?:-in-place(?:=|$)|[^-efl]*[iI])/
const PERL_FLAG_RE = /^-[^-eEIMmxFDC]*i/
const RUBY_FLAG_RE = /^-[^-eEIrxFKC]*i/
const AWK_FLAG_RE = /^(?:-i|--include=)?inplace$/

/** Perl and Ruby read flags up to the script name. Anything later belongs to the script. */
function leadingFlags(args: string[]): string[] {
  const flags: string[] = []
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!
    if (!word.startsWith("-") || word === "--") break
    flags.push(word)
    if (/^-[^-]*[eEIr]$/.test(word)) index++
  }
  return flags
}

/** Leave out the scripts given to `-e` and `-f`. */
function sedFlags(args: string[]): string[] {
  const end = args.indexOf("--")
  const words = end < 0 ? args : args.slice(0, end)
  return words.filter((_word, index) => {
    const previous = words[index - 1] ?? ""
    return !/^-[^-iI]*[ef]$/.test(previous) && !/^--(?:expression|file)$/.test(previous)
  })
}

const EDITORS: Record<string, (args: string[]) => boolean> = {
  sed: (args) => sedFlags(args).some((word) => SED_FLAG_RE.test(word)),
  perl: (args) => leadingFlags(args).some((word) => PERL_FLAG_RE.test(word)),
  ruby: (args) => leadingFlags(args).some((word) => RUBY_FLAG_RE.test(word)),
  awk: (args) => args.some((word) => AWK_FLAG_RE.test(word)),
}

/** `gsed` and `gawk` are the GNU versions of `sed` and `awk`. */
const editorName = (word: string) => basename(word).replace(/^g(?=sed$|awk$)/, "")

function inPlaceEditor(args: string[]): string | null {
  const launched = LAUNCHERS.has(basename(args[0] ?? ""))
  const start = launched ? args.findIndex((word) => Object.hasOwn(EDITORS, editorName(word))) : 0
  const name = editorName(args[start] ?? "")
  if (!Object.hasOwn(EDITORS, name)) return null
  return EDITORS[name]!(args.slice(start + 1)) ? name : null
}

/** The program that edits files in place, or null when the command has none. */
export function findInPlaceEditor(command: string): string | null {
  for (const { args } of shellInvocations(command)) {
    const editor = inPlaceEditor(args)
    if (editor) return editor
  }
  return null
}
