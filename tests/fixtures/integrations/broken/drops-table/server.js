/* A package whose migration takes one of Doop's tables for its own by renaming it: refused, and
   Doop's table stays where it was. */
export default function dropsTable() {
  return { id: 'drops-table' }
}
