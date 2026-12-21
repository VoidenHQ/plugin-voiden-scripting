/**
 * The current data row as scripts see it (`voiden.iteration`), shared by every script runtime so
 * JavaScript, Python and shell all get the same values.
 */
import type { VdIteration } from './types'

/**
 * A clean, JSON-safe copy of `raw`, or `undefined` when the run has no data row.
 * Column values are always strings (the same text `{{data.<column>}}` would put into a request),
 * the name is dropped when empty, and prototype keys are never copied.
 */
export function normalizeIteration(raw: any): VdIteration | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const index = Number(raw.index)
  const total = Number(raw.total)
  if (!Number.isInteger(index) || index < 1) return undefined
  const data: Record<string, string> = Object.create(null)
  if (raw.data && typeof raw.data === 'object') {
    for (const key of Object.keys(raw.data)) {
      const value = raw.data[key]
      data[key] = typeof value === 'string' ? value : value == null ? '' : typeof value === 'object' ? safeJson(value) : String(value)
    }
  }
  const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name : undefined
  return {
    index,
    total: Number.isInteger(total) && total >= index ? total : index,
    ...(name !== undefined ? { name } : {}),
    data: { ...data },
  }
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) } catch { return String(value) }
}

/** Hex of a column name, used as the suffix of the shell variable that holds its value. */
export function iterationColumnKey(column: string): string {
  // TextEncoder, not Buffer: this also runs in the app's renderer, where Buffer does not exist.
  return Array.from(new TextEncoder().encode(String(column)), (b) => b.toString(16).padStart(2, '0')).join('')
}
