import { toBase64 } from '../crypto/codec'
import { sodium } from '../crypto/sodium'
import { DEFAULT_CDC_PARAMS, findCutLength, type CdcParams } from './chunker'

export interface ChunkInfo {
  index: number
  offset: number
  length: number
  hash: string // base64 BLAKE2b-32
}

/** protocol.md §5.7 MANIFEST. */
export interface Manifest {
  transferId: number
  name: string
  size: number
  chunkCount: number
  chunks: ChunkInfo[]
  fileHash: string // base64 BLAKE2b-32 of the whole file
}

export async function hashBytes(bytes: Uint8Array): Promise<string> {
  const s = await sodium()
  return toBase64(s.crypto_generichash(32, bytes, null))
}

/** Hands the thread back so the page can paint, without a timer's throttling in a hidden tab. */
function breathe(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      port1.close()
      resolve()
    }
    port2.postMessage(null)
  })
}

/** How long to work before handing the thread back. */
const WORK_SLICE_MS = 30

/**
 * Reads the whole file: finds its pieces and hashes each, and the file.
 *
 * One pass, in slices, because a gigabyte takes seconds and the page has
 * to be able to say so while it happens.
 */
export async function buildManifest(
  transferId: number,
  name: string,
  bytes: Uint8Array,
  cdcParams: CdcParams = DEFAULT_CDC_PARAMS,
  onProgress: (bytesDone: number) => void = () => {},
): Promise<Manifest> {
  const s = await sodium()
  const whole = s.crypto_generichash_init(null, 32)
  const chunks: ChunkInfo[] = []
  let offset = 0
  let sliceStarted = performance.now()
  while (offset < bytes.length) {
    const length = findCutLength(bytes.subarray(offset), cdcParams)
    const chunk = bytes.subarray(offset, offset + length)
    s.crypto_generichash_update(whole, chunk)
    chunks.push({ index: chunks.length, offset, length, hash: toBase64(s.crypto_generichash(32, chunk, null)) })
    offset += length
    if (performance.now() - sliceStarted > WORK_SLICE_MS) {
      onProgress(offset)
      await breathe()
      sliceStarted = performance.now()
    }
  }
  const fileHash = toBase64(s.crypto_generichash_final(whole, 32))
  return { transferId, name, size: bytes.length, chunkCount: chunks.length, chunks, fileHash }
}
