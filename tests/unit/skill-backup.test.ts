import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'writ-backup-test-'))
const configDir = path.join(root, 'config')
const appData = path.join(root, 'appdata')
const skillDir = path.join(configDir, 'opencode', 'skills', 'demo-skill')
fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true })
fs.writeFileSync(
  path.join(skillDir, 'SKILL.md'),
  ['---', 'name: Demo Skill', 'description: Demo backup skill', '---', '', '# Demo'].join('\n')
)
fs.writeFileSync(path.join(skillDir, 'scripts', 'run.ps1'), 'Write-Output demo\n')

process.env.WRIT_HOME = appData
process.env.XDG_CONFIG_HOME = configDir

let backupModule: typeof import('../../src/core/skill-backup.js')
let dbModule: typeof import('../../src/core/db.js')

beforeAll(async () => {
  backupModule = await import('../../src/core/skill-backup.js')
  dbModule = await import('../../src/core/db.js')
})

afterAll(() => {
  dbModule.closeAppDb()
  delete process.env.WRIT_HOME
  delete process.env.XDG_CONFIG_HOME
  fs.rmSync(root, { recursive: true, force: true })
})

describe('skill backup', () => {
  it('creates a backup, exports/imports it, and restores it', async () => {
    const created = await backupModule.createSkillBackup({
      scope: 'global',
      includeCompat: false,
      note: 'unit test'
    })
    expect(created.skillCount).toBe(1)
    expect(created.fileCount).toBe(2)
    expect(fs.existsSync(created.archivePath)).toBe(true)

    const list = await backupModule.listSkillBackups()
    expect(list.some((item) => item.id === created.id)).toBe(true)

    const dry = await backupModule.restoreSkillBackup({
      backupId: created.id,
      target: 'global',
      conflict: 'skip',
      dryRun: true
    })
    expect(dry.dryRun).toBe(true)
    expect(dry.items[0]?.action).toBe('skip')

    const restored = await backupModule.restoreSkillBackup({
      backupId: created.id,
      target: 'global',
      conflict: 'overwrite',
      confirm: true
    })
    expect(restored.overwritten).toBe(1)
    expect(fs.readFileSync(path.join(skillDir, 'scripts', 'run.ps1'), 'utf8')).toContain('Write-Output demo')

    const exportPath = path.join(root, 'export.zip')
    await backupModule.exportSkillBackup(created.id, exportPath)
    expect(fs.existsSync(exportPath)).toBe(true)

    const imported = await backupModule.importSkillBackup({ archivePath: exportPath, note: 'imported' })
    expect(imported.skillCount).toBe(1)
    await backupModule.deleteSkillBackup(imported.id)
    const after = await backupModule.listSkillBackups()
    expect(after.some((item) => item.id === imported.id)).toBe(false)
  })

  it('rejects archive path traversal', async () => {
    const malicious = path.join(root, 'malicious.zip')
    const manifest = {
      schemaVersion: 1,
      appVersion: 'test',
      createdAt: new Date().toISOString(),
      scope: 'global',
      skills: [
        {
          id: 'evil-skill',
          name: 'Evil',
          scope: 'global',
          source: 'global-opencode',
          flat: false,
          archivePath: 'files/evil-skill',
          fileCount: 1,
          totalBytes: 1,
          files: [{ path: '../../escape.txt', size: 1, sha256: 'x' }]
        }
      ]
    }
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      'files/evil-skill/../../escape.txt': strToU8('x')
    })
    fs.writeFileSync(malicious, zip)
    await expect(backupModule.importSkillBackup({ archivePath: malicious })).rejects.toThrow()
  })

  it('requires confirmation for restore', async () => {
    const backup = (await backupModule.listSkillBackups())[0]
    expect(backup).toBeTruthy()
    await expect(
      backupModule.restoreSkillBackup({
        backupId: backup!.id,
        target: 'global',
        dryRun: false
      })
    ).rejects.toThrow(/confirm/i)
  })

  it('rejects restore when the skills root is a junction', async () => {
    const created = await backupModule.createSkillBackup({ scope: 'global', includeCompat: false })
    const skillsRoot = path.join(configDir, 'opencode', 'skills')
    const realSkills = path.join(root, 'skills-real-before-junction')
    const external = path.join(root, 'external-junction-target')
    fs.mkdirSync(external, { recursive: true })
    fs.renameSync(skillsRoot, realSkills)
    fs.symlinkSync(external, skillsRoot, 'junction')
    try {
      await expect(
        backupModule.restoreSkillBackup({
          backupId: created.id,
          target: 'global',
          conflict: 'overwrite',
          confirm: true
        })
      ).rejects.toThrow(/符号链接|junction|真实/)
    } finally {
      try {
        fs.unlinkSync(skillsRoot)
      } catch {
        fs.rmSync(skillsRoot, { recursive: true, force: true })
      }
      fs.renameSync(realSkills, skillsRoot)
    }
  })
})
