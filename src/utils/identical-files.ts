import type { Stats } from "node:fs"

function unchanged(before: Stats, after: Stats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  )
}

async function bytesMatch(
  a: Bun.BunFile,
  b: Bun.BunFile,
  size: number,
  signal?: AbortSignal
): Promise<boolean> {
  const chunk = 1024 * 1024
  for (let start = 0; start < size; start += chunk) {
    signal?.throwIfAborted()
    const end = Math.min(start + chunk, size)
    const [x, y] = await Promise.all([a.slice(start, end).bytes(), b.slice(start, end).bytes()])
    if (x.length !== end - start || !Bun.deepEquals(x, y)) return false
  }
  return true
}

/** Compare raw file bytes without loading both files into memory or running either one. */
export async function identicalFiles(
  left: string,
  right: string,
  signal?: AbortSignal
): Promise<boolean> {
  signal?.throwIfAborted()
  const a = Bun.file(left)
  const b = Bun.file(right)
  const [aStat, bStat] = await Promise.all([a.stat(), b.stat()])
  if (!aStat.isFile() || !bStat.isFile() || aStat.size !== bStat.size) return false
  if (aStat.ino > 0 && Number.isSafeInteger(aStat.ino) && unchanged(aStat, bStat)) return true

  if (!(await bytesMatch(a, b, aStat.size, signal))) return false
  // A replacement or edit during the comparison invalidates the result.
  const [aFinal, bFinal] = await Promise.all([Bun.file(left).stat(), Bun.file(right).stat()])
  return unchanged(aStat, aFinal) && unchanged(bStat, bFinal)
}
