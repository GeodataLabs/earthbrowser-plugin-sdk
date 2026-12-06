///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// bun host/cli.ts verify <plugin.json> <plugin.wasm>
// bun host/cli.ts run <plugin.json> <plugin.wasm> [dataset=file.arrow ...]

import { validateManifest, withSource } from '../../earthbrowser-developer/shared/manifest.ts'
import { MockHost } from './mockHost.ts'
import { verifyWasm } from './verifyWasm.ts'

const [command, manifestPath, wasmPath, ...rest] = process.argv.slice(2)

if ((command !== 'verify' && command !== 'run') || !manifestPath || !wasmPath) {
  console.error('usage: cli.ts verify <plugin.json> <plugin.wasm>\n       cli.ts run <plugin.json> <plugin.wasm> [dataset=file.arrow ...]')
  process.exit(2)
}

const manifest: unknown = await Bun.file(manifestPath).json()
const bytes = new Uint8Array(await Bun.file(wasmPath).arrayBuffer())

// The developer site writes `source` from the commit it reads
const manifestCheck = validateManifest(withSource(manifest, 'https://github.com/local/build', '0'.repeat(40), 'plugin.json'))
const wasmCheck = verifyWasm(bytes, manifest)
for (const error of manifestCheck.errors) console.error(`plugin.json: ${error}`)
for (const error of wasmCheck.errors) console.error(`wasm: ${error}`)
if (manifestCheck.errors.length > 0 || !wasmCheck.ok) process.exit(1)

console.log(`${wasmPath}: ${wasmCheck.bytes} bytes, ${wasmCheck.memoryPages} pages of memory to start`)
for (const name of wasmCheck.imports) console.log(`  imports ${name}`)

if (command === 'run') {
  const datasets: Record<string, Uint8Array> = {}
  for (const pair of rest) {
    const [id, file] = pair.split('=')
    if (!id || !file) continue
    datasets[id] = new Uint8Array(await Bun.file(file).arrayBuffer())
  }
  const host = await MockHost.load(bytes, manifest, { datasets })
  host.init({ locale: 'en-US' })
  host.flush()
  for (const { level, message } of host.logs) console.log(`  log ${level}: ${message}`)
  for (const layer of host.liveLayers()) console.log(`  layer ${JSON.stringify(layer.spec)}: ${layer.arrow?.length ?? 0} bytes, ${layer.updates} updates`)
  for (const { slot, spec } of host.uiUpdates) console.log(`  ui ${slot}: ${JSON.stringify(spec)}`)
  for (const call of host.calls) console.log(`  call ${call.fn}: ${call.ms.toFixed(2)} ms${call.overBudget ? ' OVER BUDGET' : ''}`)
}
