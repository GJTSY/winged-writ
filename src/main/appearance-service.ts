import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { atomicWriteBytes, ensureDir, pathExists } from '../core/fs-utils.js'
import { BACKGROUNDS_DIR } from '../core/paths.js'

export const MAX_BACKGROUND_BYTES = 8 * 1024 * 1024
export const MAX_BACKGROUND_SOURCE_BYTES = 32 * 1024 * 1024

const BACKGROUND_NAME = /^[a-z0-9][a-z0-9-]*\.(webp|png|jpe?g)$/i

export interface SavedBackground {
  image: string
  hash: string
  size: number
}

export function isBackgroundFileName(value: string): boolean {
  return BACKGROUND_NAME.test(value)
}

function isWebp(payload: Uint8Array): boolean {
  if (payload.length < 16) return false
  const ascii = (offset: number, length: number) =>
    Buffer.from(payload.subarray(offset, offset + length)).toString('ascii')
  return ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP'
}

/**
 * Persists a normalized WebP produced by the renderer.
 * Filenames are content-addressed, so replacing a background never leaves the
 * old file referenced by the config.
 */
export async function saveBackgroundImage(payload: Uint8Array): Promise<SavedBackground> {
  if (payload.byteLength === 0) throw new Error('背景图片为空')
  if (payload.byteLength > MAX_BACKGROUND_BYTES) {
    throw new Error(`背景图片超过 ${Math.round(MAX_BACKGROUND_BYTES / 1024 / 1024)}MB 限制`)
  }
  if (!isWebp(payload)) throw new Error('背景图片格式无效，请选择 PNG/JPEG/WebP 图片')

  const hash = createHash('sha256').update(payload).digest('hex').slice(0, 16)
  const image = `bg-${hash}.webp`
  const file = path.join(BACKGROUNDS_DIR, image)
  await ensureDir(BACKGROUNDS_DIR)
  if (!(await pathExists(file))) {
    await atomicWriteBytes(file, payload)
  }
  return { image, hash, size: payload.byteLength }
}

/** Removes generated background files except the one currently referenced. */
export async function pruneBackgrounds(activeImage: string): Promise<void> {
  await ensureDir(BACKGROUNDS_DIR)
  const entries = await fs.readdir(BACKGROUNDS_DIR, { withFileTypes: true }).catch(() => [])
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && /^bg-[a-f0-9]{8,64}\.(webp|png|jpe?g)$/i.test(entry.name))
      .filter((entry) => entry.name !== activeImage)
      .map((entry) => fs.unlink(path.join(BACKGROUNDS_DIR, entry.name)).catch(() => undefined))
  )
}
