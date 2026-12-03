import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { type Manifest, manifestSchema } from "./model.ts"
import { authorization, type RegistryConfig, registryFor } from "./project.ts"
import { pmRuntime } from "./runtime.ts"

const versionSchema = manifestSchema.extend({
  name: z.string(),
  version: z.string(),
  dist: z.object({
    tarball: z.string(),
    integrity: z.string().optional(),
    shasum: z.string().optional(),
  }),
})
export type RegistryPackage = z.infer<typeof versionSchema>
const metadataSchema = z.object({
  "dist-tags": z.record(z.string(), z.string()).default({}),
  versions: z.record(z.string(), versionSchema),
})
type Metadata = z.infer<typeof metadataSchema>

function validateUrl(url: URL): void {
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Package URL must use HTTP(S) without embedded credentials")
}

async function redirectedUrl(response: Response, url: URL): Promise<URL> {
  const location = response.headers.get("location")
  await response.body?.cancel()
  if (!location) throw new Error(`Registry redirect is missing its location (${url.host})`)
  const next = new URL(location, url)
  if (url.protocol === "https:" && next.protocol !== "https:")
    throw new Error("Refusing HTTPS package redirect to an insecure URL")
  return next
}

async function responseBytes(response: Response, url: URL): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(
      `Package request failed: HTTP ${response.status} from ${url.host}${url.pathname}`
    )
  }
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 100 * 1024 * 1024) throw new Error("Package response exceeds 100 MiB")
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer())
}

export async function fetchBytes(
  address: string,
  config: RegistryConfig
): Promise<Uint8Array<ArrayBuffer>> {
  let url = new URL(address)
  for (let redirects = 0; redirects < 6; redirects++) {
    validateUrl(url)
    const token = authorization(url, config)
    const response = await fetch(url, {
      headers: token ? { authorization: token } : {},
      signal: AbortSignal.any([AbortSignal.timeout(30_000), pmRuntime().signal]),
      redirect: "manual",
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      url = await redirectedUrl(response, url)
      continue
    }
    return responseBytes(response, url)
  }
  throw new Error("Too many package registry redirects")
}

export class Registry {
  private readonly requests = new Map<string, Promise<Metadata>>()
  constructor(
    readonly config: RegistryConfig,
    readonly offline: boolean
  ) {}

  private async metadata(name: string): Promise<Metadata> {
    const url = new URL(encodeURIComponent(name), registryFor(name, this.config)).href
    const key = new Bun.CryptoHasher("sha256").update(url).digest("hex")
    const path = join(this.config.storeDir, "metadata", `${key}.json`)
    if (this.offline) {
      if (!(await Bun.file(path).exists())) throw new Error(`Offline metadata cache miss: ${name}`)
      return metadataSchema.parse(await Bun.file(path).json())
    }
    const bytes = await fetchBytes(url, this.config)
    const data = metadataSchema.parse(JSON.parse(new TextDecoder().decode(bytes)))
    await mkdir(join(this.config.storeDir, "metadata"), { recursive: true })
    await Bun.write(path, JSON.stringify(data))
    return data
  }

  async resolve(name: string, range: string, preferred?: string): Promise<RegistryPackage> {
    if (!this.requests.has(name)) this.requests.set(name, this.metadata(name))
    const data = await this.requests.get(name)!
    const tag = data["dist-tags"][range]
    const wanted = tag ?? range
    const versions = Object.keys(data.versions).filter((version) =>
      Bun.semver.satisfies(version, wanted)
    )
    versions.sort((a, b) => Bun.semver.order(b, a))
    const version = preferred && versions.includes(preferred) ? preferred : versions[0]
    if (!version) throw new Error(`No matching version for ${name}@${range}`)
    const result = data.versions[version]!
    if (result.name !== name || result.version !== version)
      throw new Error(`Registry returned mismatched identity for ${name}@${version}`)
    return result
  }
}

export function packageIntegrity(pkg: RegistryPackage): string {
  if (pkg.dist.integrity) return pkg.dist.integrity
  if (pkg.dist.shasum && /^[a-f0-9]{40}$/i.test(pkg.dist.shasum))
    return `sha1-${Buffer.from(pkg.dist.shasum, "hex").toString("base64")}`
  throw new Error(`Registry package lacks integrity: ${pkg.name}@${pkg.version}`)
}

export function platformMatches(manifest: Manifest): boolean {
  const matches = (values: string[] | undefined, value: string): boolean => {
    if (!values?.length) return true
    if (values.includes(`!${value}`)) return false
    const positive = values.filter((entry) => !entry.startsWith("!"))
    return !positive.length || positive.includes(value) || positive.includes("any")
  }
  if (!matches(manifest.os, process.platform) || !matches(manifest.cpu, process.arch)) return false
  if (manifest.libc?.length && process.platform === "linux") {
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined
    return matches(manifest.libc, report?.header?.glibcVersionRuntime ? "glibc" : "musl")
  }
  return true
}
