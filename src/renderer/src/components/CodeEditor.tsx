import CodeMirror from '@uiw/react-codemirror'
import { markdown } from '@codemirror/lang-markdown'
import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { json } from '@codemirror/lang-json'
import { yaml } from '@codemirror/lang-yaml'
import type { Extension } from '@codemirror/state'

function extensionsFor(language?: string): Extension[] {
  switch ((language ?? '').toLowerCase()) {
    case 'md':
    case 'markdown':
      return [markdown()]
    case 'js':
    case 'mjs':
    case 'cjs':
    case 'ts':
    case 'tsx':
    case 'jsx':
      return [javascript({ typescript: /^(ts|tsx)$/.test(language ?? ''), jsx: /^(jsx|tsx)$/.test(language ?? '') })]
    case 'py':
    case 'python':
      return [python()]
    case 'json':
      return [json()]
    case 'yaml':
    case 'yml':
      return [yaml()]
    default:
      return []
  }
}

export function CodeEditor({
  value,
  onChange,
  language,
  height = '420px',
  readOnly = false,
  placeholder
}: {
  value: string
  onChange?: (value: string) => void
  language?: string
  height?: string
  readOnly?: boolean
  placeholder?: string
}): React.ReactNode {
  return (
    <CodeMirror
      value={value}
      height={height}
      theme="dark"
      readOnly={readOnly}
      placeholder={placeholder}
      extensions={extensionsFor(language)}
      basicSetup={{
        lineNumbers: true,
        foldGutter: false,
        highlightActiveLine: true,
        highlightActiveLineGutter: true,
        autocompletion: true
      }}
      onChange={(next) => onChange?.(next)}
      style={{ fontSize: 12.5 }}
    />
  )
}
