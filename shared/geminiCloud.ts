import { z } from 'zod'
export { httpOrigin } from './httpOrigin.ts'

export const GEMINI_CLOUD_TIMEOUT_MS = 30 * 60_000

export const geminiCloudJobSchema = z.object({
  id: z.uuid(),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  prompt: z.string().min(1).max(500_000),
  system: z.string().min(1).max(500_000),
  maxTurns: z.number().int().min(1).max(200),
})
export type GeminiCloudJob = z.infer<typeof geminiCloudJobSchema>

export const geminiCloudResultSchema = z.object({
  success: z.boolean(),
  text: z.string().max(100_000),
})
