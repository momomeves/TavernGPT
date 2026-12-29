import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const read = name => readFile(new URL(name, root), 'utf8')

test('SillyTavern can load the Git checkout directly', async () => {
  const manifest = JSON.parse(await read('manifest.json'))
  assert.equal(manifest.display_name, 'TavernGPT')
  assert.equal(manifest.version, JSON.parse(await read('package.json')).version)
  for (const file of [manifest.js, manifest.css, 'install.sh']) {
    assert.ok((await stat(new URL(file, root))).isFile())
  }
  const ui = await import(new URL(manifest.js, root))
  for (const hook of Object.values(manifest.hooks)) assert.equal(typeof ui[hook], 'function')
})
