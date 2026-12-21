/**
 * Appearance model and color maths shared by the main process and renderer.
 *
 * Everything in this module is pure TypeScript: no Electron, DOM or Node APIs,
 * so it can be unit-tested and reused from GUI, CLI and API code.
 */

export type BackgroundKind = 'none' | 'solid' | 'gradient' | 'image'
export type BackgroundFit = 'cover' | 'contain' | 'tile'
export type PaletteMode = 'auto' | 'classic' | 'manual'

export interface BackgroundConfig {
  kind: BackgroundKind
  color: string
  color2: string
  image: string
  hash: string
  fit: BackgroundFit
  blur: number
  dim: number
  brightness: number
  saturation: number
}

export interface PaletteConfig {
  mode: PaletteMode
  seed: string
}

export interface AppearanceConfig {
  background: BackgroundConfig
  palette: PaletteConfig
}

export const DEFAULT_BACKGROUND: BackgroundConfig = {
  kind: 'none',
  color: '#0b1220',
  color2: '#1a1030',
  image: '',
  hash: '',
  fit: 'cover',
  blur: 0,
  dim: 55,
  brightness: 100,
  saturation: 100
}

export const DEFAULT_PALETTE: PaletteConfig = {
  mode: 'classic',
  seed: '#67e8f9'
}

export const DEFAULT_APPEARANCE: AppearanceConfig = {
  background: { ...DEFAULT_BACKGROUND },
  palette: { ...DEFAULT_PALETTE }
}

export const CLASSIC_SEED = '#67e8f9'

export type ThemeVars = Record<string, string>

/* ------------------------------------------------------------------ */
/* sRGB / OKLab / OKLCH                                                */
/* ------------------------------------------------------------------ */

export interface Rgb {
  r: number
  g: number
  b: number
}

export interface Oklch {
  l: number
  c: number
  h: number
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

export function normalizeHex(value: string | null | undefined): string | null {
  if (!value) return null
  const raw = value.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(raw)) {
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`.toLowerCase()
  }
  if (/^[0-9a-f]{6}$/i.test(raw)) return `#${raw.toLowerCase()}`
  return null
}

export function hexToRgb(hex: string): Rgb {
  const normalized = normalizeHex(hex) ?? '#000000'
  return {
    r: Number.parseInt(normalized.slice(1, 3), 16),
    g: Number.parseInt(normalized.slice(3, 5), 16),
    b: Number.parseInt(normalized.slice(5, 7), 16)
  }
}

export function rgbToHex(rgb: Rgb): string {
  const part = (value: number) =>
    Math.round(clamp(value, 0, 255)).toString(16).padStart(2, '0')
  return `#${part(rgb.r)}${part(rgb.g)}${part(rgb.b)}`
}

export function rgbChannels(hex: string): string {
  const rgb = hexToRgb(hex)
  return `${rgb.r} ${rgb.g} ${rgb.b}`
}

function srgbChannelToLinear(value: number): number {
  const channel = value / 255
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

function linearChannelToSrgb(value: number): number {
  const channel = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055
  return channel * 255
}

function linearRgbToOklab(r: number, g: number, b: number): { l: number; a: number; b: number } {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b

  const lRoot = Math.cbrt(l)
  const mRoot = Math.cbrt(m)
  const sRoot = Math.cbrt(s)

  return {
    l: 0.2104542553 * lRoot + 0.793617785 * mRoot - 0.0040720468 * sRoot,
    a: 1.9779984951 * lRoot - 2.428592205 * mRoot + 0.4505937099 * sRoot,
    b: 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.808675766 * sRoot
  }
}

function oklabToLinearRgb(l: number, a: number, b: number): { r: number; g: number; b: number } {
  const lRoot = l + 0.3963377774 * a + 0.2158037573 * b
  const mRoot = l - 0.1055613458 * a - 0.0638541728 * b
  const sRoot = l - 0.0894841775 * a - 1.291485548 * b

  const l3 = lRoot ** 3
  const m3 = mRoot ** 3
  const s3 = sRoot ** 3

  return {
    r: 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    g: -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    b: -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3
  }
}

export function hexToOklch(hex: string): Oklch {
  const rgb = hexToRgb(hex)
  const lab = linearRgbToOklab(
    srgbChannelToLinear(rgb.r),
    srgbChannelToLinear(rgb.g),
    srgbChannelToLinear(rgb.b)
  )
  const c = Math.sqrt(lab.a ** 2 + lab.b ** 2)
  let h = (Math.atan2(lab.b, lab.a) * 180) / Math.PI
  if (h < 0) h += 360
  return { l: lab.l, c, h }
}

function oklchToRgbRaw(l: number, c: number, h: number): { r: number; g: number; b: number } {
  const radians = (h * Math.PI) / 180
  const a = Math.cos(radians) * c
  const b = Math.sin(radians) * c
  const linear = oklabToLinearRgb(l, a, b)
  return {
    r: linearChannelToSrgb(linear.r),
    g: linearChannelToSrgb(linear.g),
    b: linearChannelToSrgb(linear.b)
  }
}

export function oklchToHex(l: number, c: number, h: number): string {
  let chroma = Math.max(0, c)
  const hue = ((h % 360) + 360) % 360
  for (let attempt = 0; attempt < 28; attempt += 1) {
    const rgb = oklchToRgbRaw(clamp(l, 0, 1), chroma, hue)
    if (rgb.r >= -0.5 && rgb.r <= 255.5 && rgb.g >= -0.5 && rgb.g <= 255.5 && rgb.b >= -0.5 && rgb.b <= 255.5) {
      return rgbToHex(rgb)
    }
    chroma *= 0.88
  }
  return rgbToHex(oklchToRgbRaw(clamp(l, 0, 1), 0, hue))
}

export function relativeLuminance(hex: string): number {
  const rgb = hexToRgb(hex)
  const r = srgbChannelToLinear(rgb.r)
  const g = srgbChannelToLinear(rgb.g)
  const b = srgbChannelToLinear(rgb.b)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(first: string, second: string): number {
  const a = relativeLuminance(first)
  const b = relativeLuminance(second)
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return (lighter + 0.05) / (darker + 0.05)
}

/* ------------------------------------------------------------------ */
/* Seed extraction                                                     */
/* ------------------------------------------------------------------ */

interface ColorBin {
  count: number
  weight: number
  r: number
  g: number
  b: number
}

/**
 * Picks a vivid, mid-tone seed color from RGBA pixel data.
 *
 * The input is usually a downscaled (64x64) sample, so a simple 4-bit
 * histogram is accurate enough and keeps the renderer free of dependencies.
 * Returns null for grayscale / nearly transparent images.
 */
export function pickSeedColor(
  pixels: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): string | null {
  const total = Math.min(Math.floor(pixels.length / 4), Math.max(0, width * height))
  if (total <= 0) return null

  const bins = new Map<number, ColorBin>()
  let coloredWeight = 0

  for (let index = 0; index < total; index += 1) {
    const offset = index * 4
    const alpha = pixels[offset + 3]
    if (alpha < 200) continue
    const r = pixels[offset]
    const g = pixels[offset + 1]
    const b = pixels[offset + 2]
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    const saturation = max === 0 ? 0 : (max - min) / max
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
    if (luma < 16 || luma > 244) continue
    if (saturation < 0.12) continue

    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)
    const current = bins.get(key)
    const weight = 1 + saturation * 4.5
    coloredWeight += weight
    if (current) {
      current.count += 1
      current.weight += weight
      current.r += r
      current.g += g
      current.b += b
    } else {
      bins.set(key, { count: 1, weight, r, g, b })
    }
  }

  if (coloredWeight < total * 0.02 || bins.size === 0) return null

  let best: ColorBin | null = null
  for (const bin of bins.values()) {
    if (!best || bin.weight > best.weight) best = bin
  }
  if (!best) return null

  const center = {
    r: best.r / best.count,
    g: best.g / best.count,
    b: best.b / best.count
  }

  // Refine the selected bin with nearby pixels from the full sample.
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let sumWeight = 0
  for (let index = 0; index < total; index += 1) {
    const offset = index * 4
    if (pixels[offset + 3] < 200) continue
    const r = pixels[offset]
    const g = pixels[offset + 1]
    const b = pixels[offset + 2]
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    const saturation = max === 0 ? 0 : (max - min) / max
    if (saturation < 0.08) continue
    const distance = (r - center.r) ** 2 + (g - center.g) ** 2 + (b - center.b) ** 2
    if (distance > 58 * 58) continue
    const weight = 1 + saturation
    sumR += r * weight
    sumG += g * weight
    sumB += b * weight
    sumWeight += weight
  }

  if (sumWeight === 0) return rgbToHex(center)
  return rgbToHex({
    r: sumR / sumWeight,
    g: sumG / sumWeight,
    b: sumB / sumWeight
  })
}

/* ------------------------------------------------------------------ */
/* Theme derivation                                                    */
/* ------------------------------------------------------------------ */

export interface ThemeOptions {
  hasBackground?: boolean
}

export const CLASSIC_THEME: ThemeVars = {
  '--bg-rgb': '7 9 13',
  '--bg-elevated-rgb': '11 15 22',
  '--panel-rgb': '17 23 33',
  '--panel-alpha': '0.86',
  '--panel-strong-rgb': '17 24 35',
  '--panel-soft-rgb': '25 33 47',
  '--sidebar-rgb': '8 12 18',
  '--sidebar-alpha': '0.72',
  '--input-rgb': '7 10 15',
  '--input-alpha': '0.66',
  '--modal-rgb': '13 19 28',
  '--card-rgb': '20 27 39',
  '--card-hover-rgb': '24 32 46',
  '--detail-a-rgb': '15 25 36',
  '--detail-b-rgb': '10 15 23',
  '--toast-rgb': '14 20 29',
  '--hero-rgb': '15 21 31',
  '--code-rgb': '8 12 18',
  '--slate-rgb': '148 163 184',
  '--border-base-rgb': '148 163 184',
  '--text-rgb': '231 238 248',
  '--text-soft-rgb': '194 204 218',
  '--muted-rgb': '132 146 166',
  '--muted-2-rgb': '100 113 135',
  '--accent-rgb': '103 232 249',
  '--accent-strong-rgb': '34 211 238',
  '--accent-bright': '#a5f3fc',
  '--secondary-rgb': '167 139 250',
  '--secondary-strong-rgb': '139 92 246',
  '--secondary-bright': '#ddd6fe',
  '--brand-a-rgb': '103 232 249',
  '--brand-b-rgb': '139 92 246',
  '--primary-a-rgb': '103 232 249',
  '--primary-b-rgb': '45 212 191',
  '--primary-bright': '#5eead4',
  '--green-rgb': '52 211 153',
  '--green-bright': '#a7f3d0',
  '--amber-rgb': '251 191 36',
  '--amber-bright': '#fde68a',
  '--red-rgb': '251 113 133',
  '--red-bright': '#fecdd3',
  '--on-accent': '#041015'
}

function themeFromSeed(seedHex: string, options: ThemeOptions = {}): ThemeVars {
  const seed = hexToOklch(seedHex)
  const hasBackground = options.hasBackground ?? false
  const hue = seed.h

  // A nearly gray image cannot produce a meaningful accent.
  if (seed.c < 0.03) {
    return {
      ...CLASSIC_THEME,
      '--panel-alpha': hasBackground ? '0.9' : CLASSIC_THEME['--panel-alpha'],
      '--sidebar-alpha': hasBackground ? '0.82' : CLASSIC_THEME['--sidebar-alpha']
    }
  }

  const accentChroma = clamp(seed.c, 0.075, 0.145)
  const accent = oklchToHex(0.79, accentChroma, hue)
  const accentStrong = oklchToHex(0.71, clamp(accentChroma + 0.02, 0.08, 0.16), hue)
  const accentBright = oklchToHex(0.9, clamp(accentChroma * 0.58, 0.03, 0.085), hue)

  const bg = oklchToHex(0.1, clamp(seed.c * 0.2, 0.004, 0.026), hue)
  const bgElevated = oklchToHex(0.125, clamp(seed.c * 0.22, 0.004, 0.03), hue)
  const panel = oklchToHex(0.166, clamp(seed.c * 0.25, 0.005, 0.034), hue)
  const panelStrong = oklchToHex(0.186, clamp(seed.c * 0.24, 0.005, 0.032), hue)
  const panelSoft = oklchToHex(0.215, clamp(seed.c * 0.22, 0.004, 0.03), hue)

  const secondaryHue = hue + 56
  const secondary = oklchToHex(0.76, clamp(accentChroma * 0.92, 0.065, 0.13), secondaryHue)
  const secondaryStrong = oklchToHex(0.66, clamp(accentChroma * 0.95, 0.07, 0.14), secondaryHue)
  const secondaryBright = oklchToHex(0.88, clamp(accentChroma * 0.6, 0.035, 0.09), secondaryHue)

  const text = oklchToHex(0.94, 0.008, hue)
  const textSoft = oklchToHex(0.84, 0.012, hue)
  const muted = oklchToHex(0.66, 0.016, hue)
  const muted2 = oklchToHex(0.53, 0.016, hue)
  const slate = oklchToHex(0.7, 0.02, hue)
  const borderBase = oklchToHex(0.62, 0.018, hue)

  const primarySecond = oklchToHex(0.78, clamp(accentChroma * 0.8, 0.055, 0.115), hue - 28)

  return {
    '--bg-rgb': rgbChannels(bg),
    '--bg-elevated-rgb': rgbChannels(bgElevated),
    '--panel-rgb': rgbChannels(panel),
    '--panel-alpha': hasBackground ? '0.9' : '0.86',
    '--panel-strong-rgb': rgbChannels(panelStrong),
    '--panel-soft-rgb': rgbChannels(panelSoft),
    '--sidebar-rgb': rgbChannels(bg),
    '--sidebar-alpha': hasBackground ? '0.82' : '0.72',
    '--input-rgb': rgbChannels(oklchToHex(0.085, clamp(seed.c * 0.16, 0.003, 0.02), hue)),
    '--input-alpha': '0.72',
    '--modal-rgb': rgbChannels(oklchToHex(0.135, clamp(seed.c * 0.2, 0.004, 0.026), hue)),
    '--card-rgb': rgbChannels(panel),
    '--card-hover-rgb': rgbChannels(panelStrong),
    '--detail-a-rgb': rgbChannels(oklchToHex(0.175, clamp(seed.c * 0.24, 0.005, 0.032), hue)),
    '--detail-b-rgb': rgbChannels(bgElevated),
    '--toast-rgb': rgbChannels(oklchToHex(0.16, clamp(seed.c * 0.22, 0.004, 0.028), hue)),
    '--hero-rgb': rgbChannels(panel),
    '--code-rgb': rgbChannels(oklchToHex(0.08, clamp(seed.c * 0.14, 0.003, 0.018), hue)),
    '--slate-rgb': rgbChannels(slate),
    '--text-rgb': rgbChannels(text),
    '--text-soft-rgb': rgbChannels(textSoft),
    '--muted-rgb': rgbChannels(muted),
    '--muted-2-rgb': rgbChannels(muted2),
    '--accent-rgb': rgbChannels(accent),
    '--accent-strong-rgb': rgbChannels(accentStrong),
    '--accent-bright': accentBright,
    '--secondary-rgb': rgbChannels(secondary),
    '--secondary-strong-rgb': rgbChannels(secondaryStrong),
    '--secondary-bright': secondaryBright,
    '--brand-a-rgb': rgbChannels(accent),
    '--brand-b-rgb': rgbChannels(secondaryStrong),
    '--primary-a-rgb': rgbChannels(accent),
    '--primary-b-rgb': rgbChannels(primarySecond),
    '--primary-bright': oklchToHex(0.9, clamp(accentChroma * 0.5, 0.03, 0.08), hue - 28),
    '--green-rgb': CLASSIC_THEME['--green-rgb'],
    '--green-bright': '#a7f3d0',
    '--amber-rgb': CLASSIC_THEME['--amber-rgb'],
    '--amber-bright': '#fde68a',
    '--red-rgb': CLASSIC_THEME['--red-rgb'],
    '--red-bright': '#fecdd3',
    '--on-accent': contrastRatio(accent, '#081018') >= 4.5 ? '#081018' : '#f8fbff',
    // Keep the neutral border readable against the tinted panel.
    '--border-base-rgb': rgbChannels(borderBase)
  }
}

export interface BackgroundPaletteChoice {
  palette: PaletteConfig
  /** True when a grayscale image caused auto/classic mode to use the classic theme. */
  grayscaleFallback: boolean
}

/**
 * Chooses the palette state after a background image is normalized.
 * A grayscale image (seed === null) falls back to the classic theme in auto
 * mode and never switches an explicit classic choice to auto; manual mode is
 * left untouched. For a vivid image, auto/classic follow the extracted seed.
 */
export function paletteAfterBackgroundImage(
  palette: PaletteConfig,
  seed: string | null
): BackgroundPaletteChoice {
  if (seed === null) {
    if (palette.mode === 'manual') return { palette, grayscaleFallback: false }
    if (palette.mode === 'auto') {
      return { palette: { ...palette, mode: 'classic' }, grayscaleFallback: true }
    }
    return { palette, grayscaleFallback: true }
  }
  if (palette.mode === 'manual') return { palette, grayscaleFallback: false }
  return {
    palette: { ...palette, mode: 'auto', seed },
    grayscaleFallback: false
  }
}

export function resolveThemeVars(appearance: AppearanceConfig): ThemeVars {
  const hasBackground = appearance.background.kind !== 'none'
  if (appearance.palette.mode === 'classic') {
    return hasBackground
      ? { ...CLASSIC_THEME, '--panel-alpha': '0.9', '--sidebar-alpha': '0.82' }
      : { ...CLASSIC_THEME }
  }

  const seed = normalizeHex(appearance.palette.seed) ?? CLASSIC_SEED
  const vars = themeFromSeed(seed, { hasBackground })
  return { ...vars }
}

export function resolveWindowBackground(appearance: AppearanceConfig): string {
  const vars = resolveThemeVars(appearance)
  const channels = (vars['--bg-rgb'] ?? CLASSIC_THEME['--bg-rgb']).split(' ').map(Number)
  return rgbToHex({ r: channels[0] ?? 7, g: channels[1] ?? 9, b: channels[2] ?? 13 })
}

/** Builds the local media URL for a stored background file. */
export function backgroundMediaUrl(image: string, hash: string): string | null {
  if (!image || !/^[a-z0-9-]+\.(webp|png|jpe?g)$/i.test(image)) return null
  const suffix = hash ? `?v=${encodeURIComponent(hash)}` : ''
  return `writ-media://background/${encodeURIComponent(image)}${suffix}`
}

/** CSS values consumed by the fixed backdrop layer. */
export function backgroundStyleVars(background: BackgroundConfig, url: string | null): ThemeVars {
  const dim = clamp(background.dim, 0, 90) / 100
  const blur = clamp(background.blur, 0, 40)
  const brightness = clamp(background.brightness, 40, 140) / 100
  const saturation = clamp(background.saturation, 0, 180) / 100
  return {
    '--bg-image': url ? `url("${url}")` : 'none',
    '--bg-color': normalizeHex(background.color) ?? '#0b1220',
    '--bg-color-2': normalizeHex(background.color2) ?? '#1a1030',
    '--bg-fit': background.fit === 'tile' ? '420px auto' : background.fit,
    '--bg-blur': `${blur}px`,
    '--bg-dim': String(dim),
    '--bg-brightness': String(brightness),
    '--bg-saturation': String(saturation)
  }
}
