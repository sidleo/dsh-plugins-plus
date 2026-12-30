/**
 * Minimal RFC 6455 frame reader for notify-plus's page WebSocket.
 *
 * Browsers mask every client-to-server frame; the Host only needs small text
 * frames (the push-endpoint hello and the focus-state reply) and must still
 * honour close, ping and pong control frames. Server-to-client frames are
 * produced by `encodeFrame` in `index.ts`. No extension (compression) is
 * negotiated, so payloads are plain bytes and RSV bits must be zero.
 *
 * The parser is strict about the client side: unmasked frames, non-final
 * fragmented control frames, reserved opcodes/bits and non-minimal length
 * encodings are reported as protocol errors so the caller can close with
 * 1002. Fragmented data frames are returned with `fin: false` and assembled
 * by the caller (total message size stays bounded there).
 */

export interface ClientFrame {
  opcode: number
  payload: Buffer
  /** FIN bit: false for a fragment that continues in later frames. */
  fin: boolean
}

/** Largest accepted client frame. Replies are tiny JSON objects. */
export const MAX_CLIENT_FRAME_BYTES = 16 * 1024
/** Largest unparsed tail kept for a partially received frame. */
export const MAX_CLIENT_BUFFER_BYTES = 32 * 1024

const DATA_OPCODES = new Set([0x0, 0x1, 0x2])
const CONTROL_OPCODES = new Set([0x8, 0x9, 0xa])

/**
 * Decode every complete frame in `input`. Incomplete trailing bytes are
 * returned as `rest` so the caller can prepend the next socket chunk.
 * @param input - accumulated bytes from one client socket.
 * @returns complete frames, the unread tail, whether a frame exceeded the
 *   limit, and a protocol error message when the bytes violate RFC 6455.
 */
export function parseClientFrames(input: Buffer): {
  frames: ClientFrame[]
  rest: Buffer
  oversized: boolean
  protocolError?: string
} {
  const frames: ClientFrame[] = []
  let offset = 0
  let oversized = false
  let protocolError: string | undefined
  while (offset + 2 <= input.length) {
    const first = input[offset]
    const second = input[offset + 1]
    const fin = (first & 0x80) !== 0
    const rsv = first & 0x70
    const opcode = first & 0x0f
    if (rsv !== 0) {
      protocolError = 'reserved RSV bits set without a negotiated extension'
      break
    }
    if (!DATA_OPCODES.has(opcode) && !CONTROL_OPCODES.has(opcode)) {
      protocolError = `reserved opcode 0x${opcode.toString(16)}`
      break
    }
    if ((second & 0x80) === 0) {
      protocolError = 'client frame is not masked'
      break
    }
    let length = second & 0x7f
    let cursor = offset + 2
    if (length === 126) {
      if (cursor + 2 > input.length) break
      length = input.readUInt16BE(cursor)
      cursor += 2
      if (length < 126) {
        protocolError = 'non-minimal 16-bit length encoding'
        break
      }
    } else if (length === 127) {
      if (cursor + 8 > input.length) break
      const large = input.readBigUInt64BE(cursor)
      cursor += 8
      if (large > BigInt(MAX_CLIENT_FRAME_BYTES)) {
        oversized = true
        break
      }
      if (large < 65536n) {
        protocolError = 'non-minimal 64-bit length encoding'
        break
      }
      length = Number(large)
    }
    if (CONTROL_OPCODES.has(opcode)) {
      if (!fin) {
        protocolError = 'control frames must not be fragmented'
        break
      }
      if (length > 125) {
        protocolError = 'control frame payload exceeds 125 bytes'
        break
      }
    }
    if (length > MAX_CLIENT_FRAME_BYTES) {
      oversized = true
      break
    }
    const maskOffset = cursor
    cursor += 4
    if (cursor + length > input.length) break
    const payload = Buffer.from(input.subarray(cursor, cursor + length))
    for (let index = 0; index < payload.length; index += 1) {
      payload[index] ^= input[maskOffset + (index % 4)]
    }
    frames.push({ opcode, payload, fin })
    offset = cursor + length
  }
  const failed = oversized || protocolError !== undefined
  return {
    frames,
    rest: failed ? Buffer.alloc(0) : input.subarray(offset),
    oversized,
    ...(protocolError === undefined ? {} : { protocolError }),
  }
}
