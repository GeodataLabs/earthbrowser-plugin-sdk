///
/// EarthBrowser
///
/// Created by Matt Giger on 12/8/2026
/// Copyright (c) 2026 Geodata Labs
///
/// The id and version forms of a plugin, apart from the manifest checks so
/// the app can validate stored plugin state without loading them
///

export const cPluginIdPattern = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*){2,}$/
export const cSemverPattern = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/
