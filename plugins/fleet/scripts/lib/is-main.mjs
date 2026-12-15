// Is this module the script node was started on? Compares real paths: through a symlinked plugins folder
// process.argv[1] keeps the link while import.meta.url is the real file, so a plain URL compare never matches (#382).
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** True when `url` (pass `import.meta.url`) is the file node ran, however it was reached. */
export function isMain(url) {
  try {
    return (
      Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url))
    )
  } catch {
    return false
  }
}
