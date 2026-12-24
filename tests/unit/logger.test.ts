import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AppError } from '../../src/core/errors.js'

const root = path.join(os.tmpdir(), `writ-logger-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')

const logger = await import('../../src/main/logger')
const { LOGS_DIR } = await import('../../src/core/paths')

beforeAll(async () => {
  await fs.mkdir(root, { recursive: true })
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true }).catch(() => undefined)
})

describe('logger redaction and serialization', () => {
  it('serializes Error and AppError details instead of {}', () => {
    const error = Object.assign(new TypeError('boom'), { code: 'E_TEST' })
    const parsed = JSON.parse(logger.safeJson(error)) as Record<string, unknown>
    expect(parsed.name).toBe('TypeError')
    expect(parsed.message).toBe('boom')
    expect(parsed.code).toBe('E_TEST')
    expect(typeof parsed.stack).toBe('string')
    expect(parsed.stack).toContain('boom')

    const appError = new AppError('INVALID_THING', '参数错误', 400, {
      field: 'name',
      token: 'should-not-leak'
    })
    const appParsed = JSON.parse(logger.safeJson(appError)) as Record<string, unknown>
    expect(appParsed).toMatchObject({
      name: 'AppError',
      message: '参数错误',
      code: 'INVALID_THING',
      status: 400,
      details: { field: 'name', token: '***' }
    })
    expect(logger.safeJson(appError)).not.toContain('should-not-leak')
  })

  it('redacts sensitive keys recursively, Bearer strings, stack text and circular references', () => {
    const secret = 'SENTINEL-SECRET-VALUE-123'
    const nested: Record<string, unknown> = {
      password: 'pw',
      apiKey: 'k',
      authorization: `Bearer ${secret}`,
      headers: { Cookie: 'session=abc', Authorization: `Bearer ${secret}` },
      safe: 'visible',
      text: `GET /x?token=${secret}&ok=1`,
      error: Object.assign(new Error(`failed with Bearer ${secret}`), {
        stack: `Error: failed\n Authorization: Bearer ${secret}\n token=${secret}`
      })
    }
    nested.self = nested
    const text = logger.safeJson(nested)
    expect(text).not.toContain(secret)
    expect(text).not.toContain('session=abc')
    expect(text).not.toContain('"pw"')
    expect(text).not.toContain('"k"')
    expect(text).toContain('visible')
    expect(text).toContain('[Circular]')
    const parsed = JSON.parse(text) as Record<string, unknown>
    expect(parsed.password).toBe('***')
    expect(parsed.apiKey).toBe('***')
    expect(parsed.authorization).toBe('***')
    expect((parsed.error as Record<string, unknown>).message).toContain('Bearer ***')
    expect((parsed.error as Record<string, unknown>).stack).toContain('***')
    expect((parsed.error as Record<string, unknown>).stack).not.toContain(secret)

    expect(logger.redactLogText(`Authorization: Bearer ${secret}`)).not.toContain(secret)
    expect(logger.redactLogText(`Authorization: Basic ${secret}`)).not.toContain(secret)
    expect(logger.redactLogText(`{"token":"${secret}"}`)).not.toContain(secret)
    expect(logger.redactLogText(`token=${secret}&x=1`)).toBe('token=***&x=1')
    const pathRedacted = logger.redactLogText(
      '路径 D:\\Users\\Alice Smith\\project name\\x.txt 与 C:/Users/Bob Lee/y 与 /home/alice/project 与 /root/private 与 /opt/app 与 /mnt/data'
    )
    for (const leaked of ['Alice', 'Smith', 'Bob', 'alice', 'project', 'private', '/opt', '/mnt']) {
      expect(pathRedacted).not.toContain(leaked)
    }
    expect(pathRedacted).toContain('<path>')
    expect(logger.redactLogText('\\\\nas\\share name\\private\\file.txt')).not.toContain('private')
    expect(logger.redactLogText('account bob opened', 'bob')).toContain('<user>')
    expect(logger.redactLogText('路径 D:\\Users\\alice\\secret\\x.txt 与 /home/alice/project')).not.toContain('alice')
    expect(logger.redactLogText('\\\\nas\\share\\private\\file.txt')).not.toContain('private')
  })

  it('limits serialized length and handles unserializable values', () => {
    const huge = logger.safeJson({ text: 'x'.repeat(20_000) })
    expect(huge.length).toBeLessThanOrEqual(4001)
    expect(huge).toContain('…')
    expect(huge).not.toContain('x'.repeat(3000))
    const big = logger.safeJson(10n)
    expect(big).toBe('"10"')
  })
})

describe('logger files and recent errors', () => {
  it('writes sanitized errors to app.log and keeps recent errors available for diagnosis', async () => {
    const secret = 'SENTINEL-BEARER-TOKEN-XYZ'
    await fs.rm(LOGS_DIR, { recursive: true, force: true })
    logger.logError('测试错误', {
      token: secret,
      error: Object.assign(new Error(`auth Bearer ${secret}`), { code: 'E_AUTH' })
    })
    logger.logInfo('普通信息', { token: secret, ok: true })
    // append 是异步排队写入；等待日志文件出现并落盘。
    const logFile = path.join(LOGS_DIR, 'app.log')
    await logger.flushLogs()
    let content = await fs.readFile(logFile, 'utf8').catch(() => '')
    for (let attempt = 0; attempt < 40 && !content.includes('测试错误'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      content = await fs.readFile(logFile, 'utf8').catch(() => '')
    }
    expect(content).toContain('[ERROR] 测试错误')
    expect(content).toContain('"code":"E_AUTH"')
    expect(content).not.toContain(secret)
    expect(content).toContain('Bearer ***')
    expect(logger.getRecentErrors().some((line) => line.includes('测试错误'))).toBe(true)
    const fromDisk = await logger.readRecentErrorsFromLog({ maxLines: 10 })
    expect(fromDisk.length).toBe(1)
    expect(fromDisk[0]).toContain('测试错误')
    expect(fromDisk[0]).not.toContain(secret)
  })

  it('rotates oversized app.log files and re-redacts historical error lines from rotated file', async () => {
    await fs.rm(LOGS_DIR, { recursive: true, force: true })
    const logFile = path.join(LOGS_DIR, 'app.log')
    await fs.mkdir(LOGS_DIR, { recursive: true })
    const oversized = `${'x'.repeat(2 * 1024 * 1024 + 10)}\n[ERROR] 旧轮转错误 D:\\Users\\Old User\\secret\\x.txt token=OLD-ROTATE-TOKEN\n`
    await fs.writeFile(logFile, oversized, 'utf8')
    logger.logError('新错误-NEW-ROTATE-SENTINEL')
    await logger.flushLogs()
    expect(await fs.stat(`${logFile}.1`).then((s) => s.isFile())).toBe(true)
    const rotatedRaw = await fs.readFile(`${logFile}.1`, 'utf8')
    expect(rotatedRaw).toContain('旧轮转错误')
    const current = await fs.readFile(logFile, 'utf8')
    expect(current).toContain('新错误-NEW-ROTATE-SENTINEL')
    expect(current.length).toBeLessThan(1024 * 1024)
    const historical = await logger.readRecentErrorsFromLog({ maxLines: 10 })
    expect(historical.some((line) => line.includes('新错误-NEW-ROTATE-SENTINEL'))).toBe(true)
    const oldLine = historical.find((line) => line.includes('旧轮转错误'))
    expect(oldLine).toBeTruthy()
    expect(oldLine).toContain('<path>')
    expect(oldLine).not.toContain('Old User')
    expect(oldLine).not.toContain('OLD-ROTATE-TOKEN')
    for (const suffix of ['', '.1', '.2', '.3', '.4', '.5', '.6']) {
      await fs.rm(`${logFile}${suffix}`, { force: true })
    }
  })

  it('re-redacts legacy log lines with sensitive paths and tokens when read for diagnostics', async () => {
    await fs.rm(LOGS_DIR, { recursive: true, force: true })
    const logFile = path.join(LOGS_DIR, 'app.log')
    await fs.mkdir(LOGS_DIR, { recursive: true })
    await fs.writeFile(
      logFile,
      '[ERROR] 旧日志 D:\\Users\\Legacy User\\secret\\x token=LEGACY-TOKEN\n',
      'utf8'
    )
    const lines = await logger.readRecentErrorsFromLog({ maxLines: 5 })
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain('<path>')
    expect(lines[0]).not.toContain('Legacy User')
    expect(lines[0]).not.toContain('LEGACY-TOKEN')
  })

  it('does not throw when the log directory cannot be written', async () => {
    // 用同名文件占住 logs 目录，令 ensureDir/appendFile 失败。
    await fs.rm(LOGS_DIR, { recursive: true, force: true })
    await fs.writeFile(LOGS_DIR, 'not-a-directory', 'utf8')
    expect(() => logger.logError('目录不可写', new Error('boom'))).not.toThrow()
    expect(logger.getRecentErrors().some((line) => line.includes('目录不可写'))).toBe(true)
    await fs.rm(LOGS_DIR, { force: true })
  })
})
