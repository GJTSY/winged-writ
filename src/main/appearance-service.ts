import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { atomicWriteBytes, ensureDir, pathExists } from '../core/fs-utils.js'
import { BACKGROUNDS_DIR } from '../core/paths.js'

export const MAX_BACKGROUND_BYTES = 8 * 1024 * 1024
export const MAX_BACKGROUND_SOURCE_BYTES = 32 * 1024 * 1024
export const MAX_BACKGROUND_DIMENSION = 2560
export const MAX_BACKGROUND_PIXELS = MAX_BACKGROUND_DIMENSION * MAX_BACKGROUND_DIMENSION

const BACKGROUND_NAME = /^[a-z0-9][a-z0-9-]*\.(webp|png|jpe?g)$/i
const GENERATED_BACKGROUND_NAME = /^bg-[a-f0-9]{8,64}\.(webp|png|jpe?g)$/i

export interface SavedBackground {
  image: string
  hash: string
  size: number
}

export interface WebpDimensions {
  width: number
  height: number
}

export function isBackgroundFileName(value: string): boolean {
  return BACKGROUND_NAME.test(value)
}

function ascii(payload: Uint8Array, offset: number, length: number): string {
  let result = ''
  for (let index = 0; index < length; index += 1) {
    result += String.fromCharCode(payload[offset + index] ?? 0)
  }
  return result
}

function u16le(payload: Uint8Array, offset: number): number {
  return (payload[offset] ?? 0) | ((payload[offset + 1] ?? 0) << 8)
}

function u24le(payload: Uint8Array, offset: number): number {
  return (
    (payload[offset] ?? 0) |
    ((payload[offset + 1] ?? 0) << 8) |
    ((payload[offset + 2] ?? 0) << 16)
  )
}

function u32le(payload: Uint8Array, offset: number): number {
  return (
    ((payload[offset] ?? 0) |
      ((payload[offset + 1] ?? 0) << 8) |
      ((payload[offset + 2] ?? 0) << 16) |
      ((payload[offset + 3] ?? 0) << 24)) >>>
    0
  )
}

function isWebp(payload: Uint8Array): boolean {
  if (payload.length < 16) return false
  return ascii(payload, 0, 4) === 'RIFF' && ascii(payload, 8, 4) === 'WEBP'
}

/**
 * 独立解析 WebP 容器头与尺寸（VP8 / VP8L / VP8X），不信任渲染层传入的 width/height。
 * 返回 null 表示非 WebP、结构损坏或尺寸字段无效。
 */
export function parseWebpDimensions(payload: Uint8Array): WebpDimensions | null {
  if (!isWebp(payload)) return null
  const riffSize = u32le(payload, 4)
  if (riffSize < 4 || riffSize + 8 > payload.byteLength) return null
  const end = Math.min(payload.byteLength, riffSize + 8)
  let offset = 12
  while (offset + 8 <= end) {
    const fourcc = ascii(payload, offset, 4)
    const chunkSize = u32le(payload, offset + 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + chunkSize
    if (dataEnd > end) return null

    if (fourcc === 'VP8X') {
      if (chunkSize < 10) return null
      const width = u24le(payload, dataStart + 4) + 1
      const height = u24le(payload, dataStart + 7) + 1
      if (width <= 0 || height <= 0) return null
      return { width, height }
    }
    if (fourcc === 'VP8L') {
      if (chunkSize < 5) return null
      if (payload[dataStart] !== 0x2f) return null
      const bits = u32le(payload, dataStart + 1)
      if (((bits >>> 29) & 0x7) !== 0) return null
      const width = (bits & 0x3fff) + 1
      const height = ((bits >>> 14) & 0x3fff) + 1
      return { width, height }
    }
    if (fourcc === 'VP8 ') {
      if (chunkSize < 10) return null
      // VP8 关键帧起始码 0x9d 0x01 0x2a；width/height 为 14 位（高 2 位是缩放）。
      if (
        payload[dataStart + 3] !== 0x9d ||
        payload[dataStart + 4] !== 0x01 ||
        payload[dataStart + 5] !== 0x2a
      ) {
        return null
      }
      const width = u16le(payload, dataStart + 6) & 0x3fff
      const height = u16le(payload, dataStart + 8) & 0x3fff
      if (width <= 0 || height <= 0) return null
      return { width, height }
    }
    offset = dataEnd + (chunkSize & 1)
  }
  return null
}

/** 校验归一化背景图，返回从容器解析出的真实尺寸。 */
export function validateBackgroundImage(payload: Uint8Array): WebpDimensions {
  if (payload.byteLength === 0) throw new Error('背景图片为空')
  if (payload.byteLength > MAX_BACKGROUND_BYTES) {
    throw new Error(`背景图片超过 ${Math.round(MAX_BACKGROUND_BYTES / 1024 / 1024)}MB 限制`)
  }
  const dimensions = parseWebpDimensions(payload)
  if (!dimensions) {
    if (!isWebp(payload)) throw new Error('背景图片格式无效，请选择 PNG/JPEG/WebP 图片')
    throw new Error('背景图片数据无效或已损坏')
  }
  if (
    dimensions.width > MAX_BACKGROUND_DIMENSION ||
    dimensions.height > MAX_BACKGROUND_DIMENSION ||
    dimensions.width * dimensions.height > MAX_BACKGROUND_PIXELS
  ) {
    throw new Error(`背景图片尺寸超过 ${MAX_BACKGROUND_DIMENSION}×${MAX_BACKGROUND_DIMENSION} 限制`)
  }
  return dimensions
}

// 进程内串行队列：saveBackgroundImage 与 pruneBackgrounds 不并发交错，避免清理误删刚保存/活跃文件。
let appearanceQueue: Promise<void> = Promise.resolve()

function enqueueAppearance<T>(task: () => Promise<T>): Promise<T> {
  const run = appearanceQueue.then(task, task)
  appearanceQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/**
 * Persists a normalized WebP produced by the renderer.
 * 主进程独立校验 WebP 容器与尺寸（忽略调用方声称的 width/height）；
 * 文件名内容寻址，替换背景不会留下对旧文件的引用。
 */
export async function saveBackgroundImage(
  payload: Uint8Array,
  _claimedDimensions?: { width?: unknown; height?: unknown }
): Promise<SavedBackground> {
  validateBackgroundImage(payload)
  return enqueueAppearance(async () => {
    const hash = createHash('sha256').update(payload).digest('hex').slice(0, 16)
    const image = `bg-${hash}.webp`
    const file = path.join(BACKGROUNDS_DIR, image)
    await ensureDir(BACKGROUNDS_DIR)
    if (!(await pathExists(file))) {
      await atomicWriteBytes(file, payload)
    }
    return { image, hash, size: payload.byteLength }
  })
}

/** Removes generated background files except the one currently referenced. */
export async function pruneBackgrounds(activeImage: string): Promise<void> {
  return enqueueAppearance(async () => {
    await ensureDir(BACKGROUNDS_DIR)
    const entries = await fs.readdir(BACKGROUNDS_DIR, { withFileTypes: true }).catch(() => [])
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && GENERATED_BACKGROUND_NAME.test(entry.name))
        .filter((entry) => entry.name !== activeImage)
        .map((entry) => fs.unlink(path.join(BACKGROUNDS_DIR, entry.name)).catch(() => undefined))
    )
  })
}
