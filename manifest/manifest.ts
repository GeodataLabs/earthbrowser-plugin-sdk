///
/// EarthBrowser
///
/// Created by Matt Giger on December 6, 2026
/// Copyright (c) 2026 Geodata Labs
///
/// plugin.json checks of WASM_PLUGINS_PLAN.md, run by the editor as the
/// author types and by the worker on every save, so both apply one rule set.
/// Errors block saving; warnings flag what the plan defers or may change.
/// The registry's CI and the app's loader will check much more (the wasm
/// imports, shader source, UI bindings against columns); this is the
/// author-side subset, including that the manifest's parts name each other
/// correctly.
///

export const cPluginApiVersion = 1
export const cManifestMaxBytes = 64 * 1024
export const cPluginIdPattern = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*){2,}$/
export const cSemverPattern = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/
export const cGitHubRepoPattern = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

const cReservedIdPrefixes = ['com.earthbrowser.', 'com.geodatalabs.']
const cCommitPattern = /^[0-9a-f]{40}$/
// Ids of the manifest's own parts (layers, bodies, shaders, resources, commands, targets)
const cPartIdPattern = /^[a-z][A-Za-z0-9-]{0,39}$/
const cTablePattern = /^[a-z][a-z0-9_]{0,39}$/
const cLayerKinds = ['points', 'lines', 'polygons', 'grid']
const cLayerSpaces = ['earth', 'body']
const cLayerGroups = ['Atmosphere', 'Ocean', 'Earth', 'Space', 'Reference']
const cLegendAccents = ['orange', 'violet', 'rose', 'emerald', 'sky', 'red', 'cyan', 'amber', 'indigo']
const cUiSlots = ['controls', 'legend', 'hoverCard', 'dataBrowser', 'inspector', 'labels', 'search', 'commands']
const cLayerSlots = ['controls', 'legend', 'hoverCard', 'dataBrowser', 'inspector', 'labels', 'search']
const cLayerFields = ['id', 'name', 'description', 'group', 'icon', 'accent', 'keywords', 'parent', 'space', 'default', 'data', 'style', 'target']
// How the host draws a layer's rows (ui.layers[].style)
const cStyleKeys = ['color', 'size', 'width', 'opacity']
const cStyleScales = ['linear', 'sqrt']
const cHexColorPattern = /^#[0-9a-fA-F]{6}$/
const cColumnPattern = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/
const cMaxStyleCategories = 32
const cMaxStyleStops = 12
const cStylePointPx = [2, 32]
const cStyleLinePx = [0.5, 12]
const cControlTypes = ['chips', 'toggle', 'slider', 'select']
const cBudgetKeys = ['cpuMsPerCall', 'memoryMb', 'layerMb', 'uniformVectors', 'textures', 'textureMaxPx']
const cThreadModes = ['shared', 'own']
const cPermissionKeys = ['datasets', 'layers', 'bodies', 'ui', 'view', 'camera', 'storage', 'tick']
const cCodePermissions = ['bodies', 'camera', 'shaders', 'textures', 'geometry', 'database']
const cShaderTargets = ['tile', 'shell', 'body']
const cTileStages = ['surface', 'overlay', 'top', 'light']
const cResourceTypes = ['texture', 'table', 'mesh', 'strings', 'blob']
const cResourceLoads = ['eager', 'lazy', 'request']
const cSourceFormats = ['geojson', 'csv', 'arrow', 'arrow-checkpoint']
const cSourceSyncs = ['whenVisible', 'always']
const cBodyFrames = ['equatorial', 'earthFixed']
const cTopLevelKeys = [
  'id', 'name', 'version', 'apiVersion', 'author', 'source', 'permissions', 'budgets',
  'ui', 'database', 'resources', 'shaders', 'bodies', 'inputs', 'module', 'wasm', 'signature',
]
// Languages the build workflow compiles. A manifest with `module` has code:
// the registry then expects an attested build of its commit
export const cModuleLanguages = ['rust']
const cMaxHoverFields = 6
const cMaxCommands = 8

export interface ManifestCheck {
  errors: string[]
  warnings: string[]
}

type Json = Record<string, unknown>

// What one part of the manifest may name in another, gathered before the parts are checked
interface Parts {
  slots: Set<string>
  spaces: Set<string>
  bodies: Set<string>
  textures: Set<string>
  tables: Set<string>
  shaders: Map<string, Json>
  commands: Set<string>
  maxLayers: number
  // Deep link names claimed so far, by bodies and layers alike
  targets: Set<string>
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.trim().length >= min && value.length <= max
}

function isHttpsUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isObject) : []
}

function ids(value: unknown, where: (item: Json) => boolean = () => true): Set<string> {
  return new Set(list(value).filter(where).map(item => item.id).filter((id): id is string => typeof id === 'string'))
}

export function isReservedPluginId(id: string): boolean {
  return cReservedIdPrefixes.some(prefix => id.startsWith(prefix))
}

export const cManifestFileName = 'plugin.json'

// Where plugin.json sits in its repository: plugin.json, or one in a folder
// for a repository holding several plugins
export function isValidManifestPath(path: string): boolean {
  const parts = path.split('/')
  return path.length <= 200
    && parts[parts.length - 1] === cManifestFileName
    && parts.every(part => /^[A-Za-z0-9._-]+$/.test(part) && part !== '.' && part !== '..')
}

// Whether the manifest says the plugin has a WASM module. Without `module`
// it is a manifest-only layer and no code runs
export function declaresModule(manifest: unknown): boolean {
  return isObject(manifest) && manifest.module !== undefined
}

// A published manifest without what publishing added (`wasm`, `signature`):
// what its author wrote, which is what validateManifest checks
export function authoredManifest(manifest: unknown): unknown {
  if (!isObject(manifest)) return manifest
  const { wasm: _wasm, signature: _signature, ...authored } = manifest
  return authored
}

// The repository's plugin.json with source set to where it was read: the
// author never writes source, so it always names the commit that is built
export function withSource(manifest: unknown, repoUrl: string, commit: string, manifestPath: string): unknown {
  if (!isObject(manifest)) return manifest
  const folder = manifestPath.split('/').slice(0, -1).join('/')
  return { ...manifest, source: { repo: repoUrl, commit, ...(folder ? { path: folder } : {}) } }
}

// `expect` pins the id and version to the plugin and version being saved
export function validateManifest(value: unknown, expect: { id?: string, version?: string } = {}): ManifestCheck {
  const errors: string[] = []
  const warnings: string[] = []

  if (!isObject(value)) {
    return { errors: ['The manifest must be a JSON object'], warnings }
  }
  if (JSON.stringify(value).length > cManifestMaxBytes) {
    errors.push(`The manifest is larger than ${cManifestMaxBytes / 1024} KB`)
  }

  for (const key of Object.keys(value)) {
    if (!cTopLevelKeys.includes(key)) warnings.push(`Unknown field "${key}" will be rejected by the loader`)
  }

  const id = value.id
  if (typeof id !== 'string' || !cPluginIdPattern.test(id)) {
    errors.push('id must be a lowercase reverse-domain name such as com.example.quake-depth')
  } else {
    if (isReservedPluginId(id)) errors.push(`id may not start with ${cReservedIdPrefixes.join(' or ')}`)
    if (expect.id !== undefined && id !== expect.id) errors.push(`id must be ${expect.id}, the plugin this version belongs to`)
  }

  if (!isText(value.name, 1, 60)) errors.push('name is required, at most 60 characters')

  const version = value.version
  if (typeof version !== 'string' || !cSemverPattern.test(version)) {
    errors.push('version must be semantic, such as 0.1.0')
  } else if (expect.version !== undefined && version !== expect.version) {
    errors.push(`version must be ${expect.version}`)
  }

  if (!Number.isInteger(value.apiVersion)) {
    errors.push(`apiVersion must be an integer (currently ${cPluginApiVersion})`)
  } else if ((value.apiVersion as number) > cPluginApiVersion || (value.apiVersion as number) < 1) {
    errors.push(`apiVersion ${value.apiVersion} is not supported; the host is at ${cPluginApiVersion}`)
  }

  if (!isObject(value.author) || !isText(value.author.name, 1, 80)) {
    errors.push('author.name is required')
  } else if (value.author.url !== undefined && !isHttpsUrl(value.author.url)) {
    errors.push('author.url must be an https URL')
  }

  if (!isObject(value.source)) {
    errors.push('source is missing: it is filled in from the commit the version is read at')
  } else {
    if (typeof value.source.repo !== 'string' || !cGitHubRepoPattern.test(value.source.repo)) {
      errors.push('source.repo must be a public GitHub repository URL')
    }
    if (typeof value.source.commit !== 'string' || !cCommitPattern.test(value.source.commit)) {
      errors.push('source.commit must be the full 40-character commit SHA to build')
    }
  }

  if (value.module !== undefined && !cModuleLanguages.includes(value.module as string)) {
    errors.push(`module names the language the plugin's code is built from: ${cModuleLanguages.map(l => `"${l}"`).join(' or ')}. Leave it out for a plugin with no code`)
  }

  for (const key of ['wasm', 'signature']) {
    if (value[key] !== undefined) errors.push(`${key} is written by the build pipeline; leave it out`)
  }

  const permissions = isObject(value.permissions) ? value.permissions : {}
  const layerGrant = isObject(permissions.layers) ? permissions.layers : {}
  const parts: Parts = {
    slots: new Set(Array.isArray(permissions.ui) ? permissions.ui.filter((s): s is string => typeof s === 'string') : []),
    spaces: new Set(Array.isArray(layerGrant.spaces) ? layerGrant.spaces as string[] : ['earth']),
    bodies: ids(value.bodies),
    textures: ids(value.resources, resource => resource.type === 'texture'),
    tables: new Set(list(isObject(value.database) ? value.database.sources : undefined)
      .map(source => source.table).filter((t): t is string => typeof t === 'string')),
    shaders: new Map(list(value.shaders).filter(s => typeof s.id === 'string').map(s => [s.id as string, s])),
    commands: ids(isObject(value.ui) ? value.ui.commands : undefined),
    maxLayers: Number.isInteger(layerGrant.max) ? layerGrant.max as number : 0,
    targets: new Set(),
  }

  checkPermissions(value.permissions, errors, warnings)
  checkBudgets(value.budgets, errors, warnings)
  checkDatabase(value.database, errors, warnings)
  checkResources(value.resources, errors, warnings)
  checkShaders(value.shaders, parts, errors)
  checkBodies(value.bodies, permissions, parts, errors)
  checkUi(value.ui, parts, errors, warnings)

  // Everything that only plugin code can drive, named once
  const needsCode = [
    ...Object.keys(permissions).filter(key => cCodePermissions.includes(key)).map(key => `permissions.${key}`),
    ...['shaders', 'bodies', 'inputs'].filter(key => value[key] !== undefined),
  ]
  if (needsCode.length > 0) {
    warnings.push(`Needs a WASM module (stage 2), which the first release does not load yet: ${needsCode.join(', ')}`)
    if (value.module === undefined) warnings.push('Only code can drive those: declare it with "module": "rust"')
  }

  return { errors, warnings }
}

function checkPermissions(permissions: unknown, errors: string[], warnings: string[]): void {
  if (permissions === undefined) return
  if (!isObject(permissions)) {
    errors.push('permissions must be an object')
    return
  }
  for (const key of Object.keys(permissions)) {
    if (!cPermissionKeys.includes(key) && !cCodePermissions.includes(key)) errors.push(`Unknown permission "${key}"`)
  }

  const { datasets, layers, bodies, ui, view, camera, storage, tick } = permissions
  if (datasets !== undefined) {
    if (!Array.isArray(datasets) || datasets.length > 16 || !datasets.every(d => isText(d, 1, 64))) {
      errors.push('permissions.datasets must be a list of up to 16 dataset ids')
    }
  }
  if (layers !== undefined) {
    if (!isObject(layers)) {
      errors.push('permissions.layers must be { "max": <1..16>, "kinds": [...] }')
    } else {
      if (!Number.isInteger(layers.max) || (layers.max as number) < 1 || (layers.max as number) > 16) {
        errors.push('permissions.layers.max must be an integer from 1 to 16')
      }
      if (!Array.isArray(layers.kinds) || layers.kinds.length === 0 || !layers.kinds.every(k => cLayerKinds.includes(k as string))) {
        errors.push(`permissions.layers.kinds must list some of: ${cLayerKinds.join(', ')}`)
      }
      if (layers.spaces !== undefined && (!Array.isArray(layers.spaces) || !layers.spaces.every(s => cLayerSpaces.includes(s as string)))) {
        errors.push(`permissions.layers.spaces must list some of: ${cLayerSpaces.join(', ')}`)
      }
    }
  }
  if (bodies !== undefined) {
    if (!isObject(bodies) || !Number.isInteger(bodies.max) || (bodies.max as number) < 1 || (bodies.max as number) > 4) {
      errors.push('permissions.bodies must be { "max": <1..4> }')
    }
  }
  if (ui !== undefined) {
    if (!Array.isArray(ui) || !ui.every(s => cUiSlots.includes(s as string))) {
      errors.push(`permissions.ui must list some of: ${cUiSlots.join(', ')}`)
    }
  }
  if (view !== undefined && view !== 'read') errors.push('permissions.view must be "read" or left out')
  if (camera !== undefined && camera !== 'userAction') {
    errors.push('permissions.camera must be "userAction": the camera moves only in answer to the user')
  }
  if (storage !== undefined) {
    if (!isObject(storage) || !Number.isInteger(storage.quotaKb) || (storage.quotaKb as number) < 1 || (storage.quotaKb as number) > 256) {
      errors.push('permissions.storage.quotaKb must be an integer from 1 to 256')
    }
  }
  if (tick !== undefined) {
    if (typeof tick !== 'boolean') errors.push('permissions.tick must be true or false')
    else if (tick) warnings.push('permissions.tick requests a per-frame callback, the main battery risk; reviewers will ask why')
  }
}

function checkBudgets(budgets: unknown, errors: string[], warnings: string[]): void {
  if (budgets === undefined) {
    errors.push('budgets is required: { "requires": { "cpuMsPerCall", "memoryMb" }, "wants": { ... } }')
    return
  }
  if (!isObject(budgets) || !isObject(budgets.requires) || !isObject(budgets.wants)) {
    errors.push('budgets must have "requires" and "wants" objects')
    return
  }
  const requires = budgets.requires
  const wants = budgets.wants
  for (const [name, block] of [['requires', requires], ['wants', wants]] as const) {
    for (const [key, amount] of Object.entries(block)) {
      if (!cBudgetKeys.includes(key)) warnings.push(`budgets.${name}.${key} is not a known budget`)
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
        errors.push(`budgets.${name}.${key} must be a non-negative number`)
      }
    }
  }
  for (const key of ['cpuMsPerCall', 'memoryMb']) {
    if (requires[key] === undefined) errors.push(`budgets.requires.${key} is required`)
  }
  for (const [key, amount] of Object.entries(requires)) {
    const wanted = wants[key]
    if (typeof amount === 'number' && typeof wanted === 'number' && wanted < amount) {
      errors.push(`budgets.wants.${key} must be at least budgets.requires.${key}`)
    }
  }
  for (const key of Object.keys(budgets)) {
    if (!['requires', 'wants', 'thread'].includes(key)) warnings.push(`budgets.${key} is not a known field`)
  }
  const thread = budgets.thread
  if (thread === undefined) return
  if (typeof thread !== 'string' || !cThreadModes.includes(thread)) {
    errors.push(`budgets.thread must be one of ${cThreadModes.join(', ')}`)
  } else if (thread === 'own') {
    warnings.push('budgets.thread "own" asks for a thread of its own, which low-end devices may not grant; reviewers will ask what work needs it')
  }
}

function checkDatabase(database: unknown, errors: string[], warnings: string[]): void {
  if (database === undefined) return
  if (!isObject(database)) {
    errors.push('database must be an object')
    return
  }
  if (database.sources === undefined) return
  if (!Array.isArray(database.sources)) {
    errors.push('database.sources must be a list')
    return
  }
  const tables = new Set<string>()
  database.sources.forEach((source, i) => {
    const at = `database.sources[${i}]`
    if (!isObject(source) || !isText(source.id, 1, 40)) {
      errors.push(`${at}.id is required`)
      return
    }
    if (!isHttpsUrl(source.url)) errors.push(`${at}.url must be an https URL`)
    else if ((source.url as string).includes('{')) warnings.push(`${at}.url has parameters; the first release takes fixed URLs only`)
    if (source.auth !== undefined) warnings.push(`${at}.auth: authenticated sources are deferred past the first release`)
    if (source.format !== undefined && !cSourceFormats.includes(source.format as string)) {
      errors.push(`${at}.format must be one of: ${cSourceFormats.join(', ')}`)
    }
    if (source.table !== undefined) {
      if (typeof source.table !== 'string' || !cTablePattern.test(source.table)) {
        errors.push(`${at}.table must be a lowercase table name`)
      } else if (tables.has(source.table)) {
        errors.push(`${at}.table ${source.table} is filled by another source`)
      } else {
        tables.add(source.table)
      }
    }
    if (source.sync !== undefined && !cSourceSyncs.includes(source.sync as string)) {
      errors.push(`${at}.sync must be one of: ${cSourceSyncs.join(', ')}`)
    }
    if (source.pollMinutes !== undefined && (!Number.isInteger(source.pollMinutes) || (source.pollMinutes as number) < 0)) {
      errors.push(`${at}.pollMinutes must be a whole number of minutes, 0 for once a launch`)
    }
    if (source.indexes !== undefined && (!Array.isArray(source.indexes) || !source.indexes.every(index => isText(index, 1, 80)))) {
      errors.push(`${at}.indexes must be a list of column expressions such as "importance desc"`)
    }
    if (source.spatial !== undefined && (!isObject(source.spatial) || !isText(source.spatial.lat, 1, 40) || !isText(source.spatial.lon, 1, 40))) {
      errors.push(`${at}.spatial must name the { "lat", "lon" } columns to index`)
    }
  })
}

function checkResources(resources: unknown, errors: string[], warnings: string[]): void {
  if (resources === undefined) return
  if (!Array.isArray(resources)) {
    errors.push('resources must be a list')
    return
  }
  const textures = ids(resources, resource => resource.type === 'texture')
  const seen = new Set<string>()
  resources.forEach((resource, i) => {
    const at = `resources[${i}]`
    if (!isObject(resource) || typeof resource.id !== 'string' || !cPartIdPattern.test(resource.id)) {
      errors.push(`${at}.id is required: letters, digits and dashes, starting with a lowercase letter`)
      return
    }
    if (seen.has(resource.id)) errors.push(`${at}.id ${resource.id} is used twice`)
    seen.add(resource.id)
    if (typeof resource.file !== 'string' || !isRelativeFile(resource.file)) errors.push(`${at}.file must be a path inside the repository`)
    if (!cResourceTypes.includes(resource.type as string)) errors.push(`${at}.type must be one of: ${cResourceTypes.join(', ')}`)
    if (resource.load !== undefined && !cResourceLoads.includes(resource.load as string)) {
      errors.push(`${at}.load must be one of: ${cResourceLoads.join(', ')}`)
    }
    if (resource.upgrades !== undefined && (resource.upgrades === resource.id || !textures.has(resource.upgrades as string))) {
      errors.push(`${at}.upgrades must name another texture resource`)
    }
    if (resource.sha256 !== undefined) warnings.push(`${at}.sha256 is written by the build pipeline and will be replaced`)
  })
}

function isRelativeFile(path: string): boolean {
  return path.length <= 200 && path.split('/').every(part => /^[A-Za-z0-9._-]+$/.test(part) && part !== '.' && part !== '..')
}

function checkShaders(shaders: unknown, parts: Parts, errors: string[]): void {
  if (shaders === undefined) return
  if (!Array.isArray(shaders)) {
    errors.push('shaders must be a list')
    return
  }
  shaders.forEach((shader, i) => {
    const at = `shaders[${i}]`
    if (!isObject(shader) || typeof shader.id !== 'string' || !cPartIdPattern.test(shader.id)) {
      errors.push(`${at}.id is required`)
      return
    }
    if (typeof shader.file !== 'string' || !isRelativeFile(shader.file)) errors.push(`${at}.file must be a path inside the repository`)
    if (!cShaderTargets.includes(shader.target as string)) {
      errors.push(`${at}.target must be one of: ${cShaderTargets.join(', ')}`)
    } else if (shader.target === 'body') {
      if (!parts.bodies.has(shader.body as string)) errors.push(`${at}.body must name one of the manifest's bodies`)
    } else if (shader.target === 'tile' && shader.stage !== undefined && !cTileStages.includes(shader.stage as string)) {
      errors.push(`${at}.stage must be one of: ${cTileStages.join(', ')}`)
    }
    if (shader.samplers !== undefined) {
      if (!isObject(shader.samplers)) {
        errors.push(`${at}.samplers must map sampler names to texture resource ids`)
      } else {
        for (const [name, resource] of Object.entries(shader.samplers)) {
          if (!parts.textures.has(resource as string)) errors.push(`${at}.samplers.${name} must name a texture resource`)
        }
      }
    }
  })
}

function checkBodies(bodies: unknown, permissions: Json, parts: Parts, errors: string[]): void {
  if (bodies === undefined) return
  if (!Array.isArray(bodies)) {
    errors.push('bodies must be a list')
    return
  }
  const grant = isObject(permissions.bodies) && Number.isInteger(permissions.bodies.max) ? permissions.bodies.max as number : 0
  if (bodies.length > grant) errors.push(`bodies has ${bodies.length}; permissions.bodies.max allows ${grant}`)
  bodies.forEach((body, i) => {
    const at = `bodies[${i}]`
    if (!isObject(body) || typeof body.id !== 'string' || !cPartIdPattern.test(body.id)) {
      errors.push(`${at}.id is required`)
      return
    }
    if (!isText(body.name, 1, 40)) errors.push(`${at}.name is required, at most 40 characters`)
    if (typeof body.radiusKm !== 'number' || !(body.radiusKm > 0) || body.radiusKm > 1e6) {
      errors.push(`${at}.radiusKm must be a positive number of km`)
    }
    if (body.frame !== undefined && !cBodyFrames.includes(body.frame as string)) {
      errors.push(`${at}.frame must be one of: ${cBodyFrames.join(', ')}`)
    }
    if (body.skyScale !== undefined && (typeof body.skyScale !== 'number' || body.skyScale < 1 || body.skyScale > 3)) {
      errors.push(`${at}.skyScale must be from 1 to 3: how much larger than life it is drawn in the sky`)
    }
    if (body.shader !== undefined) {
      const shader = parts.shaders.get(body.shader as string)
      if (!shader || shader.target !== 'body' || shader.body !== body.id) {
        errors.push(`${at}.shader must name a shader with target "body" for this body`)
      }
    }
    if (body.target !== undefined) checkTarget(body.target, `${at}.target`, parts.targets, errors)
    const focus = body.focus
    if (focus !== undefined) {
      const radii = isObject(focus) ? [focus.minRadii, focus.arriveRadii, focus.maxRadii] : []
      if (!radii.every(r => typeof r === 'number' && r >= 1) || !((radii[0] as number) <= (radii[1] as number) && (radii[1] as number) <= (radii[2] as number))) {
        errors.push(`${at}.focus needs minRadii <= arriveRadii <= maxRadii, each at least 1`)
      }
    }
    if (body.inspector !== undefined) {
      if (!parts.slots.has('inspector')) errors.push(`${at}.inspector needs "inspector" in permissions.ui`)
      checkCard(body.inspector, `${at}.inspector`, errors)
      checkActions(body.inspector, `${at}.inspector`, parts, errors)
    }
  })
}

// Deep link names (?target=<plugin>~<name>-<key>), unique across the manifest
function checkTarget(target: unknown, at: string, seen: Set<string>, errors: string[]): void {
  if (typeof target !== 'string' || !/^[a-z][a-z0-9]{0,19}$/.test(target)) {
    errors.push(`${at} must be a short lowercase name`)
  } else if (seen.has(target)) {
    errors.push(`${at} ${target} is used twice`)
  } else {
    seen.add(target)
  }
}

function checkCard(card: unknown, at: string, errors: string[]): void {
  if (!isObject(card)) {
    errors.push(`${at} must be an object`)
    return
  }
  if (Array.isArray(card.fields) && card.fields.length > cMaxHoverFields && at.endsWith('hoverCard')) {
    errors.push(`${at}.fields may have at most ${cMaxHoverFields} entries`)
  }
  for (const [i, link] of list(card.links).entries()) {
    if (!isText(link.label, 1, 30)) errors.push(`${at}.links[${i}].label is required`)
    if (!isUrlTemplate(link.url)) errors.push(`${at}.links[${i}].url must be an https URL with values only after the host`)
  }
}

// A link built from row values: the host is fixed by the signed manifest,
// and the values, URL-encoded, fill only the path and query
function isUrlTemplate(value: unknown): boolean {
  if (typeof value !== 'string' || !value.startsWith('https://')) return false
  const host = value.slice('https://'.length).split(/[/?#]/)[0]
  return !host.includes('{') && isHttpsUrl(value.replace(/\{[a-z_]+\}/g, 'x'))
}

function checkActions(card: unknown, at: string, parts: Parts, errors: string[]): void {
  if (!isObject(card) || card.actions === undefined) return
  if (!Array.isArray(card.actions) || !card.actions.every(a => parts.commands.has(a as string))) {
    errors.push(`${at}.actions must list ids of ui.commands`)
  }
}

function checkUi(ui: unknown, parts: Parts, errors: string[], warnings: string[]): void {
  if (ui === undefined) return
  if (!isObject(ui)) {
    errors.push('ui must be an object')
    return
  }
  if (ui.layer !== undefined && ui.layers !== undefined) {
    errors.push('ui has both layer and layers; use layers, with each layer\'s slots inside it')
    return
  }

  if (ui.layers !== undefined) {
    if (!Array.isArray(ui.layers) || ui.layers.length === 0) {
      errors.push('ui.layers must be a list of layers')
    } else {
      if (ui.layers.length > parts.maxLayers) errors.push(`ui.layers has ${ui.layers.length}; permissions.layers.max allows ${parts.maxLayers}`)
      const layerIds = ids(ui.layers)
      const seen = new Set<string>()
      ui.layers.forEach((layer, i) => {
        const at = `ui.layers[${i}]`
        if (!isObject(layer)) {
          errors.push(`${at} must be an object`)
          return
        }
        if (typeof layer.id !== 'string' || !cPartIdPattern.test(layer.id)) errors.push(`${at}.id is required`)
        else if (seen.has(layer.id)) errors.push(`${at}.id ${layer.id} is used twice`)
        else seen.add(layer.id)
        checkLayerRow(layer, at, errors)
        checkLayerPlace(layer, at, parts, layerIds, ui.layers as unknown[], errors, warnings)
        if (layer.target !== undefined) checkTarget(layer.target, `${at}.target`, parts.targets, errors)
        checkSlots(layer, at, parts, errors, warnings)
        for (const key of Object.keys(layer)) {
          if (!cLayerFields.includes(key) && !cLayerSlots.includes(key)) warnings.push(`${at}.${key} is not a layer field or slot`)
        }
      })
    }
  } else {
    if (ui.layer !== undefined) {
      if (!isObject(ui.layer)) errors.push('ui.layer must be an object')
      else {
        checkLayerRow(ui.layer, 'ui.layer', errors)
        checkLayerData(ui.layer, 'ui.layer', parts, errors, warnings)
      }
    }
    checkSlots(ui, 'ui', parts, errors, warnings)
  }

  if (ui.commands !== undefined) checkCommands(ui.commands, parts, errors)

  for (const key of Object.keys(ui)) {
    const known = key === 'layer' || key === 'layers' || key === 'commands' || (ui.layers === undefined && cLayerSlots.includes(key))
    if (!known) warnings.push(`ui.${key} is not a slot the host renders${ui.layers !== undefined && cLayerSlots.includes(key) ? '; put it inside its layer' : ''}`)
  }
}

// The Layers panel row
function checkLayerRow(layer: Json, at: string, errors: string[]): void {
  if (!isText(layer.name, 1, 60)) errors.push(`${at}.name is required, at most 60 characters`)
  if (layer.description !== undefined && !isText(layer.description, 0, 120)) {
    errors.push(`${at}.description must be one line, at most 120 characters`)
  }
  if (layer.group !== undefined && !cLayerGroups.includes(layer.group as string)) {
    errors.push(`${at}.group must be one of: ${cLayerGroups.join(', ')}`)
  }
  if (layer.accent !== undefined && !cLegendAccents.includes(layer.accent as string)) {
    errors.push(`${at}.accent must be one of: ${cLegendAccents.join(', ')}`)
  }
}

// Where a layer draws, what it hangs under and which table its rows come from
function checkLayerPlace(layer: Json, at: string, parts: Parts, layerIds: Set<string>, layers: unknown[], errors: string[], warnings: string[]): void {
  const space = layer.space ?? 'earth'
  if (space === 'earth') {
    if (!parts.spaces.has('earth')) errors.push(`${at}.space "earth" needs "earth" in permissions.layers.spaces`)
  } else if (typeof space === 'string' && space.startsWith('body:')) {
    if (!parts.spaces.has('body')) errors.push(`${at}.space needs "body" in permissions.layers.spaces`)
    if (!parts.bodies.has(space.slice('body:'.length))) errors.push(`${at}.space must be "earth" or "body:<id of one of the manifest's bodies>"`)
  } else {
    errors.push(`${at}.space must be "earth" or "body:<id>"`)
  }
  if (layer.parent !== undefined) {
    const parent = list(layers).find(other => other.id === layer.parent)
    if (layer.parent === layer.id || !layerIds.has(layer.parent as string)) errors.push(`${at}.parent must name another layer`)
    else if (parent?.parent !== undefined) errors.push(`${at}.parent names a layer that has a parent itself; one level only`)
  }
  if (layer.default !== undefined && typeof layer.default !== 'boolean') errors.push(`${at}.default must be true or false`)
  checkLayerData(layer, at, parts, errors, warnings)
}

// Which table a layer's rows come from, who draws them, and how the host
// draws them when it is the one
function checkLayerData(layer: Json, at: string, parts: Parts, errors: string[], warnings: string[]): void {
  const data = layer.data
  if (data === undefined) {
    if (layer.style !== undefined) errors.push(`${at}.style needs ${at}.data: the table the host draws from`)
    return
  }
  if (!isObject(data) || typeof data.table !== 'string') {
    errors.push(`${at}.data must name the { "table" } the layer's rows are in`)
    return
  }
  if (!parts.tables.has(data.table)) warnings.push(`${at}.data.table ${data.table} is not filled by a source; it must be made by a migration`)
  if (data.drawnBy !== undefined && data.drawnBy !== 'host' && data.drawnBy !== 'plugin') {
    errors.push(`${at}.data.drawnBy must be "host" (drawn from the table) or "plugin" (filled with layer_update)`)
  }
  if (layer.style === undefined) return
  if (data.drawnBy === 'plugin') errors.push(`${at}.style is for layers the host draws; this one is drawn by the plugin`)
  checkLayerStyle(layer.style, `${at}.style`, errors, warnings)
}

function isHexColor(value: unknown): boolean {
  return typeof value === 'string' && cHexColorPattern.test(value)
}

function isColumnName(value: unknown): boolean {
  return typeof value === 'string' && cColumnPattern.test(value)
}

function isAscending(values: unknown, count: number): boolean {
  return Array.isArray(values) && values.length === count
    && values.every((v, i) => typeof v === 'number' && Number.isFinite(v) && (i === 0 || v > (values[i - 1] as number)))
}

// How the host draws a layer's rows: one colour, a colour per category or
// a ramp over one column; a point size, fixed or by a column; a line
// width; a fill opacity. No expressions
function checkLayerStyle(style: unknown, at: string, errors: string[], warnings: string[]): void {
  if (!isObject(style)) {
    errors.push(`${at} must be an object`)
    return
  }
  for (const key of Object.keys(style)) {
    if (!cStyleKeys.includes(key)) warnings.push(`${at}.${key} is not a style the host draws`)
  }
  const color = style.color
  if (color !== undefined && !isHexColor(color)) {
    if (!isObject(color) || !isColumnName(color.by)) {
      errors.push(`${at}.color must be a hex colour such as "#fb923c", or { "by": "<column>" } with "categories" or "stops"`)
    } else {
      const { categories, stops } = color
      if ((categories === undefined) === (stops === undefined)) {
        errors.push(`${at}.color needs one of "categories" (a colour per value) or "stops" (a ramp over numbers)`)
      } else if (categories !== undefined) {
        const entries = isObject(categories) ? Object.entries(categories) : []
        if (entries.length === 0 || entries.length > cMaxStyleCategories || !entries.every(([name, hex]) => name.length <= 80 && isHexColor(hex))) {
          errors.push(`${at}.color.categories must map up to ${cMaxStyleCategories} values to hex colours`)
        }
      } else if (!Array.isArray(stops) || stops.length < 2 || stops.length > cMaxStyleStops
        || !stops.every(stop => Array.isArray(stop) && stop.length === 2 && isHexColor(stop[1]))
        || !isAscending(stops.map(stop => (stop as unknown[])[0]), stops.length)) {
        errors.push(`${at}.color.stops must be 2 to ${cMaxStyleStops} [number, hex colour] pairs with the numbers rising`)
      }
      if (color.default !== undefined && !isHexColor(color.default)) errors.push(`${at}.color.default must be a hex colour`)
    }
  }
  const size = style.size
  if (size !== undefined && !inRange(size, cStylePointPx[0], cStylePointPx[1])) {
    if (!isObject(size) || !isColumnName(size.by)) {
      errors.push(`${at}.size must be ${cStylePointPx[0]} to ${cStylePointPx[1]} px, or { "by": "<column>", "domain": [min, max], "range": [px, px] }`)
    } else {
      if (!isAscending(size.domain, 2)) errors.push(`${at}.size.domain must be [min, max] of the column's values`)
      if (!Array.isArray(size.range) || size.range.length !== 2 || !size.range.every(px => inRange(px, cStylePointPx[0], cStylePointPx[1]))) {
        errors.push(`${at}.size.range must be [px, px], each ${cStylePointPx[0]} to ${cStylePointPx[1]}`)
      }
      if (size.scale !== undefined && !cStyleScales.includes(size.scale as string)) errors.push(`${at}.size.scale must be one of: ${cStyleScales.join(', ')}`)
    }
  }
  if (style.width !== undefined && !inRange(style.width, cStyleLinePx[0], cStyleLinePx[1])) {
    errors.push(`${at}.width must be ${cStyleLinePx[0]} to ${cStyleLinePx[1]} px`)
  }
  if (style.opacity !== undefined && !inRange(style.opacity, 0, 1)) errors.push(`${at}.opacity must be 0 to 1: how solid a polygon's fill is`)
}

function inRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function checkSlots(owner: Json, at: string, parts: Parts, errors: string[], warnings: string[]): void {
  for (const slot of cLayerSlots) {
    if (owner[slot] !== undefined && !parts.slots.has(slot)) errors.push(`${at}.${slot} needs "${slot}" in permissions.ui`)
  }
  if (owner.controls !== undefined) {
    if (!Array.isArray(owner.controls)) {
      errors.push(`${at}.controls must be a list`)
    } else {
      owner.controls.forEach((control, i) => {
        if (!isObject(control) || !cControlTypes.includes(control.type as string)) {
          errors.push(`${at}.controls[${i}].type must be one of: ${cControlTypes.join(', ')}`)
        } else {
          if (!isText(control.id, 1, 40)) errors.push(`${at}.controls[${i}].id is required`)
          if (!isText(control.label, 1, 40)) errors.push(`${at}.controls[${i}].label is required (every control needs a label)`)
        }
      })
    }
  }
  if (owner.hoverCard !== undefined) checkCard(owner.hoverCard, `${at}.hoverCard`, errors)
  if (owner.inspector !== undefined) {
    checkCard(owner.inspector, `${at}.inspector`, errors)
    checkActions(owner.inspector, `${at}.inspector`, parts, errors)
  }
  const search = owner.search
  if (isObject(search) && search.pick !== undefined && search.pick !== 'focus' && search.pick !== 'flyTo') {
    errors.push(`${at}.search.pick must be "focus" or "flyTo"`)
  }
  if (isObject(search) && search.prefix !== undefined && !/^[a-z]{2,16}$/.test(search.prefix as string)) {
    warnings.push(`${at}.search.prefix should be one short lowercase word, typed as "${search.prefix}: ..."`)
  }
}

function checkCommands(commands: unknown, parts: Parts, errors: string[]): void {
  if (!parts.slots.has('commands')) errors.push('ui.commands needs "commands" in permissions.ui')
  if (!Array.isArray(commands) || commands.length > cMaxCommands) {
    errors.push(`ui.commands must be a list of at most ${cMaxCommands}`)
    return
  }
  const seen = new Set<string>()
  commands.forEach((command, i) => {
    const at = `ui.commands[${i}]`
    if (!isObject(command) || typeof command.id !== 'string' || !cPartIdPattern.test(command.id)) {
      errors.push(`${at}.id is required`)
      return
    }
    if (seen.has(command.id)) errors.push(`${at}.id ${command.id} is used twice`)
    seen.add(command.id)
    if (!isText(command.label, 1, 40)) errors.push(`${at}.label is required, at most 40 characters`)
    if (command.description !== undefined && !isText(command.description, 0, 120)) errors.push(`${at}.description is at most 120 characters`)
    const action = command.action
    if (action !== undefined) {
      const focus = isObject(action) ? action.focus : undefined
      if (typeof focus !== 'string' || !focus.startsWith('body:') || !parts.bodies.has(focus.slice('body:'.length))) {
        errors.push(`${at}.action must be { "focus": "body:<id>" }; anything else is handled by the plugin's on_command`)
      }
    }
    if (command.when !== undefined) {
      const when = command.when
      if (typeof when !== 'string' || !when.startsWith('focused:') || !parts.bodies.has(when.slice('focused:'.length))) {
        errors.push(`${at}.when must be "focused:<body id>"`)
      }
    }
  })
}

// A starting plugin.json to commit to the repository. No source: the site
// fills it in from the commit a version is read at
export function manifestTemplate(plugin: { id: string, name: string }, version: string, authorName: string): Json {
  return {
    id: plugin.id,
    name: plugin.name,
    version,
    apiVersion: cPluginApiVersion,
    author: { name: authorName },
    permissions: {
      datasets: [],
      layers: { max: 1, kinds: ['points'] },
      ui: ['legend', 'hoverCard'],
    },
    budgets: {
      requires: { cpuMsPerCall: 8, memoryMb: 16 },
      wants: { cpuMsPerCall: 30, memoryMb: 64 },
    },
    ui: {
      layer: { name: plugin.name, description: '', group: 'Earth', icon: 'map-pin' },
    },
  }
}
