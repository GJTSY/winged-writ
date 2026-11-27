import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  detectProjectIntro,
  emptyIntro,
  introCompleteness,
  introToMarkdown,
  readProjectIntro,
  validateIntro,
  writeProjectIntro,
  writeProjectMarkdown
} from '../../src/core/intro'

const root = path.join(os.tmpdir(), `skilldeck-intro-${randomUUID()}`)
const project = path.join(root, 'project')

beforeAll(async () => {
  await fs.mkdir(path.join(project, 'src'), { recursive: true })
  await fs.mkdir(path.join(project, 'tests'), { recursive: true })
  await fs.writeFile(
    path.join(project, 'package.json'),
    JSON.stringify(
      {
        name: 'demo-app',
        description: 'A demo application',
        scripts: { dev: 'vite', build: 'vite build', test: 'vitest' },
        dependencies: { react: '^19.0.0' },
        devDependencies: { electron: '^45.0.0', typescript: '^5.9.0', vite: '^8.0.0' }
      },
      null,
      2
    ),
    'utf8'
  )
  await fs.writeFile(path.join(project, 'README.md'), '# Demo\n\nThis is a demo project for testing.\n\n## Usage\n', 'utf8')
  await fs.writeFile(path.join(project, 'requirements.txt'), 'fastapi==0.100.0\n', 'utf8')
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('project intro', () => {
  it('validates required fields and applies defaults', () => {
    const result = validateIntro({ name: 'Only Name' })
    expect(result.ok).toBe(true)
    expect(result.data?.summary).toBe('')
    expect(result.data?.techStack).toEqual([])
    expect(validateIntro({ name: '' }).ok).toBe(false)
    expect(validateIntro({ name: 'x', status: 'bad' }).ok).toBe(false)
  })

  it('computes completeness from meaningful sections, not just the name', () => {
    expect(introCompleteness(null)).toBe(0)
    expect(introCompleteness(emptyIntro('x'))).toBe(0)
    expect(
      introCompleteness({
        ...emptyIntro('x'),
        summary: 'hello',
        techStack: [{ name: 'React' }]
      })
    ).toBeGreaterThan(0)
  })

  it('detects stack, README summary, directories and scripts', async () => {
    const detected = await detectProjectIntro(project, 'fallback')
    expect(detected.name).toBe('demo-app')
    expect(detected.summary).toContain('demo project')
    expect(detected.techStack.some((item) => item.name === 'Electron')).toBe(true)
    expect(detected.techStack.some((item) => item.name === 'Python')).toBe(true)
    expect(detected.directoryGuide.some((item) => item.path === 'src')).toBe(true)
    expect(detected.gettingStarted.some((item) => item.command === 'npm run dev')).toBe(true)
  })

  it('writes, reads and renders intro + PROJECT.md', async () => {
    const intro = {
      ...emptyIntro('Demo'),
      summary: 'A demo summary',
      techStack: [{ name: 'React', category: '前端框架', version: '19' }],
      features: [{ title: 'Feature', description: 'desc', status: 'done' as const }],
      directoryGuide: [{ path: 'src', purpose: 'source' }],
      gettingStarted: [{ step: 'Dev', command: 'npm run dev' }]
    }
    const saved = await writeProjectIntro(project, intro, { projectType: 'real' })
    expect(saved.updatedAt).toBeTruthy()
    const read = await readProjectIntro(project)
    expect(read.intro?.name).toBe('Demo')
    expect(read.issues).toEqual([])
    const markdown = introToMarkdown(saved, 'real')
    expect(markdown).toContain('A demo summary')
    expect(markdown).toContain('React')
    expect(markdown).toContain('真实软件项目')
    await writeProjectMarkdown(project, saved, 'real')
    const projectMd = await fs.readFile(path.join(project, '.skilldeck', 'PROJECT.md'), 'utf8')
    expect(projectMd).toContain('Demo')
  })
})
