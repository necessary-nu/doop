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
