import {
  backgroundMediaUrl,
  backgroundStyleVars,
  pickSeedColor,
  resolveThemeVars,
  type AppearanceConfig,
  type ThemeVars
} from '../../../shared/appearance'

const MAX_EDGE = 2560
const SAMPLE_EDGE = 64

function setVars(vars: ThemeVars): void {
  const root = document.documentElement
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value)
  }
}

export function storedBackgroundUrl(appearance: AppearanceConfig): string | null {
  const { image, hash } = appearance.background
  return backgroundMediaUrl(image, hash)
}

/**
 * Applies theme tokens and backdrop settings. `previewUrl` is a blob URL used
 * while the user is still editing; persisted backgrounds use writ-media://.
 */
export function applyAppearance(appearance: AppearanceConfig, previewUrl?: string | null): void {
  setVars(resolveThemeVars(appearance))
  const url = previewUrl ?? storedBackgroundUrl(appearance)
  setVars(backgroundStyleVars(appearance.background, url))
  document.body.dataset.background = appearance.background.kind
  document.body.dataset.palette = appearance.palette.mode
  document.body.dataset.fit = appearance.background.fit
}

export interface NormalizedBackground {
  blob: Blob
  bytes: Uint8Array
  width: number
  height: number
  seed: string | null
  previewUrl: string
}

function extensionMime(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase()
  switch (ext) {
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'webp':
      return 'image/webp'
    case 'avif':
      return 'image/avif'
    case 'gif':
      return 'image/gif'
    case 'bmp':
      return 'image/bmp'
    default:
      return ''
  }
}

/**
 * Decodes any Chromium-supported image, caps its size, re-encodes it as WebP
 * and extracts a seed color in one pass. Running this in the renderer avoids
 * native image dependencies such as sharp.
 */
export async function normalizeBackgroundFile(input: {
  name: string
  bytes: Uint8Array
}): Promise<NormalizedBackground> {
  const buffer = input.bytes.buffer.slice(
    input.bytes.byteOffset,
    input.bytes.byteOffset + input.bytes.byteLength
  ) as ArrayBuffer
  const blob = new Blob([buffer], { type: extensionMime(input.name) })
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' })
  } catch {
    throw new Error('无法读取这张图片，请换一张 PNG、JPEG 或 WebP')
  }

  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new Error('无法创建图片画布')
    context.drawImage(bitmap, 0, 0, width, height)

    const sample = document.createElement('canvas')
    sample.width = Math.min(SAMPLE_EDGE, width)
    sample.height = Math.min(SAMPLE_EDGE, height)
    const sampleContext = sample.getContext('2d', { willReadFrequently: true })
    if (!sampleContext) throw new Error('无法读取图片像素')
    sampleContext.drawImage(canvas, 0, 0, sample.width, sample.height)
    const pixels = sampleContext.getImageData(0, 0, sample.width, sample.height).data
    const seed = pickSeedColor(pixels, sample.width, sample.height)

    const normalized = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (value) => (value ? resolve(value) : reject(new Error('图片编码失败'))),
        'image/webp',
        0.92
      )
    })
    const bytes = new Uint8Array(await normalized.arrayBuffer())
    return {
      blob: normalized,
      bytes,
      width,
      height,
      seed,
      previewUrl: URL.createObjectURL(normalized)
    }
  } finally {
    bitmap.close()
  }
}

export function releasePreview(url: string | null | undefined): void {
  if (url?.startsWith('blob:')) URL.revokeObjectURL(url)
}
