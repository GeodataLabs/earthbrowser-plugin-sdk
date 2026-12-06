///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// The plugin interface as a plain module sees it: wit/earthbrowser-plugin.wit
// lowered by the canonical ABI. Every value is an i32: strings and lists are
// (ptr, len), results too wide for one value come back through a trailing
// return pointer. host/interface.test.ts builds a plugin against every
// interface and compares, so this cannot drift from the WIT.

export const cInterfacePackage = 'earthbrowser:plugin'
export const cInterfaceVersion = '0.1.0'

export type ImportInterface = 'host' | 'datasets' | 'layers' | 'ui' | 'view' | 'storage' | 'database'
export type ExportInterface = 'lifecycle' | 'resume-events' | 'data-events' | 'ui-events' | 'view-events'

export interface CoreSignature {
  params: number
  results: number
}

const sig = (params: number, results = 0): CoreSignature => ({ params, results })

export const cImports: Record<ImportInterface, Record<string, CoreSignature>> = {
  host: {
    'log': sig(3),
    'budget-remaining': sig(0, 1),
    'defer': sig(2),
  },
  datasets: {
    '[static]dataset.open': sig(3),
    '[method]dataset.query': sig(5),
    '[resource-drop]dataset': sig(1),
  },
  layers: {
    '[static]layer.create': sig(3),
    '[method]layer.update': sig(5),
    '[resource-drop]layer': sig(1),
  },
  ui: {
    'update': sig(5),
  },
  view: {
    'get': sig(1),
  },
  storage: {
    'get': sig(3),
    'set': sig(5),
  },
  database: {
    'query': sig(6),
    'exec': sig(5),
    'ingest': sig(6),
  },
}

export const cExports: Record<ExportInterface, Record<string, CoreSignature>> = {
  'lifecycle': {
    'init': sig(2, 1),
    'shutdown': sig(0),
    'on-budget-change': sig(2),
  },
  'resume-events': {
    'on-resume': sig(1),
  },
  'data-events': {
    'on-data': sig(5),
  },
  'ui-events': {
    'on-ui-event': sig(2),
  },
  'view-events': {
    'on-view-change': sig(2),
  },
}

// Exports of the ABI itself: the allocator the host passes buffers in with,
// and the cleanup call after an export that returns a string
export const cAbiExports: Record<string, CoreSignature> = {
  'cabi_realloc': sig(4, 1),
  [`cabi_post_${exportName('lifecycle', 'init')}`]: sig(1),
}

export const cMemoryImport = { module: 'env', name: 'memory' }

export function importModule(name: ImportInterface): string {
  return `${cInterfacePackage}/${name}@${cInterfaceVersion}`
}

export function exportName(name: ExportInterface, fn: string): string {
  return `${cInterfacePackage}/${name}@${cInterfaceVersion}#${fn}`
}

// error-code, in the WIT's order
export const cErrorCodes = ['denied', 'invalid', 'not-found', 'over-budget', 'over-quota', 'read-only', 'busy', 'internal'] as const
export type ErrorCode = typeof cErrorCodes[number]

// row-format, and the cases of rows
export const cRowFormats = ['columns', 'arrow'] as const
export type RowFormat = typeof cRowFormats[number]

export const cLogLevels = ['debug', 'info', 'warn', 'error'] as const
export type LogLevel = typeof cLogLevels[number]
