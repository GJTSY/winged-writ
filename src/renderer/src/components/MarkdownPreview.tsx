import type { ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeSanitize from 'rehype-sanitize'
import { resolveProjectRelativeLink } from '../../../shared/navigation'
import { useAppStore } from '../store'

export function MarkdownPreview({
  content,
  basePath
}: {
  content: string
  basePath?: string
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={{
          a: ({ href, children }) => {
            const raw = href ?? ''
            const external = Boolean(raw && /^https?:\/\//i.test(raw))
            const resolved =
              !external && raw && basePath ? resolveProjectRelativeLink(basePath, raw) : null
            const supported = external || Boolean(resolved)
            const note = external
              ? '在默认浏览器中打开外部链接'
              : resolved
                ? `在默认应用中打开项目内文件：${resolved}`
                : '不支持直接打开此链接（仅支持 http(s) 链接或项目内相对路径）'
            return (
              <a
                href={supported ? href : undefined}
                title={note}
                aria-disabled={supported ? undefined : true}
                onClick={(event) => {
                  event.preventDefault()
                  if (external) {
                    void window.writ.app.openExternal(raw).catch((error) => {
                      notify(error instanceof Error ? error.message : String(error), 'error')
                    })
                  } else if (resolved) {
                    void window.writ.projects.openFolder(resolved).catch((error) => {
                      notify(error instanceof Error ? error.message : String(error), 'error')
                    })
                  }
                }}
                onAuxClick={(event) => {
                  event.preventDefault()
                }}
              >
                {children}
              </a>
            )
          }
        }}
      >
        {content || '*还没有内容*'}
      </ReactMarkdown>
    </div>
  )
}
