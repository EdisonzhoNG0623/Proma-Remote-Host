export class JsonLineDecoder {
  private buffered = Buffer.alloc(0)

  constructor(private readonly maxLineBytes: number) {}

  push(chunk: Buffer | string): unknown[] {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    this.buffered = this.buffered.length === 0 ? Buffer.from(bytes) : Buffer.concat([this.buffered, bytes])
    const output: unknown[] = []
    let newline = this.buffered.indexOf(0x0a)
    while (newline >= 0) {
      const line = this.buffered.subarray(0, newline)
      if (line.length > this.maxLineBytes) throw new Error('Executor JSON line exceeds limit')
      this.buffered = this.buffered.subarray(newline + 1)
      if (line.length > 0) output.push(JSON.parse(line.toString('utf8')) as unknown)
      newline = this.buffered.indexOf(0x0a)
    }
    if (this.buffered.length > this.maxLineBytes) throw new Error('Executor JSON line exceeds limit')
    return output
  }

  finish(): void {
    if (this.buffered.toString('utf8').trim().length > 0) throw new Error('Executor stream ended with an incomplete JSON line')
  }
}

export function encodeJsonLine(value: unknown, maxLineBytes: number): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8')
  if (bytes.length - 1 > maxLineBytes) throw new Error('Executor JSON line exceeds limit')
  return bytes
}
