/** Keyboard combo parsing shared by the content script and the service worker. */

export type ModifierName = 'Alt' | 'Control' | 'Meta' | 'Shift'

const MODIFIER_ALIASES: Record<string, ModifierName> = {
  alt: 'Alt',
  option: 'Alt',
  ctrl: 'Control',
  control: 'Control',
  cmd: 'Meta',
  command: 'Meta',
  meta: 'Meta',
  super: 'Meta',
  win: 'Meta',
  shift: 'Shift',
}

/** CDP Input modifier bitmask. */
export const MODIFIER_MASK: Record<ModifierName, number> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
}

const DISPLAY_ORDER: ModifierName[] = ['Control', 'Alt', 'Shift', 'Meta']

const KEY_ALIASES: Record<string, string> = {
  space: ' ',
  spacebar: ' ',
  esc: 'Escape',
  return: 'Enter',
  del: 'Delete',
}

export interface ParsedKey {
  /** Normalized key name (Space, Esc, Return, Del are normalized). */
  key: string
  modifiers: ModifierName[]
  /** CDP modifier bitmask. */
  mask: number
  /** Human-readable label such as "Control+Shift+A". */
  label: string
}

function normalizeModifier(raw: string): ModifierName {
  const found = MODIFIER_ALIASES[raw.trim().toLowerCase()]
  if (!found) {
    throw new Error(`unsupported modifier ${JSON.stringify(raw)} — use Alt, Control, Meta or Shift`)
  }
  return found
}

function normalizeKey(raw: string): string {
  if (raw === ' ') return ' '
  const alias = KEY_ALIASES[raw.toLowerCase()]
  return alias ?? raw
}

export interface ModifierList {
  names: ModifierName[]
  mask: number
  label: string
}

/** Parse only the modifiers of a mouse action (click, hover, drag). */
export function parseModifierList(rawModifiers?: unknown): ModifierList {
  const names = new Set<ModifierName>()
  if (rawModifiers != null) {
    if (!Array.isArray(rawModifiers)) throw new Error('modifiers must be an array of modifier names')
    for (const item of rawModifiers) {
      if (typeof item !== 'string' || !item.trim()) continue
      names.add(normalizeModifier(item))
    }
  }
  const ordered = DISPLAY_ORDER.filter((name) => names.has(name))
  return {
    names: ordered,
    mask: ordered.reduce((total, name) => total | MODIFIER_MASK[name], 0),
    label: ordered.join('+'),
  }
}

/**
 * Accepts both `key: "Enter", modifiers: ["Control"]` and `key: "Control+Enter"`.
 * Modifier names inside `key` are merged with the explicit `modifiers` list.
 */
export function parseKeyCombo(rawKey: string, rawModifiers?: unknown): ParsedKey {
  let keyPart = String(rawKey ?? '')
  const modifiers = new Set<ModifierName>()

  if (Array.isArray(rawModifiers)) {
    for (const item of rawModifiers) {
      if (typeof item !== 'string' || !item.trim()) continue
      modifiers.add(normalizeModifier(item))
    }
  } else if (rawModifiers != null) {
    throw new Error('modifiers must be an array of modifier names')
  }

  if (keyPart.length > 1 && keyPart.includes('+')) {
    const parts = keyPart.split('+')
    let keyToken = parts.pop() ?? ''
    // "Control++" means the plus key.
    if (keyToken === '' && parts.length > 0) {
      keyToken = '+'
      if (parts[parts.length - 1] === '') parts.pop()
    }
    for (const part of parts) {
      if (!part) continue
      modifiers.add(normalizeModifier(part))
    }
    keyPart = keyToken || '+'
  }

  let key = normalizeKey(keyPart)
  if (!key) throw new Error('key is required')
  // Shift + letter should produce the uppercase key so both synthetic and CDP
  // events carry the same `key` value.
  if (modifiers.has('Shift') && key.length === 1 && /[a-z]/.test(key)) key = key.toUpperCase()

  const ordered = DISPLAY_ORDER.filter((name) => modifiers.has(name))
  const mask = ordered.reduce((total, name) => total | MODIFIER_MASK[name], 0)
  const label = [...(ordered.length > 0 ? ordered : []), key === ' ' ? 'Space' : key].join('+')
  return { key, modifiers: ordered, mask, label: ordered.length > 0 ? label : key === ' ' ? 'Space' : key }
}
