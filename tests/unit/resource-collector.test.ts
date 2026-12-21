import { describe, expect, it } from 'vitest'
import { computeProcessCpu, processKey } from '../../src/core/resource-processes.js'
import {
  ResourceCollector,
  ResourceCollectorError
} from '../../src/main/resource-collector.js'

function fakeCollectorScript(mode: 'ok' | 'silent' | 'crash' = 'ok'): string {
  return `
process.stdin.setEncoding('utf8')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line === 'exit') process.exit(0)
    if (line !== 'sample') continue
    if (${JSON.stringify(mode)} === 'silent') continue
    if (${JSON.stringify(mode)} === 'crash') process.exit(3)
    const now = Date.now()
    process.stdout.write(JSON.stringify({
      v: 1,
      t: now,
      cpuAtMs: now,
      lp: 4,
      sys: { mt: 1000, mf: 400, ms: now, vs: now, vols: [{ id: 'C:', t: 1000, f: 400 }] },
      procs: [{ pid: 42, ppid: null, name: 'fake.exe', created: now, cpuMs: 10, ws: 20, priv: 30, cmd: 'fake --arg' }]
    }) + '\\n')
  }
})
`
}

describe('ResourceCollector', () => {
  it('requests samples over stdin, parses NDJSON and stops cleanly', async () => {
    const collector = new ResourceCollector({
      command: process.execPath,
      args: ['-e', fakeCollectorScript('ok')]
    })
    collector.start()
    const first = await collector.requestSample(5000)
    const second = await collector.requestSample(5000)
    expect(first.processes[0]).toMatchObject({ pid: 42, cpuMs: 10 })
    expect(first.processes[0]).not.toHaveProperty('executablePath')
    expect(first.cpuAtMs).toBeTypeOf('number')
    expect(second.logicalProcessors).toBe(4)
    expect(second.volumesSampledAtMs).toBeTypeOf('number')
    expect(collector.running).toBe(true)
    expect(collector.pid).toBeTypeOf('number')
    await collector.stop()
    expect(collector.running).toBe(false)
  })

  it('computes CPU from script cpuAtMs anchors even when collector response delay varies', async () => {
    // 假采集器：第一次立即输出；第二次延迟 180ms 才输出，但 cpuAtMs 固定相隔 2000ms，
    // CPU 累计时间增加 200ms（1 核 -> 10%）。若用接收时刻差值，结果会明显偏小。
    const script = `
process.stdin.setEncoding('utf8')
let buffer = ''
let count = 0
const base = 1_700_000_000_000
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line === 'exit') process.exit(0)
    if (line !== 'sample') continue
    count += 1
    const sample = count
    const emit = () => {
      const cpuAtMs = base + (sample === 1 ? 0 : 2000)
      const cpuMs = sample === 1 ? 100 : 300
      process.stdout.write(JSON.stringify({
        v: 1,
        t: cpuAtMs,
        cpuAtMs,
        lp: 1,
        sys: { mt: 1000, mf: 400, ms: base, vs: base, vols: [] },
        procs: [{ pid: 42, ppid: null, name: 'fake.exe', created: base, cpuMs, ws: 20, priv: 30, cmd: 'fake --arg' }]
      }) + '\\n')
    }
    if (sample === 1) {
      setTimeout(emit, 10)
    } else {
      setTimeout(emit, 180 - 10)
    }
  }
})
`
    const collector = new ResourceCollector({
      command: process.execPath,
      args: ['-e', script]
    })
    collector.start()
    try {
      const first = await collector.requestSample(5000)
      const second = await collector.requestSample(5000)
      const key = processKey(42, 1_700_000_000_000)
      const firstResult = computeProcessCpu(first.processes, new Map(), first.cpuAtMs as number, 1)
      expect(firstResult.cpuByKey.get(key)).toBeNull()
      const secondResult = computeProcessCpu(
        second.processes,
        firstResult.next,
        second.cpuAtMs as number,
        1
      )
      expect(secondResult.cpuByKey.get(key)).toBe(10)
      expect(secondResult.systemCpuPercent).toBe(10)
    } finally {
      await collector.stop()
    }
  })

  it('times out when the collector does not answer', async () => {
    const collector = new ResourceCollector({
      command: process.execPath,
      args: ['-e', fakeCollectorScript('silent')]
    })
    collector.start()
    let caught: unknown
    try {
      await collector.requestSample(150)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ResourceCollectorError)
    expect((caught as ResourceCollectorError).code).toBe('COLLECTOR_TIMEOUT')
    collector.killNow()
    expect(collector.running).toBe(false)
  })

  it('rejects pending requests with COLLECTOR_EXITED when the child exits', async () => {
    const collector = new ResourceCollector({
      command: process.execPath,
      args: ['-e', fakeCollectorScript('crash')]
    })
    collector.start()
    let caught: unknown
    try {
      await collector.requestSample(5000)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ResourceCollectorError)
    expect((caught as ResourceCollectorError).code).toBe('COLLECTOR_EXITED')
    collector.killNow()
  })

  it('rejects malformed collector output instead of trusting it', async () => {
    const malformed = `
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (chunk.includes('sample')) process.stdout.write('{"v":1,"procs":"bad"}\\n')
})
`
    const collector = new ResourceCollector({
      command: process.execPath,
      args: ['-e', malformed]
    })
    collector.start()
    let caught: unknown
    try {
      await collector.requestSample(5000)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ResourceCollectorError)
    expect((caught as ResourceCollectorError).code).toBe('COLLECTOR_PARSE')
    collector.killNow()
  })
})
