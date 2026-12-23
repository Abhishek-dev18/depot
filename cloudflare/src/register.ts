/**
 * Proof that a Depot registering as a depotId holds the key it names
 * (protocol.md §7.1). The same bytes as signal/register.go.
 */

const LABEL = 'depot-signal-register/v1'

export function fromBase64(s: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

/** Unpadded, which is what every implementation here sends. */
export function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, '')
}

export function isDepotId(depotId: string | undefined): depotId is string {
  return !!depotId && fromBase64(depotId)?.length === 32
}

/** §3.3's length-prefixed transcript of the label, the id as sent, and the nonce. */
export function registerSigningBytes(depotId: string, nonce: Uint8Array): Uint8Array {
  const text = new TextEncoder()
  const fields = [text.encode(LABEL), text.encode(depotId), nonce]
  const out = new Uint8Array(fields.reduce((n, f) => n + 2 + f.length, 0))
  let at = 0
  for (const f of fields) {
    new DataView(out.buffer).setUint16(at, f.length)
    out.set(f, at + 2)
    at += 2 + f.length
  }
  return out
}

export async function provesRegistration(
  depotId: string,
  nonce: string | undefined,
  payload: unknown,
): Promise<boolean> {
  const sig = (payload as { sig?: unknown } | null)?.sig
  if (!nonce || typeof sig !== 'string') return false
  const key = fromBase64(depotId)
  const nonceBytes = fromBase64(nonce)
  const sigBytes = fromBase64(sig)
  if (key?.length !== 32 || !nonceBytes || sigBytes?.length !== 64) return false
  try {
    const pub = await crypto.subtle.importKey('raw', key, { name: 'Ed25519' }, false, ['verify'])
    return await crypto.subtle.verify(
      { name: 'Ed25519' },
      pub,
      sigBytes,
      registerSigningBytes(depotId, nonceBytes),
    )
  } catch {
    return false
  }
}
