import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseCollectorSample, type RawCollectorSample } from '../core/resource-processes.js'
import { RESOURCE_COLLECTOR_SCRIPT } from './resource-collector-script.js'

export type ResourceCollectorErrorCode =
  | 'COLLECTOR_TIMEOUT'
  | 'COLLECTOR_EXITED'
  | 'COLLECTOR_PARSE'
  | 'COLLECTOR_NOT_RUNNING'
  | 'COLLECTOR_SPAWN'
  | 'COLLECTOR_OVERSIZE'

export class ResourceCollectorError extends Error {
  code: ResourceCollectorErrorCode

  constructor(code: ResourceCollectorErrorCode, message: string) {
    super(message)
    this.name = 'ResourceCollectorError'
    this.code = code
  }
}

export interface ResourceCollectorOptions {
  /** 测试或诊断时覆盖启动命令；生产环境使用内置 PowerShell 脚本。 */
  command?: string
  args?: string[]
  env?: NodeJS.ProcessEnv
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void
}

interface PendingSample {
  resolve: (sample: RawCollectorSample) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const MAX_STDOUT_BUFFER_CHARS = 8 * 1024 * 1024

function resolvePowerShell(): string {
  const override = process.env.WRIT_POWERSHELL
  if (override && existsSync(override)) return override
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const systemPowerShell = path.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  return existsSync(systemPowerShell) ? systemPowerShell : 'powershell.exe'
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

function defaultSpawnSpec(): { command: string; args: string[] } {
  return {
    command: resolvePowerShell(),
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encodePowerShellCommand(RESOURCE_COLLECTOR_SCRIPT)
    ]
  }
}

/**
 * 常驻采集子进程封装：一次启动、按需请求采样（stdin "sample"），stdout 逐行 NDJSON。
 * 不引用 Electron，可在隔离测试里注入假采集命令验证生命周期。
 */
export class ResourceCollector {
  private readonly options: ResourceCollectorOptions
  private child: ChildProcess | undefined
  private pending: PendingSample | undefined
  private stdoutBuffer = ''
  private intentionalStop = false
  private exited = false
  private lastExitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined
  private exitWaiters: Array<() => void> = []

  constructor(options: ResourceCollectorOptions = {}) {
    this.options = options
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  get running(): boolean {
    return Boolean(this.child && !this.exited && !this.intentionalStop)
  }

  start(): void {
    if (this.child && !this.exited) return
    this.intentionalStop = false
    this.exited = false
    this.lastExitInfo = undefined
    this.stdoutBuffer = ''
    const spec = this.options.command
      ? { command: this.options.command, args: this.options.args ?? [] }
      : defaultSpawnSpec()
    if (this.options.command) {
      // 允许测试覆盖 env；生产环境继承主进程环境以找到系统目录等变量。
    }
    let child: ChildProcess
    try {
      child = spawn(spec.command, spec.args, {
        windowsHide: true,
        // 不继承应用工作目录：测试环境 HOME 被隔离时 PowerShell 可能把模块缓存写进 cwd。
        cwd: os.tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...(this.options.env ?? {}) }
      })
    } catch (error) {
      this.exited = true
      throw new ResourceCollectorError(
        'COLLECTOR_SPAWN',
        `无法启动资源采集器：${error instanceof Error ? error.message : String(error)}`
      )
    }
    this.child = child
    child.stdout?.setEncoding('utf8')
    child.stderr?.resume()

    child.stdout?.on('data', (chunk: string | Buffer) => {
      if (this.exited) return
      this.stdoutBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (this.stdoutBuffer.length > MAX_STDOUT_BUFFER_CHARS) {
        this.failPending(new ResourceCollectorError('COLLECTOR_OVERSIZE', '资源采集器输出超过上限'))
        return
      }
      this.drainLines()
    })

    child.once('error', (error) => {
      this.handleExit(null, null, `资源采集器启动失败：${error.message}`)
    })
    child.once('exit', (code, signal) => {
      this.handleExit(code, signal, '资源采集器已退出')
    })
    child.stdin?.on('error', () => {
      // 子进程退出时写入 stdin 会触发 EPIPE；退出事件会统一处理。
    })
  }

  private drainLines(): void {
    let newlineIndex = this.stdoutBuffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '')
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
      if (line.trim()) this.handleLine(line)
      newlineIndex = this.stdoutBuffer.indexOf('\n')
    }
  }

  private handleLine(line: string): void {
    const pending = this.pending
    if (!pending) return
    this.pending = undefined
    clearTimeout(pending.timer)
    try {
      const sample = parseCollectorSample(line)
      pending.resolve(sample)
    } catch (error) {
      pending.reject(
        error instanceof Error
          ? new ResourceCollectorError('COLLECTOR_PARSE', error.message)
          : new ResourceCollectorError('COLLECTOR_PARSE', '资源采集器返回了无效数据')
      )
    }
  }

  private failPending(error: Error): void {
    const pending = this.pending
    if (!pending) return
    this.pending = undefined
    clearTimeout(pending.timer)
    pending.reject(error)
  }

  requestSample(timeoutMs: number): Promise<RawCollectorSample> {
    if (!this.running || !this.child) {
      return Promise.reject(
        new ResourceCollectorError('COLLECTOR_NOT_RUNNING', '资源采集器未运行')
      )
    }
    if (this.pending) {
      return Promise.reject(
        new ResourceCollectorError('COLLECTOR_NOT_RUNNING', '资源采集器仍有未完成的采样请求')
      )
    }
    return new Promise<RawCollectorSample>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.timer !== timer) return
        this.pending = undefined
        reject(new ResourceCollectorError('COLLECTOR_TIMEOUT', '资源采集超时'))
      }, Math.max(100, timeoutMs))
      timer.unref?.()
      this.pending = { resolve, reject, timer }
      try {
        this.child?.stdin?.write('sample\n')
      } catch {
        clearTimeout(timer)
        this.pending = undefined
        reject(new ResourceCollectorError('COLLECTOR_NOT_RUNNING', '无法向资源采集器发送请求'))
      }
    })
  }

  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    message: string
  ): void {
    if (this.exited) return
    this.exited = true
    this.lastExitInfo = { code, signal }
    const intentional = this.intentionalStop
    this.failPending(
      new ResourceCollectorError('COLLECTOR_EXITED', intentional ? '资源采集器已停止' : message)
    )
    const waiters = this.exitWaiters.splice(0)
    for (const resolve of waiters) resolve()
    if (intentional) return
    this.child = undefined
    this.options.onExit?.({ code, signal })
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(false)
      }, Math.max(50, timeoutMs))
      timer.unref?.()
      this.exitWaiters.push(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  async stop(timeoutMs = 800): Promise<void> {
    const child = this.child
    if (!child || this.exited) {
      this.child = undefined
      return
    }
    this.intentionalStop = true
    try {
      child.stdin?.write('exit\n')
      child.stdin?.end()
    } catch {
      // Ignore stdin close errors.
    }
    const exitedGracefully = await this.waitForExit(timeoutMs)
    if (!exitedGracefully) {
      try {
        child.kill()
      } catch {
        // Ignore kill failures.
      }
      await this.waitForExit(400)
    }
    this.child = undefined
    this.pending = undefined
    this.stdoutBuffer = ''
  }

  /** 应用退出/故障处理用的同步终止，不等待。 */
  killNow(): void {
    const child = this.child
    this.intentionalStop = true
    if (!child) return
    if (!this.exited) {
      this.failPending(new ResourceCollectorError('COLLECTOR_EXITED', '资源采集器已停止'))
      try {
        child.kill()
      } catch {
        // Ignore kill failures.
      }
    }
    this.child = undefined
  }
}
