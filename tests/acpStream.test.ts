import { describe, expect, it } from 'vitest'
import { readAcpStream } from '../server/acpRuns.ts'
import type { AcpEvent } from '../shared/acp.ts'

const runId = '1b088126-e936-4339-8c2a-e0593b629865'
const event: AcpEvent = { version: 1, runId, sequence: 1, payload: { kind: 'result', success: true, text: 'Done' } }
function stream(parts: string[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part))
      controller.close()
    },
  })
}
describe('ACP worker stream', () => {
  it('accepts a bounded result whose characters expand under JSON escaping', async () => {
    const text = '\n'.repeat(100_000)
    const line = JSON.stringify({ ...event, payload: { kind: 'result', success: true, text } }) + '\n'
    expect(await readAcpStream(stream([line]), runId, () => {})).toEqual({ success: true, text })
  })
  it('reads split frames and heartbeats', async () => {
    const line = JSON.stringify(event) + '\n'
    expect(await readAcpStream(stream(['\n', line.slice(0, 9), line.slice(9), '\n']), runId, () => {})).toEqual({
      success: true,
      text: 'Done',
    })
  })
  it.each(['missing', 'invalid', 'oversized', 'sequence', 'wrong-run', 'duplicate'])(
    'rejects %s without accepting an incomplete outcome',
    async (scenario) => {
      const line = JSON.stringify(event) + '\n'
      const text =
        scenario === 'missing'
          ? ''
          : scenario === 'invalid'
            ? 'not-json\n'
            : scenario === 'oversized'
              ? 'x'.repeat(1_000_001)
              : scenario === 'sequence'
                ? JSON.stringify({ ...event, sequence: 2 }) + '\n'
                : scenario === 'wrong-run'
                  ? JSON.stringify({ ...event, runId: '1b088126-e936-4339-8c2a-e0593b629866' }) + '\n'
                  : line + line
      await expect(readAcpStream(stream([text]), runId, () => {})).rejects.toThrow()
    },
  )
})
