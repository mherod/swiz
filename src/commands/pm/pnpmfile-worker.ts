import { pathToFileURL } from "node:url"
import { z } from "zod"
import { manifestSchema } from "./model.ts"

const requestSchema = z.object({ id: z.number().int(), manifest: manifestSchema })
type ReadPackage = (manifest: unknown, context: { log: (message: string) => void }) => unknown

function readPackageHook(module: Record<string, unknown>): ReadPackage | undefined {
  for (const key of ["resolvers", "fetchers"])
    if (module[key] != null) throw new Error(`Unsupported pnpmfile export: ${key}`)
  if (module.hooks == null) return
  const hooks = z.record(z.string(), z.unknown()).parse(module.hooks)
  for (const [name, hook] of Object.entries(hooks)) {
    if (hook == null) continue
    if (name !== "readPackage") throw new Error(`Unsupported pnpmfile hook: ${name}`)
    if (typeof hook !== "function") throw new Error("pnpmfile readPackage must be a function")
  }
  return hooks.readPackage as ReadPackage | undefined
}

async function respond(message: unknown, readPackage: ReadPackage | undefined): Promise<void> {
  let id = 0
  try {
    const request = requestSchema.parse(message)
    id = request.id
    const result = readPackage
      ? await readPackage(request.manifest, {
          log: (text) => process.stderr.write(`[pnpmfile] ${text}\n`),
        })
      : request.manifest
    process.send?.({ id, result: manifestSchema.parse(result) })
  } catch (error) {
    process.send?.({ id, error: String(error) })
  }
}

async function start(): Promise<void> {
  const imported = await import(pathToFileURL(process.argv[2]!).href)
  const module = z.record(z.string(), z.unknown()).parse(imported.default ?? imported)
  const readPackage = readPackageHook(module)
  process.on("message", (message) => void respond(message, readPackage))
  process.send?.({ id: 0, result: { hasHooks: module.hooks != null, readPackage: !!readPackage } })
}

if (import.meta.main)
  void start().catch((error) => {
    process.send?.({ id: 0, error: String(error) })
    process.exitCode = 1
  })
