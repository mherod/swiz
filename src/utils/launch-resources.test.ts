import { describe, expect, mock, spyOn, test } from "bun:test"
import * as os from "node:os"
import {
  getAvailableMemoryBytes,
  MemoryProbeError,
  MIN_AVAILABLE_MEMORY_BYTES,
  parseMemAvailable,
  parseVmStatAvailable,
} from "./available-memory.ts"
import { MIN_FREE_DISK_BYTES } from "./disk-space.ts"
import { checkLaunchResources, type ResourceReadings } from "./launch-resources.ts"
import * as execution from "./process-utils.ts"

const disk = 5 * 1024 ** 3
const ram = 2 * 1024 ** 3
const build = { command: "bun run build" }
const reading = (bytes: number | null) => () => Promise.resolve(bytes)

describe("available RAM", () => {
  test("uses Linux MemAvailable including reclaimable memory, never swap", () => {
    expect(parseMemAvailable("MemFree: 1 kB\nMemAvailable:   2097152 kB\nSwapFree: 9 kB")).toBe(ram)
    expect(parseMemAvailable("MemAvailable:\t0 kB")).toBe(0)
    for (const input of ["MemFree: 4096 kB", "MemAvailable: -1 kB", "MemAvailable: 99 MB", ""]) {
      expect(parseMemAvailable(input)).toBeNull()
    }
  })

  test("respects the lower of Linux host and container availability", () => {
    const meminfo = "MemAvailable: 2097152 kB"
    expect(parseMemAvailable(meminfo, ram - 1)).toBe(ram - 1)
    expect(parseMemAvailable(meminfo, ram + 1)).toBe(ram)
    expect(parseMemAvailable(meminfo, 0)).toBe(0)
    expect(parseMemAvailable(meminfo, Number.NaN)).toBeNull()
    expect(parseMemAvailable("MemFree: 1 kB", ram)).toBeNull()
  })

  test.if(process.platform === "linux")("reads the live procfs memory report", async () => {
    const bytes = await getAvailableMemoryBytes()
    expect(bytes).toBeNumber()
    expect(bytes).toBeGreaterThanOrEqual(0)
  })

  test.each([4096, 16384])("estimates reclaimable memory on a Mac with %i byte pages", (size) => {
    const output = [
      `Mach Virtual Memory Statistics: (page size of ${size} bytes)`,
      "Pages free:  10.",
      "Pages inactive: 900.",
      "Pages speculative: 5.",
      "Pages stored in compressor: 6000.",
      "File-backed pages: 90.",
    ].join("\n")
    expect(parseVmStatAvailable(output)).toBe(100 * size)
    expect(parseVmStatAvailable(output.replace("File-backed pages:", "Other:"))).toBeNull()
    expect(parseVmStatAvailable(output.replace("10.", "NaN."))).toBeNull()
    expect(parseVmStatAvailable(output.replace(String(size), "0"))).toBeNull()
  })

  test("does not sample after cancellation", async () => {
    expect(await getAvailableMemoryBytes(AbortSignal.abort())).toBeNull()
  })

  test.if(process.platform === "darwin")("retries a timed-out vm_stat once", async () => {
    const readings: ResourceReadings = { disk: [], memory: [] }
    const stdout = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free: 0.",
      "File-backed pages: 131072.",
    ].join("\n")
    const free = spyOn(os, "freemem").mockReturnValue(0)
    const vmStat = spyOn(execution, "spawnWithTimeout")
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: null, timedOut: true })
      .mockResolvedValueOnce({ stdout, stderr: "", exitCode: 0, timedOut: false })
    try {
      const probes = { disk: reading(disk), readings }
      expect(await checkLaunchResources([build], "/app", probes)).toBeNull()
      expect(vmStat).toHaveBeenCalledTimes(2)
      for (const [command, options] of vmStat.mock.calls) {
        expect(command).toEqual(["/usr/bin/vm_stat"])
        expect(options?.timeoutMs).toBe(500)
      }
      expect(readings.memory).toEqual([
        { bytes: null, status: "timeout" },
        { bytes: ram, status: "ok" },
      ])
    } finally {
      vmStat.mockRestore()
      free.mockRestore()
    }
  })
})

describe("shared launch thresholds", () => {
  test.each([null, -1, NaN, Infinity])("retries an unavailable sample (%s) once", async (value) => {
    const memory = mock(reading(ram)).mockResolvedValueOnce(value)
    const readDisk = mock(reading(disk))
    const result = await checkLaunchResources([build, build], "/app", { disk: readDisk, memory })
    expect(result).toBeNull()
    expect(memory).toHaveBeenCalledTimes(2)
    expect(readDisk).toHaveBeenCalledTimes(1)
  })

  test("only a failed measurement gets a retry, even when the second sample is low", async () => {
    const readings: ResourceReadings = { disk: [], memory: [] }
    const memory = mock(reading(0)).mockRejectedValueOnce(new MemoryProbeError("timeout"))
    const probes = { disk: reading(disk), memory, readings }
    const result = await checkLaunchResources([build], "/app", probes)
    expect(result).toEqual({ memory: { available: 0 } })
    expect(memory).toHaveBeenCalledTimes(2)
    expect(readings.memory).toEqual([
      { bytes: null, status: "timeout" },
      { bytes: 0, status: "low" },
    ])
  })

  test("denies after two errors and discards the exceptions", async () => {
    const readings: ResourceReadings = { disk: [], memory: [] }
    const memory = mock(reading(ram))
      .mockImplementationOnce(() => {
        throw new Error("sensitive data")
      })
      .mockRejectedValueOnce(new MemoryProbeError("exit"))
    const probes = { disk: reading(disk), memory, readings }
    const result = await checkLaunchResources([build], "/app", probes)
    expect(result).toEqual({ memory: { available: null } })
    expect(memory).toHaveBeenCalledTimes(2)
    expect(readings.memory).toEqual([
      { bytes: null, status: "error" },
      { bytes: null, status: "exit" },
    ])
  })

  test("cancellation before or during a failed probe prevents another attempt", async () => {
    const controller = new AbortController()
    const memory = mock(async () => {
      controller.abort()
      return null
    })
    const probes = { disk: reading(disk), memory, signal: controller.signal }
    for (let i = 0; i < 2; i++) {
      expect(await checkLaunchResources([build], "/app", probes)).toEqual({
        memory: { available: null },
      })
    }
    expect(memory).toHaveBeenCalledTimes(1)
  })

  test("allows the exact minima and rechecks on the very next launch", async () => {
    expect(MIN_FREE_DISK_BYTES).toBe(disk)
    expect(MIN_AVAILABLE_MEMORY_BYTES).toBe(ram)
    const memory = mock(reading(ram))
      .mockResolvedValueOnce(ram)
      .mockResolvedValueOnce(ram - 1)
    const probes = { disk: reading(disk), memory }
    expect(await checkLaunchResources([build], "/app", probes)).toBeNull()
    expect(await checkLaunchResources([build], "/app", probes)).toEqual({
      memory: { available: ram - 1 },
    })
    expect(await checkLaunchResources([build], "/app", probes)).toBeNull()
  })

  test("samples RAM once per request and checks every distinct target directory", async () => {
    const signal = new AbortController().signal
    const readDisk = mock((dir: string) => Promise.resolve(dir === "/data" ? disk - 1 : disk))
    const memory = mock((_signal?: AbortSignal) => Promise.resolve(0))
    const last = { command: "make -C /data build" }
    const result = await checkLaunchResources(
      [build, { command: "df -h", workdir: "/skip" }, { ...build, workdir: "ui" }, last],
      "/app",
      { disk: readDisk, memory, signal }
    )
    expect(readDisk.mock.calls).toEqual([["/app"], ["/app/ui"], ["/data"]])
    expect(memory.mock.calls).toEqual([[signal]])
    expect(result).toEqual({
      disk: { command: last.command, dir: "/data", free: disk - 1 },
      memory: { available: 0 },
    })
  })

  test.each([null, Number.NaN, -1, Number.POSITIVE_INFINITY])(
    "refuses unknown or invalid readings (%s)",
    async (value) => {
      const read = reading(value)
      const result = await checkLaunchResources([build], "/app", { disk: read, memory: read })
      expect(result).toEqual({
        disk: { command: build.command, dir: "/app", free: null },
        memory: { available: null },
      })
    }
  )

  test("handles synchronous and asynchronous probe errors without leaking details", async () => {
    const result = await checkLaunchResources([build], "/app", {
      disk: () => {
        throw new Error("unavailable")
      },
      memory: () => Promise.reject(new Error("private information")),
    })
    expect(result?.disk?.free).toBeNull()
    expect(result?.memory?.available).toBeNull()
    expect(JSON.stringify(result)).not.toContain("private information")
  })

  test.each([
    "df -h . && du -sh dist",
    "vm_stat && sysctl vm.swapusage",
    "memory_pressure -Q",
    "free -h",
    "ps -axo pid,rss,comm | sort -nr | head -10",
    "git status --short",
    "bun pm cache rm",
    "trash dist",
  ])("keeps %s available without either probe", async (command) => {
    const read = mock(reading(null))
    const probes = { disk: read, memory: read }
    expect(await checkLaunchResources([{ command }], "/app", probes)).toBeNull()
    expect(await checkLaunchResources([], "/app", probes)).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  test.each([
    null,
    "bun run dev",
    "make build",
    "bun link",
    "bun run typecheck",
    "bun run lint",
    "bun test",
    "git commit -m work",
    "git push",
    "bash verify.sh",
    "free -h && bun run ci",
    "memory_pressure -Q -l critical",
  ])("requires both resources for %s", async (command) => {
    const check = (free: number, available: number) =>
      checkLaunchResources([{ command }], "/app", {
        disk: reading(free),
        memory: reading(available),
      })
    expect(await check(disk, ram)).toBeNull()
    expect(await check(disk - 1, ram)).toEqual({ disk: { command, dir: "/app", free: disk - 1 } })
    expect(await check(disk, ram - 1)).toEqual({ memory: { available: ram - 1 } })
  })
})
