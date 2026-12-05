/* A package with an automation step and nothing to run it: an automation could be saved with a
   step that never runs. */
export default function stepWithoutAction(doop) {
  return {
    id: 'step-without-action',
    automationStep: { schema: doop.zod.object({}) },
  }
}
