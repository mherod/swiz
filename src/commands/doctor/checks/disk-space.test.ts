import { expect, test } from "bun:test"
import { MIN_FREE_DISK_BYTES } from "../../../utils/disk-space.ts"
import { describeFreeSpace } from "./disk-space.ts"

const LOW = MIN_FREE_DISK_BYTES / 2

test("passes at the minimum that builds need", () => {
  const result = describeFreeSpace(MIN_FREE_DISK_BYTES, "darwin")
  expect(result).toMatchObject({ status: "pass", detail: "5.00GB free" })
})

test("warns below it and names the cleanup where there is one", () => {
  const mac = describeFreeSpace(LOW, "darwin")
  expect(mac.status).toBe("warn")
  expect(mac.detail).toStartWith("2.50GB free, but builds and tests need")
  expect(mac.detail).toEndWith("run: swiz doctor disk --fix")
  expect(describeFreeSpace(LOW, "linux").detail).not.toContain("swiz doctor")
})

test("warns when free space cannot be read", () => {
  const result = describeFreeSpace(null, "darwin")
  expect(result).toMatchObject({ status: "warn", detail: "could not read free space" })
})
