// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runInThisContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { isElementId } from '../shared/elementId.ts'

const IOS_SCRIPT = path.resolve('ios/Doop/SelectionDOM.js')
const ANDROID_SCRIPT = path.resolve('android/app/src/main/assets/SelectionDOM.js')

interface EditResult {
  html: string
  copiedIds: { fromElementId: string; toElementId: string }[]
}

function loadSelectionDom(file: string) {
  runInThisContext(readFileSync(file, 'utf8'), { filename: file })
  return {
    editSelection: (
      globalThis as unknown as {
        doopEditSelection: (html: string, selector: string, action: string, markup?: string) => string
      }
    ).doopEditSelection,
    editSelectionWithIds: (
      globalThis as unknown as {
        doopEditSelectionWithIds: (html: string, selector: string, action: string, markup?: string) => EditResult
      }
    ).doopEditSelectionWithIds,
  }
}

describe('native SelectionDOM.js (iOS & Android)', () => {
  it('keeps iOS and Android copies identical', () => {
    expect(readFileSync(IOS_SCRIPT, 'utf8')).toBe(readFileSync(ANDROID_SCRIPT, 'utf8'))
  })

  it('remaps valid data-doop-id attributes to fresh element ids on duplicate and paste, and strips invalid ones', () => {
    const { editSelection, editSelectionWithIds } = loadSelectionDom(IOS_SCRIPT)
    const docHtml =
      '<!doctype html><html><body><div id="card" data-doop-id="abc123"><h1 data-doop-id="def456">Hello</h1><span data-doop-id="not-valid">Bad</span></div></body></html>'

    const dup = editSelectionWithIds(docHtml, 'body > div:nth-of-type(1)', 'duplicate', '')
    expect(dup.copiedIds).toHaveLength(2)
    expect(dup.copiedIds[0]!.fromElementId).toBe('abc123')
    expect(dup.copiedIds[1]!.fromElementId).toBe('def456')
    for (const pair of dup.copiedIds) {
      expect(isElementId(pair.toElementId)).toBe(true)
      expect(pair.toElementId).not.toBe(pair.fromElementId)
    }
    expect(dup.copiedIds[0]!.toElementId).not.toBe(dup.copiedIds[1]!.toElementId)

    const parsed = new DOMParser().parseFromString(dup.html, 'text/html')
    const divs = [...parsed.querySelectorAll('body > div')]
    expect(divs).toHaveLength(2)
    expect(divs[0]!.getAttribute('data-doop-id')).toBe('abc123')
    expect(divs[1]!.getAttribute('data-doop-id')).toBe(dup.copiedIds[0]!.toElementId)
    expect(divs[1]!.querySelector('h1')!.getAttribute('data-doop-id')).toBe(dup.copiedIds[1]!.toElementId)
    expect(divs[1]!.querySelector('span')!.hasAttribute('data-doop-id')).toBe(false)

    const copied = editSelection(docHtml, 'body > div:nth-of-type(1)', 'copy', '')
    const pasted = editSelectionWithIds(
      '<!doctype html><html><body><p data-doop-id="abc123">Existing</p></body></html>',
      'body > p:nth-of-type(1)',
      'paste',
      copied,
    )
    expect(pasted.copiedIds).toHaveLength(2)
    expect(pasted.copiedIds[0]!.toElementId).not.toBe('abc123')
    expect(isElementId(pasted.copiedIds[0]!.toElementId)).toBe(true)

    const deleted = editSelectionWithIds(docHtml, 'body > div:nth-of-type(1)', 'delete', '')
    expect(deleted.copiedIds).toEqual([])
  })
})
