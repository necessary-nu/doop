/* A package whose tool registration throws an error of its own, which names a path on the server:
   refused, and only the instance's admins are told what it said. */
export default function throwingTools() {
  return {
    id: 'throwing-tools',
    registerMcpTools() {
      throw new Error('cannot read /srv/doop-integrations/throwing-tools/tools.json')
    },
  }
}
