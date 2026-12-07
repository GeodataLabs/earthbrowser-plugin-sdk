///
/// EarthBrowser
///
/// Created by Matt Giger on December 7, 2026
/// Copyright (c) 2026 Geodata Labs
///
/// A layer the host draws from a source's table: its `data` and `style`.
///

import { describe, expect, test } from 'bun:test'
import { manifestTemplate, validateManifest } from './manifest'

function manifestWith(layer: Record<string, unknown>): Record<string, unknown> {
  const manifest = manifestTemplate({ id: 'org.example.faults', name: 'Faults' }, '0.1.0', 'Example')
  return {
    ...manifest,
    source: { repo: 'https://github.com/example/faults', commit: 'a'.repeat(40) },
    permissions: { layers: { max: 1, kinds: ['lines'] }, ui: ['legend'] },
    database: { sources: [{ id: 'faults', url: 'https://data.example.org/faults.geojson', format: 'geojson', table: 'faults' }] },
    ui: { layer: { name: 'Faults', group: 'Earth', ...layer } },
  }
}

function errorsOf(layer: Record<string, unknown>): string[] {
  return validateManifest(manifestWith(layer)).errors
}

describe('a host-drawn layer', () => {
  test('takes one colour, a colour per category, or a ramp', () => {
    expect(errorsOf({ data: { table: 'faults' } })).toEqual([])
    expect(errorsOf({ data: { table: 'faults' }, style: { color: '#fb923c', width: 2, opacity: 0.3, size: 6 } })).toEqual([])
    expect(errorsOf({ data: { table: 'faults' }, style: { color: { by: 'kind', categories: { Normal: '#22c55e', Thrust: '#dc2626' }, default: '#888888' } } })).toEqual([])
    expect(errorsOf({ data: { table: 'faults' }, style: { color: { by: 'slip_rate', stops: [[0, '#fde68a'], [20, '#fb923c'], [40, '#dc2626']] } } })).toEqual([])
    expect(errorsOf({ data: { table: 'faults' }, style: { size: { by: 'mag', domain: [0, 8], range: [4, 18], scale: 'sqrt' } } })).toEqual([])
  })

  test.each([
    ['a colour that is not hex', { color: 'orange' }],
    ['a ramp that does not rise', { color: { by: 'slip', stops: [[20, '#fde68a'], [0, '#dc2626']] } }],
    ['a ramp of one stop', { color: { by: 'slip', stops: [[0, '#fde68a']] } }],
    ['categories and stops together', { color: { by: 'kind', categories: { a: '#000000' }, stops: [[0, '#000000'], [1, '#ffffff']] } }],
    ['a column that is an expression', { color: { by: 'slip * 2', stops: [[0, '#000000'], [1, '#ffffff']] } }],
    ['a category colour that is not hex', { color: { by: 'kind', categories: { a: 'red' } } }],
    ['a size out of range', { size: 80 }],
    ['a size by a column with no domain', { size: { by: 'mag', range: [4, 18] } }],
    ['a width out of range', { width: 40 }],
    ['an opacity over one', { opacity: 2 }],
  ])('refuses %s', (_name, style) => {
    expect(errorsOf({ data: { table: 'faults' }, style }).length).toBe(1)
  })

  test('a style needs a table, and a layer the host draws', () => {
    expect(errorsOf({ style: { color: '#fb923c' } })).toEqual(['ui.layer.style needs ui.layer.data: the table the host draws from'])
    expect(errorsOf({ data: { table: 'faults', drawnBy: 'plugin' }, style: { color: '#fb923c' } })).toEqual(['ui.layer.style is for layers the host draws; this one is drawn by the plugin'])
    const { warnings } = validateManifest(manifestWith({ data: { table: 'other' }, style: { color: '#fb923c', glow: 1 } }))
    expect(warnings).toContain('ui.layer.data.table other is not filled by a source; it must be made by a migration')
    expect(warnings).toContain('ui.layer.style.glow is not a style the host draws')
  })
})
