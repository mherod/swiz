import { isAbsolute } from "node:path"
import { z } from "zod"

export const PM_PROTOCOL = "1"
export const pmRequestSchema = z.object({
  cwd: z.string().max(4096).refine(isAbsolute),
  args: z.array(z.string().max(32768)).max(1024),
  env: z.record(z.string().max(256), z.string().max(65536)),
})
export type PmRequest = z.infer<typeof pmRequestSchema>
export const pmInputSchema = z.object({
  id: z.uuid(),
  data: z
    .string()
    .max(90000)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .optional(),
  end: z.boolean().optional(),
})
export const pmEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start"), id: z.uuid(), pid: z.number().int().positive() }),
  z.object({ type: z.enum(["stdout", "stderr"]), data: z.string().max(200000) }),
  z.object({ type: z.literal("exit"), code: z.number().int().min(0).max(255) }),
])
export type PmEvent = z.infer<typeof pmEventSchema>

export function pmHeaders(): Record<string, string> {
  return { "content-type": "application/json", "x-swiz-pm-protocol": PM_PROTOCOL }
}
