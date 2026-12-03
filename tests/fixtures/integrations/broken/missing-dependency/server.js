/* A package built without bundling a dependency: Node's import error names the folder it was
   mounted in, which only the instance's admins are shown. */
import 'missing-dependency-of-the-package'

export default function missingDependency() {
  return { id: 'missing-dependency' }
}
