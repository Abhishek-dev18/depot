import type { Credential } from '../crypto/credential'
import { idbGet, idbSet } from './idb'

/** Client side: one entry per Depot this browser profile has paired with. */
export interface Pairing {
  depotId: string // base64 DepotIdentity public key
  depotLabel: string
  credential: Credential
  pairedAt: number
}

const KEY = 'client:pairings'

/** Newest first: the page connects to the first of these. */
export async function listPairings(): Promise<Pairing[]> {
  return ((await idbGet<Pairing[]>(KEY)) ?? []).sort((a, b) => b.pairedAt - a.pairedAt)
}

/**
 * Replaces whatever was paired before.
 *
 * A browser works with one phone at a time. Adding to a list whose first
 * entry was the one used meant that pairing a new phone, or the same one
 * after a reinstall, succeeded and then went on waiting for the old one.
 *
 * Renewing the credential of the phone in use comes through here too, and
 * must not undo a pairing made in another tab meanwhile.
 */
export async function savePairing(pairing: Pairing): Promise<void> {
  const [current] = await listPairings()
  if (current && current.depotId !== pairing.depotId && current.pairedAt > pairing.pairedAt) return
  await idbSet(KEY, [pairing])
}

export async function getPairing(depotId: string): Promise<Pairing | undefined> {
  return (await listPairings()).find((p) => p.depotId === depotId)
}
