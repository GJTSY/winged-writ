import { parentPort, workerData } from 'node:worker_threads'
import type { UsageScanProgress } from '../shared/types.js'
import { rebuildUsage, scanUsage } from '../core/services.js'
import type { UsageSyncOptions, UsageSyncResult } from '../core/usage-db.js'

type WorkerOptions = Pick<UsageSyncOptions, 'force' | 'dbPath'> & { rebuild?: boolean }
interface WorkerInput {
  options?: WorkerOptions
}

let cancelled = false

parentPort?.on('message', (message: unknown) => {
  if (message && typeof message === 'object' && (message as { type?: string }).type === 'cancel') {
    cancelled = true
  }
})

async function run(): Promise<void> {
  const input = (workerData ?? {}) as WorkerInput
  const options = input.options ?? {}
  try {
    const common = {
      force: options.force,
      dbPath: options.dbPath,
      shouldCancel: () => cancelled,
      onProgress: (progress: UsageScanProgress) => {
        parentPort?.postMessage({ type: 'progress', progress })
      }
    }
    const result: UsageSyncResult = options.rebuild
      ? await rebuildUsage(common)
      : await scanUsage(common)
    parentPort?.postMessage({ type: 'done', result })
  } catch (error) {
    parentPort?.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
      code: (error as { code?: string } | null)?.code
    })
  } finally {
    parentPort?.removeAllListeners()
    parentPort?.close()
  }
}

void run()
