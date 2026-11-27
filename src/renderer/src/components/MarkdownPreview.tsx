import type { ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeSanitize from 'rehype-sanitize'

export function MarkdownPreview({ content }: { content: string }): ReactNode {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={{
          a: ({ href, children }) => {
            const external = Boolean(href && /^https?:\/\//i.test(href))
            return (
              <a
                href={href}
                onClick={(event) => {
                  if (external && href) {
                    event.preventDefault()
                    void window.skilldeck.app.openExternal(href)
                  }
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
