/**
 * Helpers for script variable changes (set / unset / clear).
 *
 * Shell scripts report changes as ordered rows: [key, value, op]. `op` is empty for
 * a set, "unset" for one removed key and "clear" for all keys. Replaying the rows in
 * order keeps `set → clear → set` correct.
 */

export interface VarChanges {
  modified: Record<string, any>;
  removed: string[];
}

export function replayVarRows(rows: string[][], known: Record<string, any> = {}): VarChanges {
  const modified: Record<string, any> = {};
  const removed: string[] = [];
  const live = new Set(Object.keys(known));
  const drop = (key: string) => {
    delete modified[key];
    live.delete(key);
    if (!removed.includes(key)) removed.push(key);
  };
  for (const [key, value, op] of rows) {
    if (op === 'clear') {
      for (const k of Array.from(live)) drop(k);
    } else if (op === 'unset') {
      if (key) drop(key);
    } else if (key) {
      modified[key] = value ?? '';
      live.add(key);
      const i = removed.indexOf(key);
      if (i >= 0) removed.splice(i, 1);
    }
  }
  return { modified, removed };
}

const isPlainObject = (value: any): boolean =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The project variables file is scoped: `{ "__global__": {...}, "<environment>": {...} }`.
 * (An older flat file has only scalar values.) Those top-level scope names are not
 * variables, so a script must never see them, or `clear()` would delete every
 * environment's variables along with them.
 */
export function isScopedVariablesFile(stored: Record<string, any>): boolean {
  return Object.values(stored || {}).some(isPlainObject);
}

/** The variables of a stored file that a script may read and remove. */
export function storedVariables(stored: Record<string, any>): Record<string, any> {
  if (!stored || typeof stored !== 'object') return {};
  if (!isScopedVariablesFile(stored)) return stored;
  const flat: Record<string, any> = {};
  for (const [key, value] of Object.entries(stored)) if (!isPlainObject(value)) flat[key] = value;
  return flat;
}

/**
 * Earlier versions also wrote script variables at the top level of the scoped file, next
 * to the environments. Returns the file without those copies of `keys`, or null when there
 * is nothing to remove. A flat file is left alone: there the top level is the real storage.
 */
export function withoutTopLevelCopies(
  stored: Record<string, any>,
  keys: string[],
): Record<string, any> | null {
  if (!isScopedVariablesFile(stored)) return null;
  const stale = keys.filter((key) => key in stored && !isPlainObject(stored[key]));
  if (!stale.length) return null;
  return Object.fromEntries(Object.entries(stored).filter(([key]) => !stale.includes(key)));
}

export function hasVarChanges(modified?: Record<string, any>, removed?: string[]): boolean {
  return Boolean((modified && Object.keys(modified).length) || (removed && removed.length));
}
