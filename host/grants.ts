///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// What a manifest grants, by interface. The same rules as
// rust/earthbrowser-plugin-build (Grants::from_manifest), which decides what
// a plugin can compile against; this side decides what a module may import.

import type { ExportInterface, ImportInterface } from './interface.ts'

export interface Grants {
  imports: ImportInterface[]
  exports: ExportInterface[]
  datasets: string[]
  uiSlots: string[]
  maxLayers: number
  layerKinds: string[]
  storageQuotaKb: number
}

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

export function grantsOf(manifest: unknown): Grants {
  const permissions = isObject(manifest) && isObject(manifest.permissions) ? manifest.permissions : {}
  const datasets = texts(permissions.datasets)
  const uiSlots = texts(permissions.ui)
  const layers = isObject(permissions.layers) ? permissions.layers : undefined
  const view = permissions.view === 'read'
  const storage = isObject(permissions.storage) ? permissions.storage : undefined
  const database = typeof permissions.database === 'string' || isObject(permissions.database)

  const imports: ImportInterface[] = ['host']
  if (datasets.length > 0) imports.push('datasets')
  if (layers) imports.push('layers')
  if (uiSlots.length > 0) imports.push('ui')
  if (view) imports.push('view')
  if (storage) imports.push('storage')
  if (database) imports.push('database')

  const exports: ExportInterface[] = ['lifecycle', 'resume-events']
  if (datasets.length > 0 || database) exports.push('data-events')
  if (uiSlots.includes('controls')) exports.push('ui-events')
  if (view) exports.push('view-events')

  return {
    imports,
    exports,
    datasets,
    uiSlots,
    maxLayers: layers && typeof layers.max === 'number' ? layers.max : 0,
    layerKinds: layers ? texts(layers.kinds) : [],
    storageQuotaKb: storage && typeof storage.quotaKb === 'number' ? storage.quotaKb : 0,
  }
}
