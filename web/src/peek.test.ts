import { describe, expect, it } from 'vitest'
import { peek } from './peek'
// @ts-expect-error a plain script, shared with the browser check
import { zipOf } from '../scripts/zip.mjs'

const blob = (b: Uint8Array | string) => new Blob([typeof b === 'string' ? b : new Uint8Array(b)])

describe('peek', () => {
  it('shows a file with no telling name as text, if it is text', async () => {
    expect((await peek(blob('all: build\n\tgo run .\n'), 'Makefile2'))?.text).toContain('go run')
    expect(await peek(blob(new Uint8Array([0, 1, 2, 3, 255])), 'firmware.bin')).toBeNull()
    expect(await peek(blob(new Uint8Array([0xff, 0xfe, 0x41, 0x80, 0x81])), 'odd')).toBeNull()
  })

  it('lists what is in a ZIP', async () => {
    const got = await peek(blob(zipOf({ 'a/one.txt': 'one', 'two.bin': 'x'.repeat(2500) })), 'things.zip')
    expect(got?.label).toBe('2 files inside')
    expect(got?.text).toMatch(/3 B {3}a\/one\.txt\n +2\.5 KB {3}two\.bin/)
  })

  it('reads the words of a Word document', async () => {
    const xml = '<w:document xmlns:w="urn:w"><w:p><w:r><w:t>Dear </w:t></w:r><w:r><w:t>all,</w:t></w:r></w:p><w:p><w:t>Bye</w:t></w:p></w:document>'
    const got = await peek(blob(zipOf({ 'word/document.xml': xml })), 'letter.docx')
    expect(got?.text).toBe('Dear all,\nBye')
  })

  it('reads the first sheet of a workbook', async () => {
    const got = await peek(
      blob(
        zipOf({
          'xl/sharedStrings.xml': '<sst><si><t>Name</t></si><si><t>Asha</t></si></sst>',
          'xl/worksheets/sheet1.xml':
            '<worksheet><row><c t="s"><v>0</v></c><c><v>7</v></c></row><row><c t="s"><v>1</v></c></row></worksheet>',
        }),
      ),
      'marks.xlsx',
    )
    expect(got?.text).toBe('Name\t7\nAsha')
  })

  it('makes nothing of a damaged ZIP', async () => {
    const whole: Uint8Array = zipOf({ 'a.txt': 'a' })
    expect(await peek(blob(whole.slice(0, 30)), 'cut.zip')).toBeNull()
  })
})
