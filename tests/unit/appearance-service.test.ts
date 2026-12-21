import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-appearance-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')

const {
  MAX_BACKGROUND_BYTES,
  MAX_BACKGROUND_DIMENSION,
  isBackgroundFileName,
  parseWebpDimensions,
  pruneBackgrounds,
  saveBackgroundImage,
  validateBackgroundImage
} = await import('../../src/main/appearance-service')
const { BACKGROUNDS_DIR } = await import('../../src/core/paths')

function makeChunk(fourcc: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.write(fourcc, 0, 4, 'ascii')
  header.writeUInt32LE(data.length, 4)
  const padding = data.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)
  return Buffer.concat([header, data, padding])
}

function makeWebp(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks])
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 4, 'ascii')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

function makeVp8l(width: number, height: number): Buffer {
  const data = Buffer.alloc(5)
  data[0] = 0x2f
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  data.writeUInt32LE(bits >>> 0, 1)
  return makeWebp([makeChunk('VP8L', data)])
}

function makeVp8(width: number, height: number): Buffer {
  const data = Buffer.alloc(10)
  data[3] = 0x9d
  data[4] = 0x01
  data[5] = 0x2a
  data.writeUInt16LE(width & 0x3fff, 6)
  data.writeUInt16LE(height & 0x3fff, 8)
  return makeWebp([makeChunk('VP8 ', data)])
}

function makeVp8x(width: number, height: number): Buffer {
  const data = Buffer.alloc(10)
  const w = width - 1
  const h = height - 1
  data[4] = w & 0xff
  data[5] = (w >>> 8) & 0xff
  data[6] = (w >>> 16) & 0xff
  data[7] = h & 0xff
  data[8] = (h >>> 8) & 0xff
  data[9] = (h >>> 16) & 0xff
  return makeWebp([makeChunk('VP8X', data)])
}

beforeEach(async () => {
  await fs.rm(BACKGROUNDS_DIR, { recursive: true, force: true })
  await fs.mkdir(BACKGROUNDS_DIR, { recursive: true })
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true }).catch(() => undefined)
})

describe('WebP header validation', () => {
  it('parses dimensions from VP8, VP8L and VP8X containers', () => {
    expect(parseWebpDimensions(makeVp8l(320, 180))).toEqual({ width: 320, height: 180 })
    expect(parseWebpDimensions(makeVp8(640, 480))).toEqual({ width: 640, height: 480 })
    expect(parseWebpDimensions(makeVp8x(1920, 1080))).toEqual({ width: 1920, height: 1080 })
    expect(parseWebpDimensions(Buffer.from('not a webp file at all'))).toBeNull()
  })

  it('rejects invalid, oversized and malformed images', async () => {
    await expect(saveBackgroundImage(new Uint8Array())).rejects.toThrow(/为空/)
    await expect(
      saveBackgroundImage(new Uint8Array(MAX_BACKGROUND_BYTES + 1))
    ).rejects.toThrow(/8MB/)
    await expect(
      saveBackgroundImage(new Uint8Array(Buffer.from('plain-text-not-webp')))
    ).rejects.toThrow(/格式无效/)

    // VP8 起始码错误（RIFF 12 字节头 + chunk header 8 + 起始码偏移 3）
    const badVp8 = makeVp8(100, 100)
    badVp8[12 + 8 + 3] = 0x00
    await expect(saveBackgroundImage(new Uint8Array(badVp8))).rejects.toThrow(/无效或已损坏/)

    // VP8 宽高为 0
    const zeroVp8 = makeVp8(0, 100)
    expect(parseWebpDimensions(new Uint8Array(zeroVp8))).toBeNull()

    // 超过单边限制
    const tooWide = makeVp8l(MAX_BACKGROUND_DIMENSION + 1, 100)
    await expect(saveBackgroundImage(new Uint8Array(tooWide))).rejects.toThrow(/尺寸超过/)
    const tooTall = makeVp8x(100, MAX_BACKGROUND_DIMENSION + 1)
    expect(() => validateBackgroundImage(new Uint8Array(tooTall))).toThrow(/尺寸超过/)

    // 边界 2560×2560 允许
    expect(validateBackgroundImage(new Uint8Array(makeVp8l(2560, 2560)))).toEqual({
      width: 2560,
      height: 2560
    })

    // RIFF 长度截断 / 缺少图像块
    const truncated = makeVp8l(100, 100)
    truncated.writeUInt32LE(truncated.length, 4)
    expect(() => validateBackgroundImage(new Uint8Array(truncated))).toThrow(/无效或已损坏/)
    const noImage = makeWebp([makeChunk('EXIF', Buffer.from('abc'))])
    expect(() => validateBackgroundImage(new Uint8Array(noImage))).toThrow(/无效或已损坏/)

    // 不信任调用方声明的 width/height：实际像素过大仍拒绝，声明过大但实际合法仍允许。
    const actualTooLarge = makeVp8l(3000, 100)
    await expect(
      saveBackgroundImage(new Uint8Array(actualTooLarge), { width: 10, height: 10 })
    ).rejects.toThrow(/尺寸超过/)
    const saved = await saveBackgroundImage(new Uint8Array(makeVp8l(120, 80)), {
      width: 99999,
      height: 99999
    })
    expect(saved.image).toMatch(/^bg-[a-f0-9]{16}\.webp$/)
  })
})

describe('background storage and pruning', () => {
  it('saves content-addressed WebP files and prunes old generated files but keeps the active one', async () => {
    const first = await saveBackgroundImage(new Uint8Array(makeVp8l(300, 200)))
    const second = await saveBackgroundImage(new Uint8Array(makeVp8l(400, 300)))
    expect(isBackgroundFileName(first.image)).toBe(true)
    expect(first.image).toMatch(/^bg-[a-f0-9]{16}\.webp$/)
    expect(first.image).not.toBe(second.image)

    const firstAgain = await saveBackgroundImage(new Uint8Array(makeVp8l(300, 200)))
    expect(firstAgain.image).toBe(first.image)

    await fs.writeFile(path.join(BACKGROUNDS_DIR, 'keep-me.webp'), 'user-file')
    await pruneBackgrounds(second.image)
    const remaining = (await fs.readdir(BACKGROUNDS_DIR)).sort()
    expect(remaining).toContain(second.image)
    expect(remaining).toContain('keep-me.webp')
    expect(remaining).not.toContain(first.image)
  })

  it('serializes concurrent saves and prunes without losing the active background', async () => {
    const savedActive = await saveBackgroundImage(new Uint8Array(makeVp8l(200, 100)))
    const pending: Array<Promise<unknown>> = []
    for (let index = 0; index < 6; index += 1) {
      pending.push(saveBackgroundImage(new Uint8Array(makeVp8l(210 + index, 100))))
      pending.push(pruneBackgrounds(savedActive.image))
    }
    await Promise.all(pending)
    await pruneBackgrounds(savedActive.image)
    const remaining = await fs.readdir(BACKGROUNDS_DIR)
    expect(remaining).toEqual([savedActive.image])
  })

  it('handles a missing backgrounds directory when pruning', async () => {
    await fs.rm(BACKGROUNDS_DIR, { recursive: true, force: true })
    await expect(pruneBackgrounds('bg-missing.webp')).resolves.toBeUndefined()
  })
})
