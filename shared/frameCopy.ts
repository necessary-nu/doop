import { z } from 'zod'

/** What the editor says a frame it creates was made from (`copiedFrom` on `POST /api/canvases/:id/frames`):
 *  the frame its undo or redo brings back (`restore`: the one that undo or redo deleted), or the frame it
 *  copies (`frame`: ⌘D, a paste). The server checks the claim before integrations hear of it
 *  (`copySource` in server/actions.ts); one it cannot check makes the frame all the same, as a new one. */
export const frameCopyClaim = z.object({
  frameId: z.string().min(1).max(100),
  reason: z.enum(['restore', 'frame']),
})

export type FrameCopyClaim = z.infer<typeof frameCopyClaim>

/** Why stamped elements landed in a frame from elsewhere:
 *  - `duplicate`: a layer duplicated (⌘D) or ⌥-dragged (in its frame, to another frame, or onto the canvas);
 *  - `paste`: layers pasted (⌘V) or replaced (⇧⌘R) from the element clipboard;
 *  - `move`: a layer dragged to another frame, lifted onto the canvas, or shapes grouped/ungrouped. */
const elementCopyReason = z.enum(['duplicate', 'paste', 'move'])

export type ElementCopyReason = z.infer<typeof elementCopyReason>

const elementCopyEntry = z.object({
  fromFrameId: z.string().min(1).max(100),
  fromElementId: z.string().min(1).max(64),
  toElementId: z.string().min(1).max(64),
})

export type ElementCopyEntry = z.infer<typeof elementCopyEntry>

/** What the editor says stamped elements in a created or updated frame came from (`copiedElements` on
 *  `PATCH /api/frames/:id` and `POST /api/canvases/:id/frames`). Bounded by the 10 MB JSON body limit
 *  and deduplicated per destination element on the server (`elementCopySources` / `tellCopiedElements`
 *  in server/actions.ts), so even large copies and moves stay atomic in one request and queue every
 *  pair strictly before `onFrameWritten`. Invalid or unauthorized entries are dropped without failing
 *  the write. */
export const elementCopyClaim = z.object({
  reason: elementCopyReason,
  elements: z.array(elementCopyEntry).min(1),
})

export type ElementCopyClaim = z.infer<typeof elementCopyClaim>
