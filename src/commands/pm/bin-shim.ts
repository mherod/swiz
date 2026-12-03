import { chmodSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"

function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** Keep executable-context resolution available to config files loaded from the caller's cwd. */
export async function writeBinShim(
  source: string,
  file: string,
  target: string,
  finalModules: string,
  root: string
): Promise<void> {
  const base = join(finalModules, ".bin")
  const path = (value: string) => `"$basedir"/${quote(relative(base, value))}`
  const parent = basename(dirname(source)).startsWith("@")
    ? dirname(dirname(source))
    : dirname(source)
  const modules = [join(source, "node_modules")]
  if (basename(parent) === "node_modules") modules.push(parent)
  modules.push(join(root, "node_modules", ".pnpm", "node_modules"))
  const contents = [
    "#!/bin/sh",
    'link="$0"',
    'case "$link" in */*) ;; *) link="./$link" ;; esac',
    "hops=0",
    'while [ -L "$link" ]; do',
    '  [ "$hops" -lt 40 ] || exit 1',
    '  target=$(command -p readlink "$link") || exit $?',
    '  case "$target" in /*) link="$target" ;; *) link="${link%/*}/$target" ;; esac',
    "  hops=$((hops+1))",
    "done",
    'basedir=$(CDPATH= cd -P -- "${link%/*}" && pwd -P) || exit $?',
    `export NODE_PATH=${modules.map(path).join(":")}"\${NODE_PATH:+:$NODE_PATH}"`,
    `exec ${path(file)} "$@"`,
    "",
  ].join("\n")
  await Bun.write(target, contents)
  chmodSync(target, 0o755)
}
