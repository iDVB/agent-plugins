import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { RENDER_MAX, renderedBody } from '../core/card-rules.mjs'

export * from '../core/card-rules.mjs'

const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp']
export const SCREENSHOT_MAX = 10 * 1024 * 1024
const UPLOAD_TIMEOUT_MS = 120_000

/**
 * Uploads a screenshot with the repo's own uploader (`board.screenshots.command`) and returns its URL. The
 * command runs from the repo root without a shell, the file's absolute path last; the last line it prints must be
 * an https URL. Nothing is sent to GitHub here.
 */
export function uploadScreenshot(board = {}, root, file, { run = spawnSync } = {}) {
  const cmd = board.screenshots?.command
  if (!cmd)
    throw new Error(
      '--screenshot is not configured: set board.screenshots.command in fleet.config.json (an uploader that prints the image URL)',
    )
  const argv = [cmd].flat().map(String)
  if (!argv.length || !argv[0]) throw new Error('board.screenshots.command is empty')
  const abs = path.resolve(file)
  const ext = path.extname(abs).toLowerCase()
  if (!IMAGE_EXT.includes(ext)) throw new Error(`--screenshot must be ${IMAGE_EXT.join(', ')}`)
  const stat = fs.statSync(abs, { throwIfNoEntry: false })
  if (!stat?.isFile()) throw new Error(`--screenshot ${file} is not a file`)
  if (stat.size > SCREENSHOT_MAX)
    throw new Error(`--screenshot is over ${SCREENSHOT_MAX / 1024 / 1024} MB`)
  const r = run(argv[0], [...argv.slice(1), abs], {
    cwd: root,
    encoding: 'utf8',
    timeout: UPLOAD_TIMEOUT_MS,
  })
  if (r.error || r.status !== 0)
    throw new Error(
      `screenshot upload failed (${r.error?.message ?? `exit ${r.status}`}): ${String(
        r.stderr ?? '',
      )
        .trim()
        .split('\n')
        .pop()}`,
    )
  const url = String(r.stdout ?? '')
    .trim()
    .split('\n')
    .pop()
    ?.trim()
  if (!/^https:\/\/[^\s()<>]+$/.test(url ?? ''))
    throw new Error('the screenshot uploader did not print an https URL as its last line')
  return url
}

/**
 * Runs `board.render` (#309, settings from renderSettings) on `card`: from the repo root without a shell, the card
 * JSON on stdin; its stdout is the Markdown body. Any failure (a timeout, a non-zero exit, nothing printed, too
 * much) is an error, never a fallback to another body.
 */
export function runRender(settings, root, card, { run = spawnSync } = {}) {
  let r
  try {
    r = run(settings.argv[0], settings.argv.slice(1), {
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify(card),
      timeout: settings.timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: RENDER_MAX * 4,
    })
  } catch (err) {
    throw new Error(`board.render failed (${err.message})`)
  }
  if (r.error?.code === 'ETIMEDOUT' || (r.signal && r.status === null))
    throw new Error(`board.render failed (timed out after ${settings.timeoutMs} ms)`)
  if (r.error) throw new Error(`board.render failed (${r.error.message})`)
  if (r.status !== 0) {
    const last = String(r.stderr ?? '')
      .trim()
      .split('\n')
      .pop()
    throw new Error(
      `board.render failed (exit ${r.status}${last ? `: ${last.slice(0, 200)}` : ''})`,
    )
  }
  return renderedBody(r.stdout)
}
