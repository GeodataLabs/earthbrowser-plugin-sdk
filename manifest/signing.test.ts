///
/// EarthBrowser
///
/// Created by Matt Giger on December 6, 2026
/// Copyright (c) 2026 Geodata Labs
///

import { describe, expect, test } from 'bun:test'
import { canonicalJson, signDocument, signedBytes, verifyDocument } from './signing.ts'

// RFC 8032, section 7.1, test 1: a fixed key, so the bytes signed are pinned
// as well as the round trip
const cSeedHex = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'
const cPublicKey = Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex').toString('base64')

async function privateKey(): Promise<CryptoKey> {
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(cSeedHex, 'hex')])
  return await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', false, ['sign'])
}

describe('canonical JSON', () => {
  test('sorts keys, drops whitespace and undefined, keeps list order', () => {
    expect(canonicalJson({ b: [3, 1, { z: null, a: true }], a: 'x', c: undefined })).toBe('{"a":"x","b":[3,1,{"a":true,"z":null}]}')
  })

  test('writes strings and numbers as JSON does', () => {
    expect(canonicalJson({ 'é"': 'a\nb\u2028', n: [0.5, -0, 1e-7, 16] })).toBe('{"n":[0.5,0,1e-7,16],"é\\"":"a\\nb\u2028"}')
  })

  test('orders keys by code unit, not by locale', () => {
    expect(canonicalJson({ a: 1, B: 2, _: 3, 10: 4, 9: 5 })).toBe('{"10":4,"9":5,"B":2,"_":3,"a":1}')
  })

  test('refuses what readers would not agree on', () => {
    expect(() => canonicalJson({ n: NaN })).toThrow('NaN')
    expect(() => canonicalJson({ n: 2 ** 53 })).toThrow('2^53')
    expect(() => canonicalJson({ f: () => 1 })).toThrow('function')
  })
})

describe('a signed document', () => {
  const manifest = { id: 'com.example.quakes', version: '0.1.0', wasm: { file: 'plugin.wasm', size: 93629 } }

  test('verifies with the public key, and the signature is the expected one', async () => {
    const signed = await signDocument(manifest, await privateKey(), 'test-key')
    expect(signed.signature).toMatchObject({ keyId: 'test-key', alg: 'ed25519' })
    expect(await verifyDocument(signed, { 'test-key': cPublicKey })).toBe(true)
    // Ed25519 is deterministic: the same key and bytes always sign the same
    const again = await signDocument({ wasm: { size: 93629, file: 'plugin.wasm' }, version: '0.1.0', id: 'com.example.quakes' }, await privateKey(), 'test-key')
    expect(again.signature.value).toBe(signed.signature.value)
  })

  test('covers everything but the signature', async () => {
    const signed = await signDocument(manifest, await privateKey(), 'test-key')
    expect(new TextDecoder().decode(signedBytes(signed))).toBe('{"id":"com.example.quakes","version":"0.1.0","wasm":{"file":"plugin.wasm","size":93629}}')
    const keys = { 'test-key': cPublicKey }
    expect(await verifyDocument({ ...signed, version: '0.1.1' }, keys)).toBe(false)
    expect(await verifyDocument({ ...signed, wasm: { ...signed.wasm, size: 1 } }, keys)).toBe(false)
    expect(await verifyDocument({ ...signed, extra: true }, keys)).toBe(false)
  })

  test('fails for an unknown key, another algorithm, or no signature', async () => {
    const signed = await signDocument(manifest, await privateKey(), 'test-key')
    expect(await verifyDocument(signed, {})).toBe(false)
    expect(await verifyDocument(signed, { 'other-key': cPublicKey })).toBe(false)
    expect(await verifyDocument(signed, { 'test-key': btoa('x'.repeat(32)) })).toBe(false)
    expect(await verifyDocument({ ...signed, signature: { ...signed.signature, alg: 'none' } }, { 'test-key': cPublicKey })).toBe(false)
    expect(await verifyDocument({ ...signed, signature: { ...signed.signature, value: 'not base64!' } }, { 'test-key': cPublicKey })).toBe(false)
    expect(await verifyDocument(manifest, { 'test-key': cPublicKey })).toBe(false)
    expect(await verifyDocument(null, { 'test-key': cPublicKey })).toBe(false)
  })
})
