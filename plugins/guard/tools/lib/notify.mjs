/**
 * A macOS notification, so a prompt meant for the person (a Doppler login code, "copy the value for X") reaches
 * them even when an agent ran the command and its output sits collapsed in a transcript. Best effort: never
 * throws, never blocks long. Off with SECRET_NOTIFY=0. Never pass a secret value.
 */
import { spawnSync } from 'node:child_process'

export function notify(title, message) {
  if (process.env.SECRET_NOTIFY === '0' || process.platform !== 'darwin') return false
  // argv, not string interpolation: a title can't break out of the AppleScript.
  const r = spawnSync(
    'osascript',
    ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"', '-e', 'end run', String(title), String(message)],
    { stdio: 'ignore', timeout: 5000 },
  )
  return r.status === 0
}
