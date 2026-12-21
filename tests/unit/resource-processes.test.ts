import { describe, expect, it } from 'vitest'
import {
  buildResourceProcessLayer,
  classifyProcessAccess,
  computeProcessCpu,
  isOpencodeServiceRoot,
  matchCommandLineToProjects,
  parseCollectorSample,
  processKey,
  resolveCollectorCpuAnchorMs,
  type RawCollectorProcess
} from '../../src/core/resource-processes.js'
import type { AppProcessMetric } from '../../src/shared/resources.js'

const projects = [
  { id: 'parent', name: 'Parent', path: 'D:\\work\\app', exists: true },
  { id: 'child', name: 'Child', path: 'D:\\work\\app\\sub', exists: true },
  { id: 'other', name: 'Other', path: 'D:\\work\\app2', exists: true },
  { id: 'missing', name: 'Missing', path: 'D:\\work\\gone', exists: false }
]

function rawProcess(overrides: Partial<RawCollectorProcess> & { pid: number }): RawCollectorProcess {
  return {
    parentPid: null,
    name: 'node.exe',
    createdAtMs: 1_700_000_000_000,
    cpuMs: 100,
    workingSetBytes: 10_000,
    privateBytes: 8_000,
    commandLine: 'node app.js',
    ...overrides
  }
}

function electron(pid: number, key: string, cpuPercent: number | null): AppProcessMetric {
  return {
    key,
    pid,
    kind: pid === 100 ? 'main' : 'renderer',
    label: pid === 100 ? '主进程' : '渲染进程',
    cpuPercent,
    workingSetBytes: 50_000,
    privateBytes: 40_000
  }
}

describe('parseCollectorSample', () => {
  it('parses valid payload and rejects invalid protocol', () => {
    const sample = parseCollectorSample(
      JSON.stringify({
        v: 1,
        t: 1_700_000_000_000,
        cpuAtMs: 1_700_000_000_050,
        lp: 16,
        sys: {
          mt: 34_000_000_000,
          mf: 18_000_000_000,
          ms: 1_700_000_000_100,
          vs: 1_700_000_000_200,
          vols: [{ id: 'C:', t: 1000, f: 400 }]
        },
        procs: [
          {
            pid: 12,
            ppid: 4,
            name: 'demo.exe',
            created: 1_700_000_000_000,
            cpuMs: 123,
            ws: 456,
            priv: 400,
            cmd: 'demo --x',
            exe: 'C:\\SENTINEL-EXE-PATH\\demo.exe'
          },
          { pid: -1, name: 'bad' },
          { pid: 13, name: '', cmd: '   ', ws: -5 }
        ]
      })
    )
    expect(sample.version).toBe(1)
    expect(sample.logicalProcessors).toBe(16)
    expect(sample.collectedAtMs).toBe(1_700_000_000_000)
    expect(sample.cpuAtMs).toBe(1_700_000_000_050)
    expect(sample.memoryTotalBytes).toBe(34_000_000_000)
    expect(sample.memorySampledAtMs).toBe(1_700_000_000_100)
    expect(sample.volumesSampledAtMs).toBe(1_700_000_000_200)
    expect(sample.volumes).toEqual([{ id: 'C:', totalBytes: 1000, freeBytes: 400 }])
    expect(sample.processes).toHaveLength(2)
    expect(sample.processes[0]).toMatchObject({ pid: 12, parentPid: 4, name: 'demo.exe', cpuMs: 123 })
    expect('executablePath' in sample.processes[0]).toBe(false)
    expect('exe' in sample.processes[0]).toBe(false)
    expect(JSON.stringify(sample)).not.toContain('SENTINEL-EXE-PATH')
    expect(sample.processes[1]).toMatchObject({
      pid: 13,
      name: 'PID 13',
      cpuMs: null,
      workingSetBytes: null,
      commandLine: null
    })
    expect(() => parseCollectorSample('not json')).toThrow()
    expect(() => parseCollectorSample(JSON.stringify({ v: 2 }))).toThrow(/版本/)
    expect(() => parseCollectorSample('')).toThrow()
  })

  it('treats cpuAtMs and volumesSampledAt as optional and rejects invalid values', () => {
    const legacy = parseCollectorSample(
      JSON.stringify({
        v: 1,
        t: 1_700_000_000_000,
        lp: 4,
        sys: { mt: 1000, mf: 500, ms: 1_700_000_000_000, vols: [] },
        procs: []
      })
    )
    expect(legacy.cpuAtMs).toBeNull()
    expect(legacy.volumesSampledAtMs).toBeNull()
    expect(legacy.memorySampledAtMs).toBe(1_700_000_000_000)

    for (const invalid of [null, 0, -5, '1000', true]) {
      const sample = parseCollectorSample(
        JSON.stringify({
          v: 1,
          t: 1_700_000_000_000,
          cpuAtMs: invalid,
          lp: 4,
          sys: { ms: invalid, vs: invalid, vols: [] },
          procs: []
        })
      )
      expect(sample.cpuAtMs).toBeNull()
      expect(sample.memorySampledAtMs).toBeNull()
      expect(sample.volumesSampledAtMs).toBeNull()
    }
  })
})

describe('resolveCollectorCpuAnchorMs', () => {
  it('uses cpuAtMs when valid and falls back to collectedAtMs in the script clock domain', () => {
    expect(resolveCollectorCpuAnchorMs({ cpuAtMs: 2000, collectedAtMs: 1000 })).toBe(2000)
    expect(resolveCollectorCpuAnchorMs({ cpuAtMs: null, collectedAtMs: 1000 })).toBe(1000)
    expect(resolveCollectorCpuAnchorMs({ cpuAtMs: 0, collectedAtMs: 1000 })).toBe(1000)
    expect(resolveCollectorCpuAnchorMs({ cpuAtMs: -1, collectedAtMs: 1000 })).toBe(1000)
    expect(resolveCollectorCpuAnchorMs({ cpuAtMs: null, collectedAtMs: null })).toBeNull()
    expect(resolveCollectorCpuAnchorMs({ cpuAtMs: Number.NaN, collectedAtMs: 0 })).toBeNull()
  })
})

describe('computeProcessCpu', () => {
  it('returns null on first sample and computes system-wide percentages on the next', () => {
    const before = [
      rawProcess({ pid: 10, createdAtMs: 1000, cpuMs: 1000 }),
      rawProcess({ pid: 11, createdAtMs: 1000, cpuMs: 2000 })
    ]
    const first = computeProcessCpu(before, new Map(), 10_000, 4)
    expect(first.systemCpuPercent).toBeNull()
    expect(first.cpuByKey.get(processKey(10, 1000))).toBeNull()
    expect(first.cpuByKey.get(processKey(11, 1000))).toBeNull()

    const after = [
      rawProcess({ pid: 10, createdAtMs: 1000, cpuMs: 1400 }),
      rawProcess({ pid: 11, createdAtMs: 1000, cpuMs: 2200 }),
      rawProcess({ pid: 12, createdAtMs: 2000, cpuMs: 500 })
    ]
    const second = computeProcessCpu(after, first.next, 12_000, 4)
    // pid 10: 400ms over 2s * 4 cores = 5%; pid 11: 200ms = 2.5%; total 7.5%.
    expect(second.cpuByKey.get(processKey(10, 1000))).toBe(5)
    expect(second.cpuByKey.get(processKey(11, 1000))).toBe(2.5)
    expect(second.cpuByKey.get(processKey(12, 2000))).toBeNull()
    expect(second.systemCpuPercent).toBe(7.5)
  })

  it('uses script-domain sample timestamps so CPU% is independent of receive delays', () => {
    const key = processKey(30, 1_700_000_000_000)
    const first = computeProcessCpu(
      [rawProcess({ pid: 30, cpuMs: 100 })],
      new Map(),
      1_700_000_001_000,
      1
    )
    expect(first.cpuByKey.get(key)).toBeNull()
    // 采集器实际读取间隔 2s（cpuAt 1000 -> 3000），累计 CPU +200ms：1 核 -> 10%。
    const second = computeProcessCpu(
      [rawProcess({ pid: 30, cpuMs: 300 })],
      first.next,
      1_700_000_003_000,
      1
    )
    expect(second.cpuByKey.get(key)).toBe(10)

    // 另一种接收延迟不影响结果：同样是 +200ms / 2s 仍为 10%。
    const repeatedFirst = computeProcessCpu(
      [rawProcess({ pid: 30, cpuMs: 100 })],
      new Map(),
      2_000,
      1
    )
    const repeatedSecond = computeProcessCpu(
      [rawProcess({ pid: 30, cpuMs: 300 })],
      repeatedFirst.next,
      4_000,
      1
    )
    expect(repeatedSecond.cpuByKey.get(key)).toBe(10)
  })

  it('does not produce abnormal values when anchors are missing, equal or backwards', () => {
    const key = processKey(31, 1_700_000_000_000)
    const first = computeProcessCpu([rawProcess({ pid: 31, cpuMs: 100 })], new Map(), 5_000, 1)
    const sameTime = computeProcessCpu(
      [rawProcess({ pid: 31, cpuMs: 200 })],
      first.next,
      5_000,
      1
    )
    expect(sameTime.cpuByKey.get(key)).toBeNull()
    expect(sameTime.systemCpuPercent).toBeNull()

    const backwards = computeProcessCpu(
      [rawProcess({ pid: 31, cpuMs: 250 })],
      first.next,
      4_999,
      1
    )
    expect(backwards.cpuByKey.get(key)).toBeNull()
    expect(backwards.systemCpuPercent).toBeNull()

    // 极大增量被钳制在 100%，不会出现 >100 的异常值。
    const huge = computeProcessCpu(
      [rawProcess({ pid: 31, cpuMs: 1_000_000 })],
      first.next,
      5_001,
      1
    )
    expect(huge.cpuByKey.get(key)).toBe(100)
    expect(huge.systemCpuPercent).toBe(100)
  })

  it('handles counter reset and missing cpu without inventing zeros', () => {
    const before = [rawProcess({ pid: 20, createdAtMs: 1000, cpuMs: 5000 })]
    const first = computeProcessCpu(before, new Map(), 1000, 8)
    const reset = computeProcessCpu(
      [rawProcess({ pid: 20, createdAtMs: 1000, cpuMs: 10 }), rawProcess({ pid: 21, cpuMs: null })],
      first.next,
      3000,
      8
    )
    expect(reset.cpuByKey.get(processKey(20, 1000))).toBeNull()
    expect(reset.systemCpuPercent).toBeNull()
    expect(reset.next.has(processKey(21, 1_700_000_000_000))).toBe(false)
  })
})

describe('classifyProcessAccess', () => {
  it('marks full only when all four public fields are available', () => {
    const full = {
      cpuMs: 10,
      commandLine: 'node app.js',
      workingSetBytes: 100,
      privateBytes: 80
    }
    expect(classifyProcessAccess(full)).toBe('full')
    expect(
      classifyProcessAccess({
        cpuMs: null,
        commandLine: null,
        workingSetBytes: null,
        privateBytes: null
      })
    ).toBe('denied')
    expect(classifyProcessAccess({ ...full, workingSetBytes: null })).toBe('limited')
    expect(classifyProcessAccess({ ...full, privateBytes: null })).toBe('limited')
    expect(classifyProcessAccess({ ...full, cpuMs: null })).toBe('limited')
    expect(classifyProcessAccess({ ...full, commandLine: null })).toBe('limited')
    expect(classifyProcessAccess({ ...full, commandLine: '   ' })).toBe('limited')
    expect(
      classifyProcessAccess({
        cpuMs: 10,
        commandLine: 'node app.js',
        workingSetBytes: null,
        privateBytes: null
      })
    ).toBe('limited')
    expect(
      classifyProcessAccess({
        cpuMs: null,
        commandLine: null,
        workingSetBytes: 100,
        privateBytes: 80
      })
    ).toBe('limited')
    expect(
      classifyProcessAccess({
        cpuMs: 10,
        commandLine: null,
        workingSetBytes: 100,
        privateBytes: 80
      })
    ).toBe('limited')
  })
})

describe('matchCommandLineToProjects', () => {
  it('matches boundary, separators and nested projects by longest path', () => {
    expect(
      matchCommandLineToProjects('node --cwd=D:/WORK/APP/src/index.js --port 3000', projects)
    ).toEqual({ projectId: 'parent', ambiguous: false })
    expect(matchCommandLineToProjects('node D:\\work\\app\\sub\\index.js', projects)).toEqual({
      projectId: 'child',
      ambiguous: false
    })
    expect(matchCommandLineToProjects('"D:\\work\\app\\file with space.txt"', projects)).toEqual({
      projectId: 'parent',
      ambiguous: false
    })
    expect(matchCommandLineToProjects('node D:\\work\\app2\\index.js', projects)).toEqual({
      projectId: 'other',
      ambiguous: false
    })
    expect(matchCommandLineToProjects('node D:\\work\\app-extra\\index.js', projects)).toEqual({
      projectId: null,
      ambiguous: false
    })
    expect(matchCommandLineToProjects('node D:\\work\\application\\index.js', projects)).toEqual({
      projectId: null,
      ambiguous: false
    })
    expect(matchCommandLineToProjects('node D:\\work\\gone\\index.js', projects)).toEqual({
      projectId: null,
      ambiguous: false
    })
  })

  it('matches common cmd/PowerShell separators such as &&, |, redirection and --cwd:', () => {
    expect(
      matchCommandLineToProjects('cmd /c "cd /d D:\\work\\app&&npm start"', projects)
    ).toEqual({ projectId: 'parent', ambiguous: false })
    expect(matchCommandLineToProjects('node --cwd:D:\\work\\app', projects)).toEqual({
      projectId: 'parent',
      ambiguous: false
    })
    expect(matchCommandLineToProjects('node --cwd:D:/WORK/APP/sub/run.js', projects)).toEqual({
      projectId: 'child',
      ambiguous: false
    })
    expect(matchCommandLineToProjects('D:\\work\\app>build.log', projects)).toEqual({
      projectId: 'parent',
      ambiguous: false
    })
    expect(matchCommandLineToProjects('type <D:\\work\\app\\input.txt', projects)).toEqual({
      projectId: 'parent',
      ambiguous: false
    })
    expect(matchCommandLineToProjects('D:\\work\\app|more', projects)).toEqual({
      projectId: 'parent',
      ambiguous: false
    })
    expect(matchCommandLineToProjects('cd D:\\work\\app&dir', projects)).toEqual({
      projectId: 'parent',
      ambiguous: false
    })

    // 反例：路径段延续、ADS 冒号、非边界前缀都不应误匹配。
    expect(matchCommandLineToProjects('node D:\\work\\app3\\x.js', projects)).toEqual({
      projectId: null,
      ambiguous: false
    })
    expect(matchCommandLineToProjects('node D:\\work\\app:stream', projects)).toEqual({
      projectId: null,
      ambiguous: false
    })
    expect(matchCommandLineToProjects('node D:\\work\\app-extra\\x.js', projects)).toEqual({
      projectId: null,
      ambiguous: false
    })
    expect(matchCommandLineToProjects('node C:\\x\\D:\\work\\app\\x.js', projects)).toEqual({
      projectId: null,
      ambiguous: false
    })
  })

  it('does not attribute a command line that references multiple distinct projects', () => {
    const result = matchCommandLineToProjects(
      'node D:\\work\\app\\other\\a.js D:\\work\\app\\sub\\b.js',
      projects
    )
    expect(result).toEqual({ projectId: null, ambiguous: true })
    expect(matchCommandLineToProjects('code D:\\work\\app D:\\work\\app2', projects)).toEqual({
      projectId: null,
      ambiguous: true
    })
    expect(matchCommandLineToProjects('cd /d D:\\work\\app&&node D:\\work\\app2', projects)).toEqual({
      projectId: null,
      ambiguous: true
    })
    expect(matchCommandLineToProjects(null, projects)).toEqual({
      projectId: null,
      ambiguous: false
    })
  })
})

describe('isOpencodeServiceRoot', () => {
  it('recognizes shared service commands and ignores run/status prompts', () => {
    expect(
      isOpencodeServiceRoot({
        name: 'opencode.exe',
        commandLine: 'C:\\tools\\opencode.exe serve --service'
      })
    ).toBe(true)
    expect(
      isOpencodeServiceRoot({
        name: 'opencode.exe',
        commandLine: '"C:\\Program Files\\OpenCode\\opencode.exe" serve --service'
      })
    ).toBe(true)
    expect(
      isOpencodeServiceRoot({
        name: 'node.exe',
        commandLine: 'node C:\\tools\\node_modules\\opencode\\bin\\opencode.js serve'
      })
    ).toBe(true)
    expect(
      isOpencodeServiceRoot({
        name: 'opencode.exe',
        commandLine: 'opencode.exe run fix service and serve bugs'
      })
    ).toBe(false)
    expect(
      isOpencodeServiceRoot({
        name: 'opencode.exe',
        commandLine: 'opencode.exe service status'
      })
    ).toBe(false)
    expect(isOpencodeServiceRoot({ name: 'opencode.exe', commandLine: null })).toBe(false)
  })
})

describe('buildResourceProcessLayer', () => {
  const secret = 'SENTINEL-COMMAND-LINE-SECRET'
  const raw: RawCollectorProcess[] = [
    rawProcess({ pid: 100, parentPid: 1, name: '羽书.exe', commandLine: `"C:\\app\\羽书.exe" --project D:\\work\\app ${secret}` }),
    rawProcess({ pid: 200, name: 'powershell.exe', commandLine: `powershell -EncodedCommand abc ${secret}`, parentPid: 100 }),
    rawProcess({ pid: 300, name: 'opencode.exe', commandLine: 'C:\\tools\\opencode.exe serve --service', cpuMs: 500 }),
    rawProcess({ pid: 301, parentPid: 300, name: 'opencode-pty.exe', commandLine: 'opencode-pty --runtime-dir C:\\Users\\demo\\AppData\\Local\\opencode', cpuMs: 300 }),
    rawProcess({ pid: 302, parentPid: 301, name: 'node.exe', commandLine: `node D:\\work\\app\\sub\\mcp.js ${secret}`, cpuMs: 200 }),
    rawProcess({ pid: 400, name: 'node.exe', commandLine: `node D:\\work\\app\\server.js ${secret}`, cpuMs: 400, createdAtMs: 1_700_000_001_000 }),
    rawProcess({ pid: 401, name: 'node.exe', commandLine: `node D:\\work\\app2\\server.js ${secret}`, cpuMs: 600 }),
    rawProcess({ pid: 402, name: 'node.exe', commandLine: 'node D:\\work\\app\\a.js D:\\work\\app2\\b.js' }),
    rawProcess({ pid: 500, name: 'System', cpuMs: null, workingSetBytes: null, privateBytes: null, commandLine: null })
  ]
  const cpuByKey = new Map<string, number | null>([
    [processKey(100, 1_700_000_000_000), 1],
    [processKey(200, 1_700_000_000_000), 0.5],
    [processKey(300, 1_700_000_000_000), 2],
    [processKey(301, 1_700_000_000_000), 1.5],
    [processKey(302, 1_700_000_000_000), 0.5],
    [processKey(400, 1_700_000_001_000), 4],
    [processKey(401, 1_700_000_000_000), 3],
    [processKey(402, 1_700_000_000_000), 1],
    [processKey(500, 1_700_000_000_000), null]
  ])

  it('classifies app/collector/shared/project/unattributed without double counting', () => {
    const layer = buildResourceProcessLayer({
      processes: raw,
      cpuByKey,
      electronProcesses: [electron(100, 'electron:100:1', 1)],
      collectorPid: 200,
      projects
    })

    const byPid = new Map(layer.processes.map((row) => [row.pid, row]))
    expect(byPid.get(100)).toMatchObject({
      category: 'app',
      attribution: 'app-electron',
      appKind: 'main',
      cpuPercent: 1
    })
    expect(byPid.get(200)).toMatchObject({
      category: 'app',
      attribution: 'app-collector',
      appKind: 'collector',
      cpuPercent: 0.5
    })
    // 共享服务根进程和未明确命中项目路径的后代（PTY 等）归共享；
    // 后代命令行明确命中子项目路径时归入子项目，不重复计入共享。
    expect(byPid.get(300)).toMatchObject({ category: 'shared', attribution: 'shared-opencode' })
    expect(byPid.get(301)).toMatchObject({ category: 'shared', attribution: 'shared-opencode' })
    expect(byPid.get(302)).toMatchObject({
      category: 'project',
      attribution: 'project-path',
      projectId: 'child'
    })
    expect(byPid.get(400)).toMatchObject({
      category: 'project',
      attribution: 'project-path',
      projectId: 'parent'
    })
    expect(byPid.get(401)).toMatchObject({ projectId: 'other' })
    expect(byPid.get(402)).toMatchObject({
      category: 'unattributed',
      attribution: 'ambiguous'
    })
    expect(byPid.get(500)).toMatchObject({
      category: 'unattributed',
      attribution: 'none',
      access: 'denied',
      cpuPercent: null
    })

    expect(layer.appProcesses.map((item) => item.pid)).toEqual([100, 200])
    expect(layer.appTotals).toMatchObject({ processCount: 2, cpuPercent: 1.5 })
    expect(layer.projectTotals.parent).toMatchObject({ processCount: 1, cpuPercent: 4 })
    expect(layer.projectTotals.child).toMatchObject({ processCount: 1, cpuPercent: 0.5 })
    expect(layer.projectTotals.other).toMatchObject({ processCount: 1, cpuPercent: 3 })
    expect(layer.projectTotals.missing).toMatchObject({ processCount: 0 })
    expect(layer.sharedGroups).toHaveLength(1)
    expect(layer.sharedGroups[0]).toMatchObject({
      id: 'opencode-service',
      processKeys: expect.any(Array)
    })
    expect(layer.sharedGroups[0].totals).toMatchObject({ processCount: 2, cpuPercent: 3.5 })
    expect(layer.unattributed).toMatchObject({
      processCount: 2,
      cpuPercent: 1,
      limitedCount: 1
    })
    expect(layer.ambiguousCount).toBe(1)
    expect(layer.deniedCount).toBe(1)

    const sumCounts =
      layer.appTotals.processCount +
      Object.values(layer.projectTotals).reduce((sum, item) => sum + item.processCount, 0) +
      layer.sharedGroups[0].totals.processCount +
      layer.unattributed.processCount
    expect(sumCounts).toBe(layer.processes.length)
    expect(layer.processes).toHaveLength(raw.length)
  })

  it('moves ambiguous descendants of shared services to unattributed and counts them', () => {
    const sharedRaw: RawCollectorProcess[] = [
      rawProcess({
        pid: 600,
        name: 'opencode.exe',
        commandLine: 'C:\\tools\\opencode.exe serve --service',
        createdAtMs: 1_700_000_000_000
      }),
      rawProcess({
        pid: 601,
        parentPid: 600,
        name: 'node.exe',
        commandLine: 'node D:\\work\\app\\a.js D:\\work\\app2\\b.js',
        createdAtMs: 1_700_000_000_000
      }),
      rawProcess({
        pid: 602,
        parentPid: 600,
        name: 'node.exe',
        commandLine: 'node C:\\tools\\opencode-pty.js',
        createdAtMs: 1_700_000_000_000
      })
    ]
    const layer = buildResourceProcessLayer({
      processes: sharedRaw,
      cpuByKey: new Map(),
      electronProcesses: [],
      collectorPid: null,
      projects
    })
    const byPid = new Map(layer.processes.map((row) => [row.pid, row]))
    expect(byPid.get(600)).toMatchObject({ category: 'shared', attribution: 'shared-opencode' })
    expect(byPid.get(602)).toMatchObject({ category: 'shared', attribution: 'shared-opencode' })
    expect(byPid.get(601)).toMatchObject({
      category: 'unattributed',
      attribution: 'ambiguous'
    })
    expect(layer.ambiguousCount).toBe(1)
    expect(layer.sharedGroups[0].totals.processCount).toBe(2)
    expect(layer.sharedGroups[0].processKeys).not.toContain(byPid.get(601)?.key)
    expect(layer.unattributed.processCount).toBe(1)
  })

  it('sanitizes raw command lines and executable paths out of the layer', () => {
    const layer = buildResourceProcessLayer({
      processes: raw,
      cpuByKey,
      electronProcesses: [electron(100, 'electron:100:1', 1)],
      collectorPid: 200,
      projects
    })
    const serialized = JSON.stringify(layer)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('commandLine')
    expect(serialized).not.toContain('executablePath')
    expect(serialized).not.toContain('EncodedCommand')
  })

  it('keeps collector labeled as app even before raw metrics include it', () => {
    const layer = buildResourceProcessLayer({
      processes: [],
      cpuByKey: new Map(),
      electronProcesses: [electron(100, 'electron:100:1', null)],
      collectorPid: 999,
      projects: []
    })
    expect(layer.appProcesses.map((item) => item.pid)).toEqual([100, 999])
    expect(layer.appProcesses[1]).toMatchObject({ kind: 'collector', cpuPercent: null })
    expect(layer.processes.find((item) => item.pid === 999)).toMatchObject({
      category: 'app',
      access: 'limited'
    })
  })
})
