import { mkdir, readFile, writeFile, rename, rm, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// Keep credentials outside ST data exports, extension folders and shared Android storage.
export function privateStore(dir) {
  const file = join(dir, 'session.json')
  return {
    async read() {
      let raw
      try { raw = await readFile(file, 'utf8') }
      catch (e) { if (e.code === 'ENOENT') return null; throw e }
      const record = JSON.parse(raw)
      if (typeof record?.host !== 'string') throw new Error('Invalid profile')
      return record
    },
    async write(record) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') await chmod(dir, 0o700)
      const temp = file + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
        await rename(temp, file)
      } finally { await rm(temp, { force: true }).catch(() => {}) }
    },
  }
}
