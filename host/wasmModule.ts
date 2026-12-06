///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// Reads what verifyWasm needs straight from a module's bytes: imports with
// their limits, function signatures of imports and exports, and whether the
// module defines memory. WebAssembly.Module's own
// reflection does not report limits or signatures in every engine.

export interface FunctionType {
  params: number[]
  results: number[]
}

export interface Limits {
  minimum: number
  maximum?: number
  shared: boolean
  memory64: boolean
}

export type ModuleImport =
  | { module: string, name: string, kind: 'function', type: FunctionType }
  | { module: string, name: string, kind: 'memory', limits: Limits }
  | { module: string, name: string, kind: 'table' | 'global' | 'tag' }

export interface ModuleExport {
  name: string
  kind: 'function' | 'table' | 'memory' | 'global' | 'tag'
  type?: FunctionType
}

export interface ModuleInfo {
  imports: ModuleImport[]
  exports: ModuleExport[]
  definedMemories: number
}

export const cValueI32 = 0x7f

const cKinds = ['function', 'table', 'memory', 'global', 'tag'] as const

class Reader {
  at = 0
  constructor(readonly bytes: Uint8Array, readonly end = bytes.length) {}

  byte(): number {
    if (this.at >= this.end) throw new Error('unexpected end of module')
    return this.bytes[this.at++]!
  }

  // Unsigned LEB128, as far as 2^53
  u(): number {
    let result = 0
    let scale = 1
    for (let i = 0; i < 10; i++) {
      const b = this.byte()
      result += (b & 0x7f) * scale
      if ((b & 0x80) === 0) return result
      scale *= 128
    }
    throw new Error('malformed integer')
  }

  name(): string {
    const length = this.u()
    if (this.at + length > this.end) throw new Error('unexpected end of module')
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(this.bytes.subarray(this.at, this.at + length))
    this.at += length
    return text
  }

  limits(): Limits {
    const flags = this.byte()
    const minimum = this.u()
    const maximum = (flags & 0x01) !== 0 ? this.u() : undefined
    return { minimum, maximum, shared: (flags & 0x02) !== 0, memory64: (flags & 0x04) !== 0 }
  }
}

export function parseModule(bytes: Uint8Array): ModuleInfo {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  if (bytes.length < 8 || header.some((b, i) => bytes[i] !== b)) throw new Error('not a WebAssembly module')

  const types: FunctionType[] = []
  const functionTypes: number[] = [] // by function index, imports first
  const info: ModuleInfo = { imports: [], exports: [], definedMemories: 0 }
  const exported: { name: string, kind: number, index: number }[] = []
  const typeAt = (index: number): FunctionType => {
    const type = types[index]
    if (!type) throw new Error(`function type ${index} is not defined`)
    return type
  }

  const top = new Reader(bytes)
  top.at = 8
  while (top.at < bytes.length) {
    const id = top.byte()
    const size = top.u()
    const section = new Reader(bytes, top.at + size)
    section.at = top.at
    top.at += size
    if (top.at > bytes.length) throw new Error('section runs past the end of the module')

    if (id === 1) {
      for (let n = section.u(); n > 0; n--) {
        if (section.byte() !== 0x60) throw new Error('only plain function types are accepted')
        const params = Array.from({ length: section.u() }, () => section.byte())
        const results = Array.from({ length: section.u() }, () => section.byte())
        types.push({ params, results })
      }
    } else if (id === 2) {
      for (let n = section.u(); n > 0; n--) {
        const module = section.name()
        const name = section.name()
        const kind = section.byte()
        if (kind === 0) {
          const index = section.u()
          functionTypes.push(index)
          info.imports.push({ module, name, kind: 'function', type: typeAt(index) })
        } else if (kind === 1) {
          section.byte()
          section.limits()
          info.imports.push({ module, name, kind: 'table' })
        } else if (kind === 2) {
          info.imports.push({ module, name, kind: 'memory', limits: section.limits() })
        } else if (kind === 3) {
          section.byte()
          section.byte()
          info.imports.push({ module, name, kind: 'global' })
        } else if (kind === 4) {
          section.byte()
          section.u()
          info.imports.push({ module, name, kind: 'tag' })
        } else {
          throw new Error(`unknown import kind ${kind}`)
        }
      }
    } else if (id === 3) {
      for (let n = section.u(); n > 0; n--) functionTypes.push(section.u())
    } else if (id === 5) {
      info.definedMemories = section.u()
    } else if (id === 7) {
      for (let n = section.u(); n > 0; n--) {
        exported.push({ name: section.name(), kind: section.byte(), index: section.u() })
      }
    }
  }

  for (const { name, kind, index } of exported) {
    const kindName = cKinds[kind]
    if (!kindName) throw new Error(`unknown export kind ${kind}`)
    if (kindName !== 'function') {
      info.exports.push({ name, kind: kindName })
      continue
    }
    const typeIndex = functionTypes[index]
    if (typeIndex === undefined) throw new Error(`export ${name} names a function that is not defined`)
    info.exports.push({ name, kind: 'function', type: typeAt(typeIndex) })
  }
  return info
}
