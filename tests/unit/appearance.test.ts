import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  backgroundMediaUrl,
  backgroundStyleVars,
  contrastRatio,
  DEFAULT_APPEARANCE,
  hexToOklch,
  hexToRgb,
  normalizeHex,
  oklchToHex,
  paletteAfterBackgroundImage,
  pickSeedColor,
  resolveThemeVars,
  rgbChannels,
  rgbToHex,
  CLASSIC_THEME
} from '../../src/shared/appearance'
import { isBackgroundFileName } from '../../src/main/appearance-service'

function channelsToHex(channels: string): string {
  const [r, g, b] = channels.split(' ').map(Number)
  return rgbToHex({ r, g, b })
}

function rgbaPixels(width: number, height: number, pixels: Array<[number, number, number, number]>): Uint8ClampedArray {
  const output = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < width * height; index += 1) {
    const pixel = pixels[index % pixels.length]
    output[index * 4] = pixel[0]
    output[index * 4 + 1] = pixel[1]
    output[index * 4 + 2] = pixel[2]
    output[index * 4 + 3] = pixel[3]
  }
  return output
}

describe('appearance color maths', () => {
  it('normalizes hex values and keeps rgb channel order', () => {
    expect(normalizeHex('#ABC')).toBe('#aabbcc')
    expect(normalizeHex('67e8f9')).toBe('#67e8f9')
    expect(normalizeHex('nope')).toBeNull()
    expect(rgbChannels('#67e8f9')).toBe('103 232 249')
    expect(hexToRgb('#102030')).toEqual({ r: 16, g: 32, b: 48 })
  })

  it('round-trips in-gamut colors through OKLCH', () => {
    for (const color of ['#67e8f9', '#ff6b6b', '#34d399', '#fbbf24', '#a78bfa', '#8492a6']) {
      const oklch = hexToOklch(color)
      const back = oklchToHex(oklch.l, oklch.c, oklch.h)
      const first = hexToRgb(color)
      const second = hexToRgb(back)
      expect(Math.abs(first.r - second.r)).toBeLessThanOrEqual(2)
      expect(Math.abs(first.g - second.g)).toBeLessThanOrEqual(2)
      expect(Math.abs(first.b - second.b)).toBeLessThanOrEqual(2)
    }
  })

  it('computes WCAG contrast', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 1)
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5)
    expect(contrastRatio('#67e8f9', '#111721')).toBeGreaterThan(7)
  })
})

describe('theme derivation', () => {
  it('keeps the classic palette when requested', () => {
    const vars = resolveThemeVars({
      ...DEFAULT_APPEARANCE,
      palette: { mode: 'classic', seed: '#ff0000' }
    })
    expect(vars['--accent-rgb']).toBe(CLASSIC_THEME['--accent-rgb'])
    expect(vars['--bg-rgb']).toBe(CLASSIC_THEME['--bg-rgb'])
  })

  it('derives a readable dark palette from a vivid seed', () => {
    const vars = resolveThemeVars({
      ...DEFAULT_APPEARANCE,
      palette: { mode: 'auto', seed: '#ff6b6b' }
    })
    const text = channelsToHex(vars['--text-rgb'])
    const panel = channelsToHex(vars['--panel-rgb'])
    const muted = channelsToHex(vars['--muted-rgb'])
    const accent = channelsToHex(vars['--accent-rgb'])
    expect(contrastRatio(text, panel)).toBeGreaterThanOrEqual(10)
    expect(contrastRatio(muted, panel)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(accent, panel)).toBeGreaterThanOrEqual(4.5)
    expect(vars['--accent-rgb']).not.toBe(CLASSIC_THEME['--accent-rgb'])
  })

  it('keeps contrast for light, dark and semantic seeds', () => {
    for (const seed of ['#fef3c7', '#0b1a33', '#22c55e', '#ef4444', '#f97316']) {
      const vars = resolveThemeVars({
        ...DEFAULT_APPEARANCE,
        palette: { mode: 'auto', seed }
      })
      const text = channelsToHex(vars['--text-rgb'])
      const panel = channelsToHex(vars['--panel-rgb'])
      const muted = channelsToHex(vars['--muted-rgb'])
      const accent = channelsToHex(vars['--accent-rgb'])
      expect(contrastRatio(text, panel)).toBeGreaterThanOrEqual(10)
      expect(contrastRatio(muted, panel)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(accent, panel)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('falls back to the classic palette for nearly gray seeds', () => {
    const vars = resolveThemeVars({
      ...DEFAULT_APPEARANCE,
      palette: { mode: 'auto', seed: '#888888' }
    })
    expect(vars['--accent-rgb']).toBe(CLASSIC_THEME['--accent-rgb'])
  })

  it('raises panel opacity when a background is active', () => {
    const vars = resolveThemeVars({
      ...DEFAULT_APPEARANCE,
      background: { ...DEFAULT_APPEARANCE.background, kind: 'image' },
      palette: { mode: 'auto', seed: '#f97316' }
    })
    expect(Number(vars['--panel-alpha'])).toBeGreaterThan(Number(CLASSIC_THEME['--panel-alpha']))
  })

  it('keeps the classic accent but protects readability over a background', () => {
    const vars = resolveThemeVars({
      ...DEFAULT_APPEARANCE,
      background: { ...DEFAULT_APPEARANCE.background, kind: 'image' },
      palette: { mode: 'classic', seed: '#ff0000' }
    })
    expect(vars['--accent-rgb']).toBe(CLASSIC_THEME['--accent-rgb'])
    expect(Number(vars['--panel-alpha'])).toBeGreaterThan(Number(CLASSIC_THEME['--panel-alpha']))
  })
})

describe('background palette choice', () => {
  it('updates the seed in auto mode for a vivid image', () => {
    const result = paletteAfterBackgroundImage({ mode: 'auto', seed: '#67e8f9' }, '#ff6b6b')
    expect(result.palette).toEqual({ mode: 'auto', seed: '#ff6b6b' })
    expect(result.grayscaleFallback).toBe(false)
  })

  it('falls back to classic for grayscale images in auto mode', () => {
    const result = paletteAfterBackgroundImage({ mode: 'auto', seed: '#ff6b6b' }, null)
    expect(result.palette.mode).toBe('classic')
    expect(result.grayscaleFallback).toBe(true)
  })

  it('keeps explicit classic and manual choices for grayscale images', () => {
    const classic = paletteAfterBackgroundImage({ mode: 'classic', seed: '#67e8f9' }, '#ff6b6b')
    expect(classic.palette).toEqual({ mode: 'auto', seed: '#ff6b6b' })
    const classicGray = paletteAfterBackgroundImage({ mode: 'classic', seed: '#67e8f9' }, null)
    expect(classicGray.palette).toEqual({ mode: 'classic', seed: '#67e8f9' })
    expect(classicGray.grayscaleFallback).toBe(true)
    const manualVivid = paletteAfterBackgroundImage({ mode: 'manual', seed: '#22c55e' }, '#ff6b6b')
    expect(manualVivid.palette).toEqual({ mode: 'manual', seed: '#22c55e' })
    const manualGray = paletteAfterBackgroundImage({ mode: 'manual', seed: '#22c55e' }, null)
    expect(manualGray.palette).toEqual({ mode: 'manual', seed: '#22c55e' })
    expect(manualGray.grayscaleFallback).toBe(false)
  })

  it('keeps classic theme tokens valid in :root before theme vars are applied', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    const literalTokens = [
      '--accent-bright',
      '--secondary-bright',
      '--primary-bright',
      '--green-bright',
      '--amber-bright',
      '--red-bright',
      '--on-accent'
    ]
    const rootBlock = css.slice(css.indexOf(':root'), css.indexOf('}', css.indexOf(':root')))
    for (const token of literalTokens) {
      expect(rootBlock).not.toContain(`${token}: var(${token})`)
      expect(rootBlock).toContain(`${token}: ${CLASSIC_THEME[token]};`)
    }
  })
})

describe('background seed extraction', () => {
  it('prefers a saturated subject over a neutral background', () => {
    const pixels = rgbaPixels(64, 64, [
      [35, 42, 52, 255],
      [220, 40, 50, 255]
    ])
    const seed = pickSeedColor(pixels, 64, 64)
    expect(seed).not.toBeNull()
    const rgb = hexToRgb(seed as string)
    expect(rgb.r).toBeGreaterThan(160)
    expect(rgb.g).toBeLessThan(100)
  })

  it('returns null for grayscale and transparent images', () => {
    expect(pickSeedColor(rgbaPixels(32, 32, [[120, 120, 120, 255]]), 32, 32)).toBeNull()
    expect(pickSeedColor(rgbaPixels(32, 32, [[255, 0, 0, 0]]), 32, 32)).toBeNull()
  })
})

describe('background media URLs', () => {
  it('accepts stored background files only', () => {
    expect(backgroundMediaUrl('bg-1234abcd.webp', 'hash')).toBe(
      'writ-media://background/bg-1234abcd.webp?v=hash'
    )
    expect(backgroundMediaUrl('../secret.webp', 'hash')).toBeNull()
    expect(backgroundMediaUrl('bg-1234abcd.webp', 'a b')).toContain('a%20b')
  })

  it('validates background filenames for the protocol', () => {
    expect(isBackgroundFileName('bg-1234abcd.webp')).toBe(true)
    expect(isBackgroundFileName('bg-1234abcd.png')).toBe(true)
    expect(isBackgroundFileName('../bg-1234abcd.webp')).toBe(false)
    expect(isBackgroundFileName('bg-1234abcd.webp/..')).toBe(false)
    expect(isBackgroundFileName('bg-1234abcd.exe')).toBe(false)
  })

  it('clamps backdrop settings for CSS', () => {
    const vars = backgroundStyleVars(
      {
        ...DEFAULT_APPEARANCE.background,
        blur: 999,
        dim: 999,
        brightness: 1,
        saturation: 999
      },
      null
    )
    expect(vars['--bg-blur']).toBe('40px')
    expect(vars['--bg-dim']).toBe('0.9')
    expect(vars['--bg-brightness']).toBe('0.4')
    expect(vars['--bg-saturation']).toBe('1.8')
    expect(
      backgroundStyleVars(
        { ...DEFAULT_APPEARANCE.background, fit: 'tile' },
        null
      )['--bg-fit']
    ).toBe('420px auto')
  })
})
