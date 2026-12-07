///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// plugin.json and a built module, checked together and reported. Imports
// nothing outside this package, so the build workflow can run it from a
// bare checkout.

import { declaresModule, validateManifest, withSource } from '../manifest/manifest.ts'
import { verifyWasm, type WasmCheck } from './verifyWasm.ts'

export interface CheckedFiles {
  ok: boolean
  manifest: unknown
  bytes: Uint8Array
  wasm: WasmCheck
}

export async function checkFiles(manifestPath: string, wasmPath: string): Promise<CheckedFiles> {
  const manifest: unknown = await Bun.file(manifestPath).json()
  const bytes = new Uint8Array(await Bun.file(wasmPath).arrayBuffer())

  // The developer site writes `source` from the commit it reads
  const manifestCheck = validateManifest(withSource(manifest, 'https://github.com/local/build', '0'.repeat(40), 'plugin.json'))
  const wasm = verifyWasm(bytes, manifest)
  // The registry builds, and waits for a build, only when the manifest says so
  if (!declaresModule(manifest)) manifestCheck.errors.push('A plugin with code declares it: add "module": "rust"')
  for (const error of manifestCheck.errors) console.error(`plugin.json: ${error}`)
  for (const error of wasm.errors) console.error(`wasm: ${error}`)
  const ok = manifestCheck.errors.length === 0 && wasm.ok
  if (ok) {
    console.log(`${wasmPath}: ${wasm.bytes} bytes, ${wasm.memoryPages} pages of memory to start`)
    for (const name of wasm.imports) console.log(`  imports ${name}`)
  }
  return { ok, manifest, bytes, wasm }
}
