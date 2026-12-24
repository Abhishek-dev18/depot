import { decompress } from './transport/compression'

/**
 * A look inside a file no element draws: a ZIP's list of contents, the
 * words of an Office document, or plain text that its name did not say
 * was text.
 *
 * Everything found here is printed as characters and never parsed as
 * markup (see preview.ts, rule 2), so guessing at the contents is safe in
 * a way that guessing at a type to render is not. XML goes through
 * DOMParser, which runs nothing and fetches nothing.
 */
export interface Peek {
  /** What it is, for the line above the contents. */
  label: string
  text: string
  /** Set when there is more than was read. */
  cut: boolean
}

/** As much text as a page shows without stalling. */
export const TEXT_SHOWN = 500_000

const MAX_LISTED = 2000
/** The most any one part of an archive may inflate to. */
const MAX_PART = 8_000_000
const MAX_SLIDES = 200

export async function readText(blob: Blob): Promise<{ text: string; cut: boolean }> {
  return { text: await blob.slice(0, TEXT_SHOWN).text(), cut: blob.size > TEXT_SHOWN }
}

export async function peek(blob: Blob, name: string): Promise<Peek | null> {
  const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer())
  if (head[0] === 0x50 && head[1] === 0x4b) {
    try {
      const entries = await zipEntries(blob)
      if (entries) return (await office(blob, entries, name)) ?? listing(entries)
    } catch {
      return null // damaged, or a kind of ZIP this does not read
    }
  }
  if (!looksLikeText(head, blob.size > head.length)) return null
  return { label: 'Shown as text', ...(await readText(blob)) }
}

export function looksLikeText(head: Uint8Array, more: boolean): boolean {
  if (head.length === 0) return false
  let odd = 0
  for (const b of head) {
    if (b === 0) return false
    if (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 27) odd++
  }
  if (odd / head.length > 0.02) return false
  try {
    // `stream` forgives a character cut in half at the end of the sample.
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: more })
    return true
  } catch {
    return false
  }
}

// --- ZIP ---

interface ZipEntry {
  name: string
  size: number
  packed: number
  method: number
  offset: number
}

const view = async (blob: Blob, from: number, to: number) => new DataView(await blob.slice(from, to).arrayBuffer())

/** The archive's own table of contents, which sits at its end. */
async function zipEntries(blob: Blob): Promise<ZipEntry[] | null> {
  const tailFrom = Math.max(0, blob.size - 65_557)
  const tail = await view(blob, tailFrom, blob.size)
  let end = tail.byteLength - 22
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--
  if (end < 0) return null
  const length = tail.getUint32(end + 12, true)
  const start = tail.getUint32(end + 16, true)
  if (length > MAX_PART || start + length > blob.size) return null

  const table = await view(blob, start, start + length)
  const names = new TextDecoder()
  const entries: ZipEntry[] = []
  for (let at = 0; at + 46 <= table.byteLength && table.getUint32(at, true) === 0x02014b50; ) {
    const nameLength = table.getUint16(at + 28, true)
    if (at + 46 + nameLength > table.byteLength) break
    entries.push({
      name: names.decode(new Uint8Array(table.buffer, at + 46, nameLength)),
      method: table.getUint16(at + 10, true),
      packed: table.getUint32(at + 20, true),
      size: table.getUint32(at + 24, true),
      offset: table.getUint32(at + 42, true),
    })
    at += 46 + nameLength + table.getUint16(at + 30, true) + table.getUint16(at + 32, true)
  }
  return entries
}

async function readPart(blob: Blob, entry: ZipEntry): Promise<string> {
  if (entry.size > MAX_PART || entry.packed > MAX_PART) throw new Error('too large to look inside')
  const local = await view(blob, entry.offset, entry.offset + 30)
  const from = entry.offset + 30 + local.getUint16(26, true) + local.getUint16(28, true)
  const bytes = new Uint8Array(await blob.slice(from, from + entry.packed).arrayBuffer())
  if (entry.method !== 0 && entry.method !== 8) throw new Error('packed in a way browsers cannot undo')
  return new TextDecoder().decode(entry.method === 0 ? bytes : await decompress(bytes, MAX_PART))
}

function listing(entries: ZipEntry[]): Peek {
  const files = entries.filter((e) => !e.name.endsWith('/'))
  const shown = files.slice(0, MAX_LISTED)
  const kb = (n: number) => (n < 1000 ? `${n} B` : n < 1e6 ? `${(n / 1000).toFixed(1)} KB` : `${(n / 1e6).toFixed(1)} MB`)
  return {
    label: `${files.length} file${files.length === 1 ? '' : 's'} inside`,
    text: shown.map((e) => `${kb(e.size).padStart(10)}   ${e.name}`).join('\n'),
    cut: shown.length < files.length,
  }
}

// --- Office ---

const elements = (root: Document | Element, name: string) => [...root.getElementsByTagNameNS('*', name)]

/** Each paragraph's words on a line of their own. */
function paragraphs(xml: Document): string {
  return elements(xml, 'p')
    .map((p) => elements(p, 't').map((t) => t.textContent).join(''))
    .join('\n')
}

async function office(blob: Blob, entries: ZipEntry[], name: string): Promise<Peek | null> {
  const part = (path: string) => entries.find((e) => e.name === path)
  const xml = async (e: ZipEntry) => new DOMParser().parseFromString(await readPart(blob, e), 'application/xml')
  const done = (label: string, text: string, cut = false): Peek => ({
    label,
    text: text.slice(0, TEXT_SHOWN),
    cut: cut || text.length > TEXT_SHOWN,
  })
  if (!/\.(docx|docm|pptx|pptm|xlsx|xlsm)$/i.test(name)) return null

  const words = part('word/document.xml')
  if (words) return done('Text only, without its layout or pictures', paragraphs(await xml(words)))

  const slides = entries
    .map((e) => ({ e, n: Number(/^ppt\/slides\/slide(\d+)\.xml$/.exec(e.name)?.[1]) }))
    .filter((s) => s.n > 0)
    .sort((a, b) => a.n - b.n)
  if (slides.length > 0) {
    const read: string[] = []
    for (const s of slides.slice(0, MAX_SLIDES)) read.push(`Slide ${s.n}\n${paragraphs(await xml(s.e))}`)
    return done('Text only, without its layout or pictures', read.join('\n\n'), slides.length > MAX_SLIDES)
  }

  const sheet = part('xl/worksheets/sheet1.xml')
  if (sheet) {
    const strings = part('xl/sharedStrings.xml')
    const shared = strings
      ? elements(await xml(strings), 'si').map((si) => elements(si, 't').map((t) => t.textContent).join(''))
      : []
    const rows = elements(await xml(sheet), 'row').map((row) =>
      elements(row, 'c')
        .map((c) => {
          const value = elements(c, 'v')[0]?.textContent ?? elements(c, 't')[0]?.textContent ?? ''
          return c.getAttribute('t') === 's' ? (shared[Number(value)] ?? '') : value
        })
        .join('\t'),
    )
    return done('First sheet, values only', rows.join('\n'))
  }
  return null
}
