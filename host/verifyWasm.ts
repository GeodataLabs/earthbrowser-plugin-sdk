///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// Checks a built module against its manifest: what a compiler cannot see.
// The build workflow runs it before a binary is attested, the developer
// tool runs it locally, and a host's loader repeats the import half, since
// a binary is untrusted wherever it was built (WASM_PLUGINS_PLAN.md).

import { grantsOf } from './grants.ts'
import {
  cAbiExports, cExports, cImports, cInterfacePackage, cInterfaceVersion, cMemoryImport, exportName,
  type CoreSignature, type ImportInterface,
} from './interface.ts'
import { cValueI32, parseModule, type FunctionType, type ModuleInfo } from './wasmModule.ts'

// Placeholder, like the plan's other numbers
export const cMaxWasmBytes = 4 * 1024 * 1024
const cPageBytes = 65536

export interface WasmCheck {
  ok: boolean
  errors: string[]
  warnings: string[]
  bytes: number
  memoryPages: number
  imports: string[]
}

function matches(type: FunctionType, expected: CoreSignature): boolean {
  return type.params.length === expected.params && type.results.length === expected.results
    && type.params.every(v => v === cValueI32) && type.results.every(v => v === cValueI32)
}

function describe(expected: CoreSignature): string {
  return `${expected.params} i32 in, ${expected.results} out`
}

export function verifyWasm(bytes: Uint8Array, manifest: unknown): WasmCheck {
  const errors: string[] = []
  const warnings: string[] = []
  const check: WasmCheck = { ok: false, errors, warnings, bytes: bytes.length, memoryPages: 0, imports: [] }

  if (bytes.length > cMaxWasmBytes) errors.push(`The module is ${bytes.length} bytes; the cap is ${cMaxWasmBytes}`)

  let info: ModuleInfo
  try {
    info = parseModule(bytes)
  } catch (e) {
    errors.push(`Cannot read the module: ${e instanceof Error ? e.message : String(e)}`)
    return check
  }

  const grants = grantsOf(manifest)
  const prefix = `${cInterfacePackage}/`
  const suffix = `@${cInterfaceVersion}`
  let memory = false

  for (const item of info.imports) {
    const label = `${item.module} ${item.name}`
    if (item.module === cMemoryImport.module && item.name === cMemoryImport.name) {
      if (item.kind !== 'memory') {
        errors.push(`${label} must be the memory`)
        continue
      }
      memory = true
      check.memoryPages = item.limits.minimum
      if (item.limits.shared) errors.push('The memory is shared: plugins are single-threaded, build without threads')
      if (item.limits.memory64) errors.push('The memory is 64-bit: plugins use 32-bit memory')
      continue
    }
    if (!item.module.startsWith(prefix)) {
      errors.push(`Import not permitted: ${label}. A plugin imports only from ${cInterfacePackage}`)
      continue
    }
    const at = item.module.lastIndexOf('@')
    const name = item.module.slice(prefix.length, at < 0 ? undefined : at) as ImportInterface
    const functions = Object.hasOwn(cImports, name) ? cImports[name] : undefined
    if (!functions) {
      errors.push(`Import not permitted: ${label}. There is no such interface`)
      continue
    }
    if (at < 0 || item.module.slice(at) !== suffix) {
      errors.push(`${label}: built for another interface version; this is ${cInterfaceVersion}`)
      continue
    }
    if (!grants.imports.includes(name)) {
      errors.push(`Import not permitted: ${label}. plugin.json does not grant "${name}"`)
      continue
    }
    const expected = Object.hasOwn(functions, item.name) ? functions[item.name] : undefined
    if (!expected) {
      errors.push(`Import not permitted: ${label}. The interface has no such function`)
      continue
    }
    if (item.kind !== 'function' || !matches(item.type, expected)) {
      errors.push(`${label} has the wrong signature; expected ${describe(expected)}`)
      continue
    }
    check.imports.push(label)
  }

  if (!memory) errors.push(`The module must import its memory as ${cMemoryImport.module}.${cMemoryImport.name} (link with --import-memory)`)
  if (info.definedMemories > 0) errors.push('The module defines its own memory; the host creates it, sized to the device')

  const required: Record<string, CoreSignature> = { ...cAbiExports }
  for (const name of grants.exports) {
    for (const [fn, expected] of Object.entries(cExports[name])) required[exportName(name, fn)] = expected
  }
  for (const [name, expected] of Object.entries(required)) {
    const found = info.exports.find(e => e.name === name)
    if (!found) errors.push(`Missing export ${name}`)
    else if (found.kind !== 'function' || !found.type || !matches(found.type, expected)) {
      errors.push(`Export ${name} has the wrong signature; expected ${describe(expected)}`)
    }
  }

  if (memory && typeof manifest === 'object' && manifest !== null) {
    const budgets = (manifest as { budgets?: { requires?: { memoryMb?: unknown } } }).budgets
    const requiresMb = budgets?.requires?.memoryMb
    if (typeof requiresMb === 'number' && check.memoryPages * cPageBytes > requiresMb * 1024 * 1024) {
      errors.push(`The module starts with ${check.memoryPages} pages (${(check.memoryPages * cPageBytes / 1048576).toFixed(1)} MB), more than budgets.requires.memoryMb (${requiresMb})`)
    }
  }

  check.ok = errors.length === 0
  return check
}
