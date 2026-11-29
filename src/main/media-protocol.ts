import { protocol } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isSubPath, BACKGROUNDS_DIR } from '../core/paths.js'
import { isBackgroundFileName } from './appearance-service.js'

export const MEDIA_SCHEME = 'writ-media'

function contentType(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    default:
      return 'application/octet-stream'
  }
}

/**
 * Must run before app.whenReady(). The scheme is limited to app-owned
 * background files and never exposes an arbitrary filesystem path.
 */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true
      }
    }
  ])
}

export function registerMediaProtocol(): void {
  protocol.handle(MEDIA_SCHEME, async (request) => {
    try {
      const url = new URL(request.url)
      if (url.hostname !== 'background') {
        return new Response('Not found', { status: 404 })
      }
      const name = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
      if (!isBackgroundFileName(name)) {
        return new Response('Not found', { status: 404 })
      }
      const file = path.join(BACKGROUNDS_DIR, name)
      if (!isSubPath(BACKGROUNDS_DIR, file)) {
        return new Response('Not found', { status: 404 })
      }
      const data = await fs.readFile(file)
      return new Response(data, {
        headers: {
          'content-type': contentType(file),
          'cache-control': 'no-cache',
          'access-control-allow-origin': '*'
        }
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}
