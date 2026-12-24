import { useEffect, useRef, useState } from 'react'

/**
 * Files dropped anywhere on the page.
 *
 * The whole window, because a browser's own answer to a file dropped
 * beside a target is to leave the page and open it. Returns whether some
 * are being held over it now.
 */
export function useFileDrop(onDrop: (files: File[], folders: number) => void): boolean {
  const [over, setOver] = useState(false)
  const latest = useRef(onDrop)
  useEffect(() => {
    latest.current = onDrop
  })

  useEffect(() => {
    // Entering a child fires before leaving its parent, so they are counted.
    let depth = 0
    const carriesFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files') === true
    const enter = (e: DragEvent) => {
      if (!carriesFiles(e)) return
      e.preventDefault()
      depth++
      setOver(true)
    }
    const move = (e: DragEvent) => {
      if (!carriesFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const leave = (e: DragEvent) => {
      if (!carriesFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) setOver(false)
    }
    const drop = (e: DragEvent) => {
      if (!carriesFiles(e)) return
      e.preventDefault()
      depth = 0
      setOver(false)
      const files: File[] = []
      let folders = 0
      // A folder comes as a File too, one that cannot be read.
      for (const item of [...(e.dataTransfer?.items ?? [])]) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (item.webkitGetAsEntry?.()?.isDirectory) folders++
        else if (file) files.push(file)
      }
      latest.current(files, folders)
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragover', move)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragover', move)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [])

  return over
}
