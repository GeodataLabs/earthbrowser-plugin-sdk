///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// A stand-in for the app's plugin host: loads a built module the way the
// loader in WASM_PLUGINS_PLAN.md does (verify, host-owned memory, only the
// granted imports) and answers the imports from fixtures. It is for proving
// the interface and for a plugin's own tests, and is the start of the
// conformance suite. Not here: the worker, the watchdog, SQL confinement
// (the database is bun's SQLite with no authorizer) and real dataset queries
// (a query answers with the whole fixture). Rows cross as columns or as an
// Arrow stream, whichever the plugin asked for; the Arrow work is done here.

import { Database } from 'bun:sqlite'
import { tableFromArrays, tableFromIPC, tableToIPC, type Table } from 'apache-arrow'
import { cColumnKinds, checkColumns, ColumnError, columnsToTable, tableToColumns, type ColumnValues, type HostColumn } from './columns.ts'
import { grantsOf, type Grants } from './grants.ts'
import {
  cAbiExports, cErrorCodes, cLogLevels, cMemoryImport, cRowFormats, exportName, importModule,
  type ErrorCode, type ExportInterface, type ImportInterface, type LogLevel, type RowFormat,
} from './interface.ts'
import { verifyWasm } from './verifyWasm.ts'

const cPageBytes = 65536
// A `column` record in the plugin's memory: name, data, validity
const cColumnBytes = 40
const cMaxColumns = 256
const cPostInit = Object.keys(cAbiExports).find(name => name.startsWith('cabi_post_'))!

export interface MockHostOptions {
  // Arrow IPC streams by dataset id
  datasets?: Record<string, Uint8Array>
  // The grant; defaults to the manifest's budgets.requires
  memoryMb?: number
  cpuMsPerCall?: number
  // A reader tab: database writes are refused
  readOnly?: boolean
  view?: unknown
}

export interface MockLayer {
  handle: number
  spec: Record<string, unknown>
  arrow: Uint8Array | null
  updates: number
  removed: boolean
}

export interface MockCall {
  fn: string
  ms: number
  overBudget: boolean
}

type Answer = { request: number, table: Table, format: RowFormat } | { request: number, error: ErrorCode }
type HostFunction = (...args: number[]) => number | void
type GuestFunction = (...args: number[]) => number

class HostError extends Error {
  constructor(readonly code: ErrorCode, message?: string) {
    super(message ?? code)
  }
}

export class MockHost {
  readonly logs: { level: LogLevel, message: string }[] = []
  readonly layers: MockLayer[] = []
  readonly uiUpdates: { slot: string, spec: unknown }[] = []
  readonly storage = new Map<string, Uint8Array>()
  readonly calls: MockCall[] = []
  readonly database = new Database(':memory:')
  readOnly: boolean
  view: unknown

  private exports: Record<string, GuestFunction> = {}
  private readonly datasets = new Map<number, string>()
  private readonly answers: Answer[] = []
  private readonly resumes: number[] = []
  private nextHandle = 1
  private nextRequest = 1
  private callStarted = 0
  private ready = false

  private constructor(
    readonly grants: Grants,
    readonly memory: WebAssembly.Memory,
    readonly cpuMsPerCall: number,
    private readonly fixtures: Record<string, Uint8Array>,
    options: MockHostOptions,
  ) {
    this.readOnly = options.readOnly ?? false
    this.view = options.view ?? { lat: 0, lon: 0, altitudeKm: 12000, time: '2026-12-06T00:00:00Z' }
  }

  static async load(bytes: Uint8Array, manifest: unknown, options: MockHostOptions = {}): Promise<MockHost> {
    const check = verifyWasm(bytes, manifest)
    if (!check.ok) throw new Error(`The module failed verification:\n  ${check.errors.join('\n  ')}`)

    const requires = (manifest as { budgets?: { requires?: { memoryMb?: number, cpuMsPerCall?: number } } }).budgets?.requires
    const memoryMb = options.memoryMb ?? requires?.memoryMb ?? 16
    const maximum = Math.floor(memoryMb * 1024 * 1024 / cPageBytes)
    if (check.memoryPages > maximum) throw new Error('memory grant too small')
    // Host-owned, so the cap cannot be raised by the module
    const memory = new WebAssembly.Memory({ initial: check.memoryPages, maximum })

    const host = new MockHost(grantsOf(manifest), memory, options.cpuMsPerCall ?? requires?.cpuMsPerCall ?? 8, options.datasets ?? {}, options)
    const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {
      [cMemoryImport.module]: { [cMemoryImport.name]: memory },
    }
    // Only granted interfaces exist
    for (const name of host.grants.imports) imports[importModule(name)] = host.guarded(host.importsOf(name))

    const instance = await WebAssembly.instantiate(await WebAssembly.compile(bytes as BufferSource), imports)
    host.exports = instance.exports as unknown as Record<string, GuestFunction>
    host.ready = true
    return host
  }

  // A module with imported memory has a start function, which the linker
  // writes to copy its data in. It runs inside instantiate, so a host times
  // instantiation like any call, and nothing may call the host from there.
  private guarded(functions: Record<string, HostFunction>): Record<string, HostFunction> {
    const guarded: Record<string, HostFunction> = {}
    for (const [name, fn] of Object.entries(functions)) {
      guarded[name] = (...args) => {
        if (!this.ready) throw new Error(`the plugin called ${name} while it was being instantiated`)
        return fn(...args)
      }
    }
    return guarded
  }

  // ---- calls into the plugin -------------------------------------------

  init(config: unknown = {}): void {
    const [ptr, len] = this.passString(JSON.stringify(config))
    const ret = this.call('lifecycle', 'init', ptr, len)
    const view = this.data()
    const failed = view.getUint8(ret) !== 0
    const reason = failed ? this.readString(view.getUint32(ret + 4, true), view.getUint32(ret + 8, true)) : ''
    this.exports[cPostInit]!(ret)
    if (failed) throw new Error(`init failed: ${reason}`)
  }

  shutdown(): void {
    this.call('lifecycle', 'shutdown')
  }

  budgetChange(grant: unknown): void {
    this.call('lifecycle', 'on-budget-change', ...this.passString(JSON.stringify(grant)))
  }

  uiEvent(event: { id: string, value: unknown }): void {
    this.call('ui-events', 'on-ui-event', ...this.passString(JSON.stringify(event)))
  }

  viewChange(view: unknown): void {
    this.view = view
    this.call('view-events', 'on-view-change', ...this.passString(JSON.stringify(view)))
  }

  // Delivers the answers and deferred turns the plugin is waiting for, and
  // whatever those lead to. Returns how many calls it made.
  flush(): number {
    let made = 0
    while (this.answers.length > 0 || this.resumes.length > 0) {
      if (++made > 10000) throw new Error('the plugin never settles')
      const answer = this.answers.shift()
      if (answer) {
        if ('error' in answer) this.call('data-events', 'on-data', answer.request, 1, cErrorCodes.indexOf(answer.error), 0, 0)
        else this.call('data-events', 'on-data', answer.request, 0, ...this.passRows(answer.table, answer.format))
        continue
      }
      this.call('resume-events', 'on-resume', this.resumes.shift()!)
    }
    return made
  }

  get overruns(): number {
    return this.calls.filter(call => call.overBudget).length
  }

  liveLayers(): MockLayer[] {
    return this.layers.filter(layer => !layer.removed)
  }

  private call(iface: ExportInterface, fn: string, ...args: number[]): number {
    const name = exportName(iface, fn)
    const target = this.exports[name]
    if (!target) throw new Error(`the plugin does not export ${name}`)
    this.callStarted = performance.now()
    const result = target(...args)
    const ms = performance.now() - this.callStarted
    this.calls.push({ fn: `${iface}#${fn}`, ms, overBudget: ms > this.cpuMsPerCall })
    return result
  }

  // ---- memory -----------------------------------------------------------
  // memory.buffer is replaced when the memory grows, which any call into the
  // plugin can cause, so a view is made at each use and never kept

  private data(): DataView {
    return new DataView(this.memory.buffer)
  }

  private bytesAt(ptr: number, len: number): Uint8Array {
    ptr >>>= 0
    len >>>= 0
    if (ptr + len > this.memory.buffer.byteLength) throw new HostError('invalid', 'pointer outside the plugin memory')
    return new Uint8Array(this.memory.buffer, ptr, len)
  }

  private readBytes(ptr: number, len: number): Uint8Array {
    return this.bytesAt(ptr, len).slice()
  }

  private readString(ptr: number, len: number): string {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(this.bytesAt(ptr, len))
    } catch (e) {
      if (e instanceof HostError) throw e
      throw new HostError('invalid', 'text is not UTF-8')
    }
  }

  private readJson(ptr: number, len: number): unknown {
    try {
      return JSON.parse(this.readString(ptr, len))
    } catch (e) {
      if (e instanceof HostError) throw e
      throw new HostError('invalid', 'not JSON')
    }
  }

  // Space in the plugin's memory, which the plugin then owns
  private passBytes(bytes: Uint8Array): [number, number] {
    if (bytes.length === 0) return [1, 0]
    const ptr = this.exports.cabi_realloc!(0, 0, 1, bytes.length) >>> 0
    this.bytesAt(ptr, bytes.length).set(bytes)
    return [ptr, bytes.length]
  }

  private passString(text: string): [number, number] {
    return this.passBytes(new TextEncoder().encode(text))
  }

  // A typed buffer, allocated at its element's alignment
  private passBuffer(values: ArrayBufferView, align: number, count: number): [number, number] {
    if (values.byteLength === 0) return [align, 0]
    const ptr = this.exports.cabi_realloc!(0, 0, align, values.byteLength) >>> 0
    this.bytesAt(ptr, values.byteLength).set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength))
    return [ptr, count]
  }

  // `rows` for an export: the case, then its list
  private passRows(table: Table, format: RowFormat): [number, number, number] {
    if (format === 'arrow') return [1, ...this.passBytes(tableToIPC(table, 'stream'))]
    const columns = tableToColumns(table)
    // Every buffer first: an allocation can move the memory under a view
    const placed = columns.map(column => {
      const { data } = column
      const name = this.passString(column.name)
      const lists = data.kind === 'text'
        ? [...this.passBuffer(data.bytes, 1, data.bytes.length), ...this.passBuffer(data.offsets, 4, data.offsets.length)]
        : this.passBuffer(data.values, data.values.BYTES_PER_ELEMENT, data.values.length)
      const validity = column.validity ? this.passBytes(column.validity) : null
      return { kind: cColumnKinds.indexOf(data.kind), name, lists, validity }
    })
    if (placed.length === 0) return [0, 4, 0]
    const ptr = this.exports.cabi_realloc!(0, 0, 4, placed.length * cColumnBytes) >>> 0
    this.bytesAt(ptr, placed.length * cColumnBytes).fill(0)
    const view = this.data()
    placed.forEach((column, i) => {
      const at = ptr + i * cColumnBytes
      view.setUint32(at, column.name[0], true)
      view.setUint32(at + 4, column.name[1], true)
      view.setUint8(at + 8, column.kind)
      column.lists.forEach((value, n) => view.setUint32(at + 12 + n * 4, value, true))
      view.setUint8(at + 28, column.validity ? 1 : 0)
      if (column.validity) {
        view.setUint32(at + 32, column.validity[0], true)
        view.setUint32(at + 36, column.validity[1], true)
      }
    })
    return [0, ptr, placed.length]
  }

  // `rows` from an import, checked: the plugin's memory is untrusted
  private readRows(kind: number, ptr: number, len: number): Table {
    try {
      if (kind === 1) return tableFromIPC(this.readBytes(ptr, len))
      if (kind !== 0) throw new HostError('invalid')
      return columnsToTable(this.readColumns(ptr, len))
    } catch (e) {
      if (e instanceof HostError) throw e
      throw new HostError('invalid', e instanceof Error ? e.message : String(e))
    }
  }

  private readColumns(ptr: number, len: number): HostColumn[] {
    len >>>= 0
    if (len > cMaxColumns) throw new ColumnError(`more than ${cMaxColumns} columns`)
    this.bytesAt(ptr, len * cColumnBytes)
    const columns: HostColumn[] = []
    for (let i = 0; i < len; i++) {
      const view = this.data()
      const at = (ptr >>> 0) + i * cColumnBytes
      const u32 = (offset: number) => view.getUint32(at + offset, true)
      const list = (offset: number, size: number) => this.readBytes(u32(offset), u32(offset + 4) * size).buffer as ArrayBuffer
      const kind = cColumnKinds[view.getUint8(at + 8)]
      let data: ColumnValues
      if (kind === 'f32') data = { kind, values: new Float32Array(list(12, 4)) }
      else if (kind === 'f64') data = { kind, values: new Float64Array(list(12, 8)) }
      else if (kind === 's32') data = { kind, values: new Int32Array(list(12, 4)) }
      else if (kind === 'u32') data = { kind, values: new Uint32Array(list(12, 4)) }
      else if (kind === 's64') data = { kind, values: new BigInt64Array(list(12, 8)) }
      else if (kind === 'text') data = { kind, bytes: new Uint8Array(list(12, 1)), offsets: new Uint32Array(list(20, 4)) }
      else throw new ColumnError('unknown column type')
      columns.push({
        name: this.readString(u32(0), u32(4)),
        data,
        validity: view.getUint8(at + 28) === 0 ? null : this.readBytes(u32(32), u32(36)),
      })
    }
    checkColumns(columns)
    return columns
  }

  // result<_, error-code>: a flag, then the error beside it
  private answer(ret: number, run: () => void): void {
    let error: ErrorCode | null = null
    try {
      run()
    } catch (e) {
      if (!(e instanceof HostError)) throw e
      error = e.code
    }
    this.bytesAt(ret, 2)
    const view = this.data()
    view.setUint8(ret, error === null ? 0 : 1)
    if (error !== null) view.setUint8(ret + 1, cErrorCodes.indexOf(error))
  }

  // result<u32, error-code>, handles included: the value or the error, after the flag
  private answerValue(ret: number, run: () => number): void {
    let value = 0
    let error: ErrorCode | null = null
    try {
      value = run()
    } catch (e) {
      if (!(e instanceof HostError)) throw e
      error = e.code
    }
    this.bytesAt(ret, 8)
    const view = this.data()
    view.setUint8(ret, error === null ? 0 : 1)
    if (error === null) view.setUint32(ret + 4, value, true)
    else view.setUint8(ret + 4, cErrorCodes.indexOf(error))
  }

  private request(format: RowFormat, result: () => Table): number {
    const request = this.nextRequest++
    try {
      this.answers.push({ request, table: result(), format })
    } catch (e) {
      if (!(e instanceof HostError)) throw e
      this.answers.push({ request, error: e.code })
    }
    return request
  }

  // ---- imports ----------------------------------------------------------

  private importsOf(name: ImportInterface): Record<string, HostFunction> {
    switch (name) {
      case 'host': return {
        'log': (level, ptr, len) => {
          this.logs.push({ level: cLogLevels[level] ?? 'info', message: this.readString(ptr, len) })
        },
        'budget-remaining': () => Math.max(0, Math.floor(this.cpuMsPerCall - (performance.now() - this.callStarted))),
        'defer': (token, ret) => this.answer(ret, () => {
          this.resumes.push(token >>> 0)
        }),
      }
      case 'datasets': return {
        '[static]dataset.open': (ptr, len, ret) => this.answerValue(ret, () => {
          const id = this.readString(ptr, len)
          if (!this.grants.datasets.includes(id)) throw new HostError('denied')
          if (!Object.hasOwn(this.fixtures, id)) throw new HostError('not-found')
          const handle = this.nextHandle++
          this.datasets.set(handle, id)
          return handle
        }),
        '[method]dataset.query': (self, ptr, len, format, ret) => this.answerValue(ret, () => {
          const id = this.datasets.get(self)
          if (id === undefined) throw new HostError('invalid')
          this.readJson(ptr, len)
          return this.request(rowFormat(format), () => tableFromIPC(this.fixtures[id]!))
        }),
        '[resource-drop]dataset': handle => {
          this.datasets.delete(handle)
        },
      }
      case 'layers': return {
        '[static]layer.create': (ptr, len, ret) => this.answerValue(ret, () => {
          const spec = this.readJson(ptr, len)
          if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) throw new HostError('invalid')
          const kind = (spec as Record<string, unknown>).kind
          if (typeof kind !== 'string') throw new HostError('invalid')
          if (!this.grants.layerKinds.includes(kind)) throw new HostError('denied')
          if (this.liveLayers().length >= this.grants.maxLayers) throw new HostError('over-quota')
          const layer: MockLayer = { handle: this.nextHandle++, spec: spec as Record<string, unknown>, arrow: null, updates: 0, removed: false }
          this.layers.push(layer)
          return layer.handle
        }),
        '[method]layer.update': (self, kind, ptr, len, ret) => this.answer(ret, () => {
          const layer = this.liveLayers().find(l => l.handle === self)
          if (!layer) throw new HostError('invalid')
          const table = this.readRows(kind, ptr, len)
          checkLayerTable(layer.spec.kind as string, table)
          // A refused table leaves the previous contents in place
          layer.arrow = tableToIPC(table, 'stream')
          layer.updates++
        }),
        '[resource-drop]layer': handle => {
          const layer = this.layers.find(l => l.handle === handle)
          if (layer) layer.removed = true
        },
      }
      case 'ui': return {
        'update': (slotPtr, slotLen, ptr, len, ret) => this.answer(ret, () => {
          const slot = this.readString(slotPtr, slotLen)
          if (!this.grants.uiSlots.includes(slot)) throw new HostError('denied')
          this.uiUpdates.push({ slot, spec: this.readJson(ptr, len) })
        }),
      }
      case 'view': return {
        'get': ret => {
          const [ptr, len] = this.passString(JSON.stringify(this.view))
          const view = this.data()
          view.setUint32(ret, ptr, true)
          view.setUint32(ret + 4, len, true)
        },
      }
      case 'storage': return {
        'get': (keyPtr, keyLen, ret) => {
          const value = this.storage.get(this.readString(keyPtr, keyLen))
          const [ptr, len] = value ? this.passBytes(value) : [0, 0]
          const view = this.data()
          view.setUint8(ret, value ? 1 : 0)
          view.setUint32(ret + 4, ptr, true)
          view.setUint32(ret + 8, len, true)
        },
        'set': (keyPtr, keyLen, ptr, len, ret) => this.answer(ret, () => {
          const key = this.readString(keyPtr, keyLen)
          const value = this.readBytes(ptr, len)
          let used = key.length + value.length
          for (const [k, v] of this.storage) if (k !== key) used += k.length + v.length
          if (used > this.grants.storageQuotaKb * 1024) throw new HostError('over-quota')
          this.storage.set(key, value)
        }),
      }
      case 'database': return {
        'query': (sqlPtr, sqlLen, ptr, len, format, ret) => this.answerValue(ret, () => {
          const [sql, params] = this.statement(sqlPtr, sqlLen, ptr, len)
          return this.request(rowFormat(format), () => {
            const statement = this.prepare(sql)
            if (!isReadOnly(sql)) throw new HostError('denied')
            return rowsToArrow(this.run(() => statement.all(...params) as Record<string, unknown>[]))
          })
        }),
        'exec': (sqlPtr, sqlLen, ptr, len, ret) => this.answerValue(ret, () => {
          const [sql, params] = this.statement(sqlPtr, sqlLen, ptr, len)
          return this.request('columns', () => {
            if (this.readOnly) throw new HostError('read-only')
            const statement = this.prepare(sql)
            const changes = this.run(() => statement.run(...params).changes)
            return rowsToArrow([{ changes }])
          })
        }),
        'ingest': (tablePtr, tableLen, kind, ptr, len, ret) => this.answerValue(ret, () => {
          const table = this.readString(tablePtr, tableLen)
          // Read now: the plugin frees the rows when this call returns
          const rows = this.readRows(kind, ptr, len)
          return this.request('columns', () => {
            if (this.readOnly) throw new HostError('read-only')
            if (!/^[a-z][a-z0-9_]{0,39}$/.test(table)) throw new HostError('invalid')
            return rowsToArrow([{ changes: this.ingest(table, rows) }])
          })
        }),
      }
    }
  }

  private statement(sqlPtr: number, sqlLen: number, ptr: number, len: number): [string, (string | number | null)[]] {
    const sql = this.readString(sqlPtr, sqlLen)
    const params = len === 0 ? [] : this.readJson(ptr, len)
    if (!Array.isArray(params)) throw new HostError('invalid')
    return [sql, params as (string | number | null)[]]
  }

  private prepare(sql: string) {
    return this.run(() => this.database.prepare(sql))
  }

  private run<T>(action: () => T): T {
    try {
      return action()
    } catch (e) {
      if (e instanceof HostError) throw e
      throw new HostError('invalid', e instanceof Error ? e.message : String(e))
    }
  }

  private ingest(table: string, rows: Table): number {
    const columns = rows.schema.fields.map(field => field.name)
    if (columns.length === 0 || columns.some(column => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column))) throw new HostError('invalid')
    return this.run(() => {
      this.database.run(`create table if not exists ${table} (${columns.join(', ')})`)
      const insert = this.database.prepare(`insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`)
      const all = this.database.transaction(() => {
        for (const row of rows) insert.run(...columns.map(column => sqlValue(row[column])))
      })
      all()
      return rows.numRows
    })
  }
}

function sqlValue(value: unknown): string | number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number' || typeof value === 'string') return value
  return String(value)
}

function isReadOnly(sql: string): boolean {
  return /^\s*(select|with|values)\b/i.test(sql)
}

function rowFormat(format: number): RowFormat {
  const name = cRowFormats[format]
  if (!name) throw new HostError('invalid')
  return name
}

function rowsToArrow(rows: Record<string, unknown>[]): Table {
  const columns: Record<string, unknown[]> = {}
  for (const key of Object.keys(rows[0] ?? {})) columns[key] = rows.map(row => row[key])
  return tableFromArrays(columns)
}

// The columns the engine needs for a layer kind
const cRequiredColumns: Record<string, string[]> = {
  points: ['lon', 'lat'],
  lines: ['path'],
  polygons: ['rings'],
  grid: ['values'],
}

function checkLayerTable(kind: string, table: Table): void {
  const names = table.schema.fields.map(field => field.name)
  for (const column of cRequiredColumns[kind] ?? []) {
    if (!names.includes(column)) throw new HostError('invalid', `a ${kind} layer needs a ${column} column`)
  }
}
