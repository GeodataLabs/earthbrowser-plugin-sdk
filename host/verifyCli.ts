///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// bun host/verifyCli.ts <plugin.json> <plugin.wasm>
// The build workflow's check. cli.ts has the same check and the mock host.

import { checkFiles } from './checkFiles.ts'

const [manifestPath, wasmPath] = process.argv.slice(2)
if (!manifestPath || !wasmPath) {
  console.error('usage: verifyCli.ts <plugin.json> <plugin.wasm>')
  process.exit(2)
}
const { ok } = await checkFiles(manifestPath, wasmPath)
process.exit(ok ? 0 : 1)
