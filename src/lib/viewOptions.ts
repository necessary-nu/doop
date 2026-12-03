/* What the canvas draws over the frames, each switched from the zoom pill's
   menu or its shortcut (bound in the action registry), and remembered per
   browser:
   - pixelGrid (⇧'): the hairline grid that fades in from 300%
   - cursors (⌘⌥\ / Ctrl+Alt+\): everyone else's pointer
   - comments (⇧C): the comment pins; the Comment tool still shows them
   - hiddenMarkers: the integration packages whose element markers are off,
     one switch per package (from the zoom pill's menu only), since each
     package's markers say something different (a ticket, a language) */

export interface ViewOptions {
  pixelGrid: boolean
  cursors: boolean
  comments: boolean
  /** ids of the packages whose markers are hidden: one installed later shows its markers */
  hiddenMarkers: readonly string[]
}

/** The on/off switches among the view options. */
export type ViewOption = 'pixelGrid' | 'cursors' | 'comments'

const SWITCHES: readonly ViewOption[] = ['pixelGrid', 'cursors', 'comments']

export const DEFAULT_VIEW_OPTIONS: ViewOptions = { pixelGrid: true, cursors: true, comments: true, hiddenMarkers: [] }

const VIEW_OPTIONS_KEY = 'doop:view-options'

export function readViewOptions(): ViewOptions {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(VIEW_OPTIONS_KEY) ?? '{}')
    if (!stored || typeof stored !== 'object') return DEFAULT_VIEW_OPTIONS
    const options = { ...DEFAULT_VIEW_OPTIONS }
    for (const name of SWITCHES) {
      const value = (stored as Record<string, unknown>)[name]
      if (typeof value === 'boolean') options[name] = value
    }
    const hidden = (stored as Record<string, unknown>).hiddenMarkers
    if (Array.isArray(hidden)) options.hiddenMarkers = hidden.filter((id) => typeof id === 'string')
    return options
  } catch {
    return DEFAULT_VIEW_OPTIONS
  }
}

export function writeViewOptions(options: ViewOptions) {
  try {
    localStorage.setItem(VIEW_OPTIONS_KEY, JSON.stringify(options))
  } catch {
    /* private mode: the choice just doesn't stick */
  }
}

/** Whether the canvas draws the markers of the package `id`. */
export function markersShown(options: ViewOptions, id: string): boolean {
  return !options.hiddenMarkers.includes(id)
}

/** The options with the markers of the package `id` hidden if they were shown, shown if hidden. */
export function withMarkersToggled(options: ViewOptions, id: string): ViewOptions {
  const hiddenMarkers = markersShown(options, id)
    ? [...options.hiddenMarkers, id]
    : options.hiddenMarkers.filter((hidden) => hidden !== id)
  return { ...options, hiddenMarkers }
}

/** A typed zoom level ("150", "150%", "33.3 %") as a zoom factor, or null
 *  when it is not a positive number. */
export function parseZoomPercent(text: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*%?\s*$/.exec(text)
  if (!match) return null
  const percent = Number(match[1])
  return percent > 0 ? percent / 100 : null
}
