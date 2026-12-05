// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_VIEW_OPTIONS,
  markersShown,
  parseZoomPercent,
  readViewOptions,
  withMarkersToggled,
  writeViewOptions,
} from '../src/lib/viewOptions'

/**
 * What the canvas draws over the frames (pixel grid, other people's cursors,
 * comment pins, each integration package's element markers): switched by
 * shortcut or from the zoom pill's menu and kept per browser. The menu also
 * takes a typed zoom level.
 */

describe('readViewOptions / writeViewOptions', () => {
  afterEach(() => localStorage.clear())

  it('starts with everything shown', () => {
    expect(readViewOptions()).toEqual(DEFAULT_VIEW_OPTIONS)
    expect(markersShown(readViewOptions(), 'planning')).toBe(true)
  })

  it('round-trips a choice', () => {
    writeViewOptions({ pixelGrid: false, cursors: true, comments: false, hiddenMarkers: ['planning'] })
    expect(readViewOptions()).toEqual({ pixelGrid: false, cursors: true, comments: false, hiddenMarkers: ['planning'] })
  })

  it('falls back field by field on a damaged value', () => {
    localStorage.setItem('doop:view-options', '{"cursors":false,"comments":"no","hiddenMarkers":"planning"}')
    expect(readViewOptions()).toEqual({ pixelGrid: true, cursors: false, comments: true, hiddenMarkers: [] })
    localStorage.setItem('doop:view-options', '{"hiddenMarkers":["planning",3,"l10n"]}')
    expect(readViewOptions().hiddenMarkers).toEqual(['planning', 'l10n'])
    localStorage.setItem('doop:view-options', 'not json')
    expect(readViewOptions()).toEqual(DEFAULT_VIEW_OPTIONS)
  })
})

describe('package markers', () => {
  it('hide and show one package at a time', () => {
    const hidden = withMarkersToggled(DEFAULT_VIEW_OPTIONS, 'planning')
    expect(markersShown(hidden, 'planning')).toBe(false)
    expect(markersShown(hidden, 'l10n')).toBe(true)
    const both = withMarkersToggled(hidden, 'l10n')
    expect(both.hiddenMarkers).toEqual(['planning', 'l10n'])
    const shown = withMarkersToggled(both, 'planning')
    expect(markersShown(shown, 'planning')).toBe(true)
    expect(shown.hiddenMarkers).toEqual(['l10n'])
    expect(shown).toMatchObject({ pixelGrid: true, cursors: true, comments: true })
  })
})

describe('parseZoomPercent', () => {
  it('reads a percentage with or without the sign', () => {
    expect(parseZoomPercent('150')).toBe(1.5)
    expect(parseZoomPercent(' 50 % ')).toBe(0.5)
    expect(parseZoomPercent('12.5%')).toBe(0.125)
  })

  it('refuses anything else', () => {
    for (const text of ['', '%', 'abc', '0', '-50', '1e3', '50%%']) expect(parseZoomPercent(text)).toBeNull()
  })
})
