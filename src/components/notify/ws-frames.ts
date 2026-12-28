/**
 * Minimal RFC 6455 frame reader for notify-plus's page WebSocket.
 *
 * Browsers mask every client-to-server frame; the Host only needs small text
 * frames (the push-endpoint hello and the focus-state reply) and must still
 * honour the close frame. Server-to-client frames are produced by
 * `encodeFrame` in `index.ts`. No extension (compression) is negotiated, so
 * payloads are plain bytes.
 */

export interface ClientFrame {
  opcode: number
  payload: Buffer
}

/** Largest accepted client frame. Replies are tiny JSON objects. */
export const MAX_CLIENT_FRAME_BYTES = 16 * 1024
/** Largest unparsed tail kept for a partially received frame. */
export const MAX_CLIENT_BUFFER_BYTES = 32 * 1024

/**
 * Decode every complete frame in `input`. Incomplete trailing bytes are
 * returned as `rest` so the caller can prepend the next socket chunk.
 * @param input - accumulated bytes from one client socket.
 * @returns complete frames, the unread tail, and whether a frame exceeded the limit.
 */
export function parseClientFrames(input: Buffer): {
  frames: ClientFrame[]
  rest: Buffer
  oversized: boolean
} {
  const frames: ClientFrame[] = []
  let offset = 0
  let oversized = false
  while (offset + 2 <= input.length) {
    const first = input[offset]
    const second = input[offset + 1]
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let length = second & 0x7f
    let cursor = offset + 2
    if (length === 126) {
      if (cursor + 2 > input.length) break
      length = input.readUInt16BE(cursor)
      cursor += 2
    } else if (length === 127) {
      if (cursor + 8 > input.length) break
      const large = input.readBigUInt64BE(cursor)
      if (large > BigInt(MAX_CLIENT_FRAME_BYTES)) {
        oversized = true
        break
      }
      length = Number(large)
      cursor += 8
    }
    if (length > MAX_CLIENT_FRAME_BYTES) {
      oversized = true
      break
    }
    const maskOffset = cursor
    if (masked) cursor += 4
    if (cursor + length > input.length) break
    const payload = Buffer.from(input.subarray(cursor, cursor + length))
    if (masked) {
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= input[maskOffset + (index % 4)]
      }
    }
    frames.push({ opcode, payload })
    offset = cursor + length
  }
  return { frames, rest: oversized ? Buffer.alloc(0) : input.subarray(offset), oversized }
}
