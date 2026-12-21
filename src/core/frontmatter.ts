import { Document, parseDocument, stringify } from 'yaml'

export interface SplitDocument {
  hasFrontmatter: boolean
  frontmatterText: string
  body: string
  bom: boolean
  newline: 'lf' | 'crlf'
}

export interface ParsedSkillDocument extends SplitDocument {
  frontmatter: Record<string, unknown>
  frontmatterError?: string
}

export interface SkillMetaView {
  name: string
  description: string
  autoinvoke: boolean
  license?: string
  compatibility?: string
  metadata: Record<string, unknown>
}

export function splitFrontmatter(raw: string): SplitDocument {
  const bom = raw.charCodeAt(0) === 0xfeff
  const text = bom ? raw.slice(1) : raw
  const newline: 'lf' | 'crlf' = text.includes('\r\n') ? 'crlf' : 'lf'
  const match = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!match) {
    return { hasFrontmatter: false, frontmatterText: '', body: text, bom, newline }
  }
  return {
    hasFrontmatter: true,
    frontmatterText: match[1] ?? '',
    body: text.slice(match[0].length),
    bom,
    newline
  }
}

export function parseSkillDocument(raw: string): ParsedSkillDocument {
  const split = splitFrontmatter(raw)
  let frontmatter: Record<string, unknown> = {}
  let frontmatterError: string | undefined
  if (split.hasFrontmatter && split.frontmatterText.trim()) {
    try {
      const value = parseDocument(split.frontmatterText, { prettyErrors: true })
      if (value.errors.length > 0) {
        frontmatterError = value.errors.map((error) => error.message).join('; ')
      }
      const js = value.toJS() as unknown
      if (js && typeof js === 'object' && !Array.isArray(js)) {
        frontmatter = js as Record<string, unknown>
      }
    } catch (error) {
      frontmatterError = error instanceof Error ? error.message : String(error)
    }
  }
  return { ...split, frontmatter, frontmatterError }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function metadataObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function getSkillMeta(document: ParsedSkillDocument, fallbackName: string): SkillMetaView {
  const fm = document.frontmatter
  const metadata = metadataObject(fm.metadata)
  const hasOpenCodeAutoinvoke = Object.prototype.hasOwnProperty.call(metadata, 'opencode/autoinvoke')
  const autoinvoke = hasOpenCodeAutoinvoke
    ? metadata['opencode/autoinvoke'] !== false
    : fm['disable-model-invocation'] !== true

  return {
    name: stringValue(fm.name) ?? fallbackName,
    description: stringValue(fm.description) ?? '',
    autoinvoke,
    license: stringValue(fm.license),
    compatibility: stringValue(fm.compatibility),
    metadata
  }
}

export interface FrontmatterUpdate {
  name?: string
  description?: string
  autoinvoke?: boolean
  license?: string | null
  compatibility?: string | null
  frontmatter?: Record<string, unknown>
}

export function updateSkillFrontmatter(raw: string, update: FrontmatterUpdate): string {
  const split = splitFrontmatter(raw)
  let doc: Document
  if (split.hasFrontmatter && split.frontmatterText.trim()) {
    doc = parseDocument(split.frontmatterText)
    if (doc.errors.length > 0) {
      throw new Error(`Invalid YAML frontmatter: ${doc.errors[0]?.message ?? 'parse error'}`)
    }
  } else {
    doc = new Document({})
  }

  if (!doc.contents || typeof doc.contents !== 'object') {
    doc.contents = doc.createNode({})
  }

  if (update.name !== undefined) doc.set('name', update.name)
  if (update.description !== undefined) doc.set('description', update.description)
  if (update.license !== undefined) {
    if (update.license === null) doc.delete('license')
    else doc.set('license', update.license)
  }
  if (update.compatibility !== undefined) {
    if (update.compatibility === null) doc.delete('compatibility')
    else doc.set('compatibility', update.compatibility)
  }
  if (update.autoinvoke !== undefined) {
    if (update.autoinvoke) {
      if (doc.hasIn(['metadata', 'opencode/autoinvoke'])) doc.deleteIn(['metadata', 'opencode/autoinvoke'])
      doc.delete('disable-model-invocation')
      const metadata = doc.get('metadata')
      if (metadata && typeof metadata === 'object' && Object.keys(metadata as object).length === 0) {
        doc.delete('metadata')
      }
    } else {
      doc.setIn(['metadata', 'opencode/autoinvoke'], false)
      doc.delete('disable-model-invocation')
    }
  }
  if (update.frontmatter) {
    for (const [key, value] of Object.entries(update.frontmatter)) {
      if (key === 'name' || key === 'description' || key === 'license' || key === 'compatibility') continue
      if (value === null || value === undefined) doc.delete(key)
      else doc.set(key, value)
    }
  }

  let frontmatterText = stringify(doc, { lineWidth: 0 }).trimEnd()
  if (!frontmatterText || frontmatterText === '{}' || frontmatterText === 'null') {
    frontmatterText = 'name: ' + (update.name ?? '')
  }
  return reconstruct(split, frontmatterText, split.body)
}

export function replaceSkillBody(raw: string, body: string): string {
  const split = splitFrontmatter(raw)
  if (!split.hasFrontmatter) {
    return body
  }
  return reconstruct(split, split.frontmatterText, body)
}

export function reconstruct(split: SplitDocument, frontmatterText: string, body: string): string {
  const nl = split.newline === 'crlf' ? '\r\n' : '\n'
  const fm = frontmatterText.replace(/\r?\n/g, nl).trimEnd()
  const normalizedBody = body.replace(/\r\n/g, '\n').replace(/\n/g, nl)
  const text = `---${nl}${fm}${nl}---${nl}${normalizedBody.startsWith(nl) ? '' : nl}${normalizedBody}`
  return split.bom ? `\ufeff${text}` : text
}

export function normalizeNewlines(value: string, newline: 'lf' | 'crlf'): string {
  return newline === 'crlf' ? value.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : value.replace(/\r\n/g, '\n')
}
