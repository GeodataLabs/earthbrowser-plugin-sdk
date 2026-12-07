///
/// EarthBrowser
///
/// Created by Matt Giger on December 6, 2026
/// Copyright (c) 2026 Geodata Labs
///
/// How a published manifest, the registry's index and its revocation list
/// are signed (WASM_PLUGINS_PLAN.md, Submission pipeline, step 5). The
/// document carries its own signature:
///
///   "signature": { "keyId": "eb-plugins-2026", "alg": "ed25519", "value": "<base64>" }
///
/// It covers every other field. The bytes signed are the document without
/// `signature`, written as canonical JSON: object keys in code-unit order,
/// no whitespace, strings and numbers as JSON.stringify writes them. A
/// verifier in another language has to reproduce exactly that, so the
/// rules are kept this small, and numbers must be ones every reader agrees
/// on (finite, and integers within 2^53).
///
/// The registry signs; the app and anyone else verify with the public key.
/// Nothing here needs more than WebCrypto.
///

export const cSignatureAlg = 'ed25519'

export interface DocumentSignature {
  keyId: string
  alg: typeof cSignatureAlg
  // The 64-byte Ed25519 signature, base64
  value: string
}

export type Signed<T> = T & { signature: DocumentSignature }

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('A signed document cannot hold NaN or an infinity')
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error(`A signed document cannot hold ${value}: integers must be within 2^53`)
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item === undefined ? null : item)).join(',')}]`
  if (isObject(value)) {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  throw new Error(`A signed document cannot hold a ${typeof value}`)
}

// The bytes a signature covers: the document without its signature
export function signedBytes(document: Json): Uint8Array<ArrayBuffer> {
  const { signature: _signature, ...rest } = document
  return new Uint8Array(new TextEncoder().encode(canonicalJson(rest)).buffer as ArrayBuffer)
}

function toBase64(bytes: Uint8Array): string {
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text)
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null
  try {
    const raw = atob(text)
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

// `key` is an Ed25519 private key imported for signing
export async function signDocument<T extends Json>(document: T, key: CryptoKey, keyId: string): Promise<Signed<T>> {
  const value = new Uint8Array(await crypto.subtle.sign('Ed25519', key, signedBytes(document)))
  return { ...document, signature: { keyId, alg: cSignatureAlg, value: toBase64(value) } }
}

// `keys` maps a key id to its raw 32-byte Ed25519 public key, base64. False
// for a missing or malformed signature, an unknown key, or bytes that changed
export async function verifyDocument(document: unknown, keys: Record<string, string>): Promise<boolean> {
  if (!isObject(document) || !isObject(document.signature)) return false
  const { keyId, alg, value } = document.signature
  if (typeof keyId !== 'string' || alg !== cSignatureAlg || typeof value !== 'string') return false
  // Not Object.hasOwn: the app's TypeScript library is older than it
  const publicKey = Object.prototype.hasOwnProperty.call(keys, keyId) ? fromBase64(keys[keyId]!) : null
  const signature = fromBase64(value)
  if (!publicKey || publicKey.length !== 32 || !signature || signature.length !== 64) return false
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = signedBytes(document)
  } catch {
    return false
  }
  const key = await crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify'])
  return await crypto.subtle.verify('Ed25519', key, signature, bytes)
}
