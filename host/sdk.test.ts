///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// Needs the example plugins built first: `bun run test` does both.

import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Float32, Float64, Int32, Int64, Table, tableFromIPC, tableToIPC, Uint32, Utf8, vectorFromArray } from 'apache-arrow'
import { validateManifest, withSource } from '../../earthbrowser-developer/shared/manifest.ts'
import { cImports } from './interface.ts'
import { MockHost } from './mockHost.ts'
import { verifyWasm } from './verifyWasm.ts'
import { parseModule } from './wasmModule.ts'

const root = join(import.meta.dir, '..')
const built = join(root, 'target/wasm32-unknown-unknown/release')

// The developer site writes `source` from the commit it read; stand in for it
function manifestErrors(manifest: unknown): string[] {
  return validateManifest(withSource(manifest, 'https://github.com/GeodataLabs/plugin-sdk', '0'.repeat(40), 'plugin.json')).errors
}

async function plugin(name: string, file: string): Promise<{ manifest: Record<string, any>, bytes: Uint8Array }> {
  const manifest = await Bun.file(join(root, 'examples', name, 'plugin.json')).json()
  const bytes = new Uint8Array(await Bun.file(join(built, file)).arrayBuffer())
  return { manifest, bytes }
}

// Rust prints an error-code with its number and text; keep the name
function messages(host: MockHost): string[] {
  return host.logs.map(log => log.message.replace(/ErrorCode \{ code: \d+, name: "([a-z-]+)", message: "[^"]*" \}/g, '$1'))
}

function quakes(): Uint8Array {
  const table = new Table({
    lon: vectorFromArray([-122.5, 142.4, -70.1, 28.9, 178.2], new Float32),
    lat: vectorFromArray([45.6, 38.3, -33.4, 40.7, -18.1], new Float32),
    mag: vectorFromArray([1.8, 6.9, 5.2, 3.1, 4.4], new Float32),
    place: vectorFromArray(['Portland', 'Honshu', 'Valparaiso', 'Istanbul', 'Fiji'], new Utf8),
  })
  return tableToIPC(table, 'stream')
}

describe('quake-status, the reference plugin', () => {
  test('its manifest and module pass the checks', async () => {
    const { manifest, bytes } = await plugin('quake-status', 'quake_status.wasm')
    expect(manifestErrors(manifest)).toEqual([])
    const check = verifyWasm(bytes, manifest)
    expect(check.errors).toEqual([])
    // Nothing beyond what it was granted, and the memory is the host's
    expect(check.imports.every(name => /\/(host|datasets|layers|ui)@/.test(name))).toBe(true)
    expect(parseModule(bytes).definedMemories).toBe(0)
  })

  test('grades the rows and writes a styled layer', async () => {
    const { manifest, bytes } = await plugin('quake-status', 'quake_status.wasm')
    const host = await MockHost.load(bytes, manifest, { datasets: { earthquakes: quakes() }, cpuMsPerCall: 1000 })
    host.init({ locale: 'en-US' })
    expect(host.liveLayers()).toHaveLength(0)
    host.flush()

    expect(host.logs.filter(log => log.level === 'error')).toEqual([])
    const [layer] = host.liveLayers()
    expect(layer?.spec.kind).toBe('points')
    const rows = tableFromIPC(layer!.arrow!).toArray().map(row => row.toJSON())
    // The control's default of 2.5 leaves out Portland's M1.8
    expect(rows.map(row => row.status)).toEqual(['Major', 'Moderate', 'Minor', 'Minor'])
    expect(rows[0]).toMatchObject({ label: 'M6.9 Honshu', color: 0xdc2626ff, size: 14 })
    expect(rows[0]!.lon).toBeCloseTo(142.4, 3)
    expect(host.uiUpdates.at(-1)).toEqual({ slot: 'legend', spec: { sections: [{ type: 'footnote', text: '4 shown, 1 major. Source: USGS' }] } })

    // Columns, not an Arrow library: the module stays small
    expect(bytes.length).toBeLessThan(200 * 1024)

    host.uiEvent({ id: 'minMag', value: 5 })
    expect(tableFromIPC(layer!.arrow!).numRows).toBe(2)
    expect(layer!.updates).toBe(2)
    // A control the manifest does not declare changes nothing
    host.uiEvent({ id: 'other', value: 0 })
    expect(layer!.updates).toBe(2)

    host.shutdown()
    expect(host.liveLayers()).toHaveLength(0)
  })

  test('a quake with no magnitude is left out', async () => {
    const { manifest, bytes } = await plugin('quake-status', 'quake_status.wasm')
    const fixture = tableToIPC(new Table({
      lon: vectorFromArray([1, 2], new Float32),
      lat: vectorFromArray([1, 2], new Float32),
      mag: vectorFromArray([null, 5], new Float32),
      place: vectorFromArray([null, null], new Utf8),
    }), 'stream')
    const host = await MockHost.load(bytes, manifest, { datasets: { earthquakes: fixture }, cpuMsPerCall: 1000 })
    host.init()
    host.flush()
    const rows = tableFromIPC(host.liveLayers()[0]!.arrow!).toArray().map(row => row.toJSON())
    expect(rows).toMatchObject([{ lon: 2, label: 'M5.0 ', status: 'Moderate' }])
  })

  test('a missing dataset fails init with the reason', async () => {
    const { manifest, bytes } = await plugin('quake-status', 'quake_status.wasm')
    const host = await MockHost.load(bytes, manifest)
    expect(() => host.init()).toThrow(/open earthquakes: .*not-found/)
  })
})

describe('verifyWasm', () => {
  test('refuses imports the manifest does not grant', async () => {
    const { manifest, bytes } = await plugin('quake-status', 'quake_status.wasm')
    const { layers: _layers, ...permissions } = manifest.permissions
    const check = verifyWasm(bytes, { ...manifest, permissions })
    expect(check.ok).toBe(false)
    expect(check.errors.some(e => e.includes('does not grant "layers"'))).toBe(true)
    await expect(MockHost.load(bytes, { ...manifest, permissions })).rejects.toThrow('failed verification')
  })

  test('asks for the exports the manifest implies', async () => {
    const { manifest, bytes } = await plugin('quake-status', 'quake_status.wasm')
    const check = verifyWasm(bytes, { ...manifest, permissions: { ...manifest.permissions, view: 'read' } })
    expect(check.errors).toEqual(['Missing export earthbrowser:plugin/view-events@0.1.0#on-view-change'])
  })

  test('refuses a module that is not a plugin', () => {
    // (module (memory 1) (func (import "env" "now") (result f64)))
    const wat = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7c,
      0x02, 0x0b, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x03, 0x6e, 0x6f, 0x77, 0x00, 0x00,
      0x05, 0x03, 0x01, 0x00, 0x01,
    ])
    const check = verifyWasm(wat, {})
    expect(check.errors).toContain('Import not permitted: env now. A plugin imports only from earthbrowser:plugin')
    expect(check.errors.some(e => e.includes('defines its own memory'))).toBe(true)
    expect(check.errors.some(e => e.includes('must import its memory'))).toBe(true)
    expect(verifyWasm(new Uint8Array([1, 2, 3]), {}).errors[0]).toContain('not a WebAssembly module')
  })

  test('a memory start larger than the manifest requires', async () => {
    const { manifest, bytes } = await plugin('quake-status', 'quake_status.wasm')
    const check = verifyWasm(bytes, { ...manifest, budgets: { requires: { cpuMsPerCall: 8, memoryMb: 1 }, wants: { cpuMsPerCall: 8, memoryMb: 1 } } })
    expect(check.errors.some(e => e.includes('budgets.requires.memoryMb'))).toBe(true)
  })
})

describe('conformance: every function of the interface', () => {
  test('the interface table matches what the WIT generates', async () => {
    const { manifest, bytes } = await plugin('conformance', 'conformance.wasm')
    expect(manifestErrors(manifest)).toEqual([])
    const check = verifyWasm(bytes, manifest)
    expect(check.errors).toEqual([])
    const expected = Object.entries(cImports)
      .flatMap(([name, functions]) => Object.keys(functions).map(fn => `earthbrowser:plugin/${name}@0.1.0 ${fn}`))
    expect([...check.imports].sort()).toEqual(expected.sort())
  })

  test('each call answers as the interface says', async () => {
    const { manifest, bytes } = await plugin('conformance', 'conformance.wasm')
    const host = await MockHost.load(bytes, manifest, { datasets: { earthquakes: quakes() }, view: { lat: 1 }, cpuMsPerCall: 1000 })
    host.init({ locale: 'en-US' })
    host.flush()
    host.uiEvent({ id: 'enabled', value: false })
    host.viewChange({ lat: 2 })
    host.budgetChange({ memoryMb: 8 })
    host.shutdown()

    expect(messages(host)).toEqual([
      'init {"locale":"en-US"}',
      'budget true',
      'view {"lat":1}',
      'storage.get None',
      'storage.set Ok(())',
      'storage.get Some([118, 97, 108, 117, 101])',
      'storage.set big Err(over-quota)',
      'ui.update Ok(())',
      'ui.update bad Err(invalid)',
      'ui.update raw Err(denied)',
      'layer.create lines Err(denied)',
      'layer.create Ok(())',
      'layer.create second Err(over-quota)',
      'layer.update bad Err(invalid)',
      'layer.update no lat Err(invalid)',
      'layer.update uneven Err(invalid)',
      'dataset.open raw Err(denied)',
      'dataset.query Ok(1)',
      'db.exec Ok(2)',
      'db.exec Ok(3)',
      'db.query Ok(4)',
      'db.query write Ok(5)',
      'db.query bad Ok(6)',
      'defer Ok(())',
      'on_data 1 lon=[-122.5,142.4,-70.1,28.9,178.2] lat=[45.6,38.3,-33.4,40.7,-18.1] mag=[1.8,6.9,5.2,3.1,4.4] place=[Portland,Honshu,Valparaiso,Istanbul,Fiji]',
      'db.ingest Ok(7)',
      'layer.update Ok(())',
      'dataset.query arrow Ok(8)',
      'on_data 2 changes=[0]',
      'on_data 3 changes=[2]',
      "on_data 4 n=[2] t=[x] f=[1.5]",
      'on_data 5 Err(denied)',
      'on_data 6 Err(invalid)',
      'on_data 7 changes=[5]',
      'on_data 8 arrow true',
      'on_resume 7',
      'on_ui_event {"id":"enabled","value":false}',
      'on_view_change {"lat":2}',
      'on_budget_change {"memoryMb":8}',
      'shutdown',
    ])
    expect(host.database.query('select count(*) as n from quakes').get()).toEqual({ n: 5 })
    expect(host.database.query('select count(*) as n from notes').get()).toEqual({ n: 2 })
    expect(host.liveLayers()).toHaveLength(0)
  })

  test('columns of every type cross both ways, nulls included', async () => {
    const { manifest, bytes } = await plugin('conformance', 'conformance.wasm')
    const fixture = tableToIPC(new Table({
      lon: vectorFromArray([10, 20, 30], new Float32),
      lat: vectorFromArray([1.5, null, -2.25], new Float64),
      i: vectorFromArray([-1, null, 3], new Int32),
      u: vectorFromArray([4000000000, 2, 3], new Uint32),
      big: vectorFromArray([-9007199254740993n, 2n, null], new Int64),
      t: vectorFromArray(['a', null, 'çé'], new Utf8),
    }), 'stream')
    const host = await MockHost.load(bytes, manifest, { datasets: { earthquakes: fixture }, cpuMsPerCall: 1000 })
    host.init()
    host.flush()
    expect(messages(host)).toContain('on_data 1 lon=[10,20,30] lat=[1.5,null,-2.25] i=[-1,null,3] u=[4000000000,2,3] big=[-9007199254740993,2,null] t=[a,null,çé]')

    // Back out through layer.update: the same values, the same nulls
    const [layer] = host.liveLayers()
    const rows = tableFromIPC(layer!.arrow!).toArray().map(row => row.toJSON())
    expect(rows).toEqual([
      { lon: 10, lat: 1.5, i: -1, u: 4000000000, big: -9007199254740993n, t: 'a' },
      { lon: 20, lat: null, i: null, u: 2, big: 2n, t: null },
      { lon: 30, lat: -2.25, i: 3, u: 3, big: null, t: 'çé' },
    ])
    // And through db.ingest
    expect(host.database.query('select lat, i, t from quakes order by lon').all()).toEqual([
      { lat: 1.5, i: -1, t: 'a' }, { lat: null, i: null, t: null }, { lat: -2.25, i: 3, t: 'çé' },
    ])
  })

  test('a failed init carries its reason, and a reader tab refuses writes', async () => {
    const { manifest, bytes } = await plugin('conformance', 'conformance.wasm')
    const failing = await MockHost.load(bytes, manifest)
    expect(() => failing.init({ fail: true })).toThrow('init failed: asked to fail')

    const reader = await MockHost.load(bytes, manifest, { datasets: { earthquakes: quakes() }, readOnly: true, cpuMsPerCall: 1000 })
    reader.init()
    reader.flush()
    expect(messages(reader)).toContain('on_data 2 Err(read-only)')
    expect(messages(reader)).toContain('on_data 7 Err(read-only)')
  })

  test('the memory cap is the host\'s', async () => {
    const { manifest, bytes } = await plugin('conformance', 'conformance.wasm')
    const host = await MockHost.load(bytes, manifest, { memoryMb: 2 })
    expect(host.memory.buffer.byteLength).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(() => host.memory.grow(64)).toThrow()
    await expect(MockHost.load(bytes, manifest, { memoryMb: 1 })).rejects.toThrow('memory grant too small')
  })
})

// What the manifest does not grant must not compile. Each case is a small
// crate built against a manifest; cargo must fail, naming the missing part.
describe('compile-time checks', () => {
  const cases: { name: string, permissions: object, ui?: object, body: string, expect: string }[] = [
    {
      name: 'ungranted-layer',
      permissions: {},
      body: 'struct P; impl Plugin for P { fn init(_: &str) -> Result<Self, String> { let _ = eb::Layer::create("{}"); Ok(P) } } export_plugin!(P);',
      expect: 'Layer',
    },
    {
      name: 'unlisted-dataset',
      permissions: { datasets: ['earthquakes'] },
      body: 'struct P; impl Plugin for P { fn init(_: &str) -> Result<Self, String> { let _ = eb::DatasetId::Alerts.open(); Ok(P) } fn on_data(&mut self, _: eb::Request, _: Result<Vec<u8>, eb::ErrorCode>) {} } export_plugin!(P);',
      expect: 'Alerts',
    },
    {
      name: 'missing-handler',
      permissions: { ui: ['controls'] },
      ui: { controls: [{ type: 'toggle', id: 'on', label: 'On' }] },
      body: 'struct P; impl Plugin for P { fn init(_: &str) -> Result<Self, String> { Ok(P) } } export_plugin!(P);',
      expect: 'on_ui_event',
    },
    {
      name: 'granted',
      permissions: { layers: { max: 1, kinds: ['points'] }, ui: ['controls'] },
      ui: { controls: [{ type: 'toggle', id: 'on', label: 'On' }] },
      body: 'struct P; impl Plugin for P { fn init(_: &str) -> Result<Self, String> { let _ = eb::Layer::create("{}"); Ok(P) } fn on_ui_event(&mut self, _: &str) { let _ = eb::ControlId::On; } } export_plugin!(P);',
      expect: '',
    },
  ]

  for (const item of cases) {
    test(item.expect ? `${item.name} does not compile` : `${item.name} compiles`, async () => {
      const dir = join(root, 'target/compile-checks', item.name)
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(join(dir, 'Cargo.toml'), [
        '[package]', `name = "${item.name}"`, 'version = "0.1.0"', 'edition = "2021"', '',
        '[lib]', 'crate-type = ["cdylib"]', '',
        '[dependencies]', 'earthbrowser-plugin = { path = "../../../rust/earthbrowser-plugin" }', '',
        '[build-dependencies]', 'earthbrowser-plugin-build = { path = "../../../rust/earthbrowser-plugin-build" }', '',
        '[workspace]', '',
      ].join('\n'))
      writeFileSync(join(dir, 'build.rs'), 'fn main() { earthbrowser_plugin_build::generate() }\n')
      writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ permissions: item.permissions, ui: item.ui ?? {} }))
      writeFileSync(join(dir, 'src/lib.rs'), `earthbrowser_plugin::bindings!();\n${item.body}\n`)

      const cargo = Bun.spawn(['cargo', 'build', '--target', 'wasm32-unknown-unknown', '--target-dir', join(root, 'target/compile-checks/target')], {
        cwd: dir, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, CARGO_TARGET_DIR: undefined },
      })
      const stderr = await new Response(cargo.stderr).text()
      const code = await cargo.exited
      if (item.expect) {
        expect(code).not.toBe(0)
        expect(stderr).toContain(item.expect)
      } else {
        expect(stderr.includes('error')).toBe(false)
        expect(code).toBe(0)
      }
    }, 300_000)
  }
})
