///
/// EarthBrowser
///
/// Created by Matt Giger on 12/6/2026
/// Copyright (c) 2026 Geodata Labs
///

// Rows as the interface's `column` list, and to and from Arrow. The host
// does the Arrow work so a plugin needs no Arrow library: a column's values
// cross the boundary as the typed buffer they already are.

import {
  DataType, Float32, Float64, Int32, Int64, Table, Uint32, Utf8, makeData, makeVector,
  type Data, type Vector,
} from 'apache-arrow'

export type ColumnValues =
  | { kind: 'f32', values: Float32Array }
  | { kind: 'f64', values: Float64Array }
  | { kind: 's32', values: Int32Array }
  | { kind: 'u32', values: Uint32Array }
  | { kind: 's64', values: BigInt64Array }
  | { kind: 'text', bytes: Uint8Array, offsets: Uint32Array }

export interface HostColumn {
  name: string
  data: ColumnValues
  // Arrow's bitmap: a bit per row, set where the row has a value
  validity: Uint8Array | null
}

// column-data's cases, in the WIT's order
export const cColumnKinds = ['f32', 'f64', 's32', 'u32', 's64', 'text'] as const

export class ColumnError extends Error {}

export function rowCount(column: HostColumn): number {
  return column.data.kind === 'text' ? Math.max(0, column.data.offsets.length - 1) : column.data.values.length
}

// What a host checks before it trusts a table from a plugin
export function checkColumns(columns: HostColumn[]): number {
  const rows = columns[0] ? rowCount(columns[0]) : 0
  const names = new Set<string>()
  for (const column of columns) {
    if (column.name.length === 0 || names.has(column.name)) throw new ColumnError(`column name "${column.name}" is empty or repeated`)
    names.add(column.name)
    if (rowCount(column) !== rows) throw new ColumnError(`column ${column.name} has ${rowCount(column)} rows, the first has ${rows}`)
    if (column.validity && column.validity.length < Math.ceil(rows / 8)) throw new ColumnError(`column ${column.name}: the validity bitmap is too short`)
    if (column.data.kind === 'text') {
      const { bytes, offsets } = column.data
      if (offsets.length === 0 || offsets[0] !== 0) throw new ColumnError(`column ${column.name}: text offsets must start at 0`)
      for (let i = 1; i < offsets.length; i++) {
        if (offsets[i]! < offsets[i - 1]!) throw new ColumnError(`column ${column.name}: text offsets go backwards`)
      }
      if (offsets[offsets.length - 1]! > bytes.length) throw new ColumnError(`column ${column.name}: text offsets run past the bytes`)
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        throw new ColumnError(`column ${column.name}: text is not UTF-8`)
      }
    }
  }
  return rows
}

function validityOf(vector: Vector): Uint8Array | null {
  if (vector.nullCount === 0) return null
  const bits = new Uint8Array(Math.ceil(vector.length / 8))
  for (let row = 0; row < vector.length; row++) {
    if (vector.isValid(row)) bits[row >> 3]! |= 1 << (row & 7)
  }
  return bits
}

function numbers<T extends { [index: number]: number, length: number }>(vector: Vector, out: T): T {
  for (let row = 0; row < vector.length; row++) {
    const value: unknown = vector.get(row)
    out[row] = value === null || value === undefined ? 0 : Number(value)
  }
  return out
}

export function tableToColumns(table: Table): HostColumn[] {
  return table.schema.fields.map((field, index) => {
    const vector = table.getChildAt(index)!
    const type = field.type
    const validity = validityOf(vector)
    let data: ColumnValues
    if (DataType.isFloat(type)) {
      data = type.precision === 2
        ? { kind: 'f64', values: numbers(vector, new Float64Array(vector.length)) }
        : { kind: 'f32', values: numbers(vector, new Float32Array(vector.length)) }
    } else if (DataType.isInt(type) && type.bitWidth === 64) {
      const values = new BigInt64Array(vector.length)
      for (let row = 0; row < vector.length; row++) {
        const value: unknown = vector.get(row)
        values[row] = value === null || value === undefined ? 0n : BigInt.asIntN(64, BigInt(value as bigint | number))
      }
      data = { kind: 's64', values }
    } else if (DataType.isInt(type)) {
      data = type.isSigned
        ? { kind: 's32', values: numbers(vector, new Int32Array(vector.length)) }
        : { kind: 'u32', values: numbers(vector, new Uint32Array(vector.length)) }
    } else if (DataType.isBool(type)) {
      data = { kind: 'u32', values: numbers(vector, new Uint32Array(vector.length)) }
    } else if (DataType.isUtf8(type) || DataType.isLargeUtf8(type) || DataType.isDictionary(type)) {
      const encoder = new TextEncoder()
      const parts: Uint8Array[] = []
      const offsets = new Uint32Array(vector.length + 1)
      let total = 0
      for (let row = 0; row < vector.length; row++) {
        const value: unknown = vector.get(row)
        if (value !== null && value !== undefined) {
          const part = encoder.encode(String(value))
          parts.push(part)
          total += part.length
        }
        offsets[row + 1] = total
      }
      const bytes = new Uint8Array(total)
      let at = 0
      for (const part of parts) {
        bytes.set(part, at)
        at += part.length
      }
      data = { kind: 'text', bytes, offsets }
    } else {
      throw new ColumnError(`column ${field.name}: ${String(type)} has no column form; ask for the Arrow stream`)
    }
    return { name: field.name, data, validity }
  })
}

export function columnsToTable(columns: HostColumn[]): Table {
  const rows = checkColumns(columns)
  const vectors: Record<string, Vector> = {}
  for (const column of columns) {
    let nullCount = 0
    if (column.validity) {
      for (let row = 0; row < rows; row++) {
        if ((column.validity[row >> 3]! & (1 << (row & 7))) === 0) nullCount++
      }
    }
    const nulls = { length: rows, nullCount, nullBitmap: nullCount > 0 ? column.validity!.slice(0, Math.ceil(rows / 8)) : undefined }
    const { data } = column
    let made: Data
    if (data.kind === 'f32') made = makeData({ ...nulls, type: new Float32, data: data.values })
    else if (data.kind === 'f64') made = makeData({ ...nulls, type: new Float64, data: data.values })
    else if (data.kind === 's32') made = makeData({ ...nulls, type: new Int32, data: data.values })
    else if (data.kind === 'u32') made = makeData({ ...nulls, type: new Uint32, data: data.values })
    else if (data.kind === 's64') made = makeData({ ...nulls, type: new Int64, data: data.values })
    else made = makeData({ ...nulls, type: new Utf8, valueOffsets: new Int32Array(data.offsets), data: data.bytes })
    vectors[column.name] = makeVector(made)
  }
  return new Table(vectors)
}
