import type { PmEvent } from "./protocol.ts"

/** Bounded response backpressure; cancellation closes cleanly without a rejected HTTP body. */
export class PmOutput {
  readonly stream: ReadableStream<Uint8Array>
  private controller!: ReadableStreamDefaultController<Uint8Array>
  private readonly waiting = new Set<() => void>()
  private closed = false

  constructor(cancel: () => void) {
    this.stream = new ReadableStream(
      {
        start: (controller) => {
          this.controller = controller
        },
        pull: () => this.drain(),
        cancel: () => {
          this.closed = true
          this.drain()
          cancel()
        },
      },
      { highWaterMark: 65536, size: (chunk) => chunk?.byteLength ?? 0 }
    )
  }

  async write(event: PmEvent): Promise<void> {
    if (this.closed) throw new Error("Package-manager output closed")
    this.controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`))
    if ((this.controller.desiredSize ?? 0) <= 0)
      await new Promise<void>((resolve) => this.waiting.add(resolve))
    if (this.closed) throw new Error("Package-manager output closed")
  }

  private drain(): void {
    for (const resolve of this.waiting) resolve()
    this.waiting.clear()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.controller.close()
    this.drain()
  }
}
