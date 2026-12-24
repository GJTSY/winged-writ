import { beforeEach, describe, expect, it } from 'vitest'

const storeModule = (await import(['..', '..', 'src', 'renderer', 'src', 'store'].join('/'))) as {
  useAppStore: any
}
const { useAppStore } = storeModule

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('renderer store request ordering', () => {
  beforeEach(() => {
    useAppStore.setState({
      skills: [],
      sources: [],
      registryPlugins: [],
      injection: null,
      config: null,
      opencodeError: null
    })
  })

  it('drops stale refreshConfig and refreshSkills responses', async () => {
    const firstConfig = deferred<unknown>()
    const secondConfig = deferred<unknown>()
    const skillsResponses = [deferred<unknown>(), deferred<unknown>()]
    const injectionResponses = [deferred<unknown>(), deferred<unknown>()]
    let configCalls = 0
    let skillsCalls = 0
    ;(globalThis as unknown as { window: unknown }).window = {
      writ: {
        settings: {
          get: () => {
            configCalls += 1
            return configCalls === 1 ? firstConfig.promise : secondConfig.promise
          }
        },
        skills: {
          scan: () => {
            skillsCalls += 1
            return skillsResponses[skillsCalls - 1].promise
          }
        },
        injection: {
          status: () => injectionResponses[skillsCalls - 1].promise
        }
      }
    }

    const firstRefresh = useAppStore.getState().refreshConfig()
    const secondRefresh = useAppStore.getState().refreshConfig()
    const configA = { schemaVersion: 1, marker: 'old' }
    const configB = { schemaVersion: 1, marker: 'new' }
    secondConfig.resolve(configB)
    await secondRefresh
    expect((useAppStore.getState().config as unknown as { marker?: string })?.marker).toBe('new')
    firstConfig.resolve(configA)
    await firstRefresh
    expect((useAppStore.getState().config as unknown as { marker?: string })?.marker).toBe('new')

    const firstSkills = useAppStore.getState().refreshSkills()
    const secondSkills = useAppStore.getState().refreshSkills()
    const scanB = { skills: [{ id: 'skill-b' }], sources: [], registryPlugins: [], opencodeError: null }
    const injectionB = { enabled: true }
    skillsResponses[1].resolve(scanB)
    injectionResponses[1].resolve(injectionB)
    await secondSkills
    expect(useAppStore.getState().skills[0]?.id).toBe('skill-b')
    expect(useAppStore.getState().injection).toEqual(injectionB)

    const scanA = { skills: [{ id: 'skill-a' }], sources: [], registryPlugins: [], opencodeError: null }
    const injectionA = { enabled: false }
    skillsResponses[0].resolve(scanA)
    injectionResponses[0].resolve(injectionA)
    await firstSkills
    expect(useAppStore.getState().skills[0]?.id).toBe('skill-b')
    expect(useAppStore.getState().injection).toEqual(injectionB)
  })
})
