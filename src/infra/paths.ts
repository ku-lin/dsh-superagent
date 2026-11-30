/** Resolves packaged asset paths from either the source tree or the compiled lib/ output. */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

let cached: string | undefined
export function packageRoot(): string {
  if (cached) return cached
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth++) {
    const manifest = join(directory, 'package.json')
    if (existsSync(manifest)) {
      try {
        const name = (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name
        // The scoped publish name (`@<scope>/dsh-superagent`) is the same package; accept it so the exported copy finds
        // its own root just as the unscoped repository does.
        if (name === 'dsh-superagent' || name?.endsWith('/dsh-superagent') === true) return cached = directory
      } catch { /* A foreign package.json on the way up is not this package. */ }
    }
    directory = dirname(directory)
  }
  throw new Error('dsh-superagent package root not found')
}
export const packagePath = (...parts: string[]): string => join(packageRoot(), ...parts)

/**
 * A path a person types into a setting: POSIX (`/x`), drive (`C:\x`, `C:/x`) or UNC (`\\server\share`).
 * Deliberately platform-independent — a settings file written on Windows stays valid on Linux and the other way
 * round — so it does not use `path.isAbsolute`, which answers for the running platform only.
 */
export const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/
