import { describe, expect, it } from 'vitest'
import { MODIFIER_MASK, parseKeyCombo, parseModifierList } from '../../lib/key-combo'

describe('parseKeyCombo', () => {
  it('parses plain keys and aliases', () => {
    expect(parseKeyCombo('Enter')).toMatchObject({ key: 'Enter', mask: 0, label: 'Enter' })
    expect(parseKeyCombo('Esc').key).toBe('Escape')
    expect(parseKeyCombo('Spacebar').key).toBe(' ')
    expect(parseKeyCombo(' ').label).toBe('Space')
  })

  it('merges combo syntax and explicit modifiers', () => {
    const combo = parseKeyCombo('Control+Shift+a', ['Alt'])
    expect(combo.key).toBe('A')
    expect(combo.modifiers).toEqual(['Control', 'Alt', 'Shift'])
    expect(combo.mask).toBe(MODIFIER_MASK.Control | MODIFIER_MASK.Alt | MODIFIER_MASK.Shift)
    expect(combo.label).toBe('Control+Alt+Shift+A')
  })

  it('accepts modifier aliases and deduplicates', () => {
    const combo = parseKeyCombo('x', ['ctrl', 'Control', 'cmd'])
    expect(combo.modifiers).toEqual(['Control', 'Meta'])
    expect(combo.mask).toBe(6)
  })

  it('handles the plus key and trailing combos', () => {
    expect(parseKeyCombo('+').key).toBe('+')
    expect(parseKeyCombo('Control++')).toMatchObject({ key: '+', modifiers: ['Control'] })
  })

  it('rejects unknown modifiers and empty keys', () => {
    expect(() => parseKeyCombo('a', ['Hyper'])).toThrow(/unsupported modifier/)
    expect(() => parseKeyCombo('a', 'Shift' as unknown)).toThrow(/array/)
    expect(() => parseKeyCombo('')).toThrow(/key is required/)
  })
})

describe('parseModifierList', () => {
  it('returns an empty list for undefined', () => {
    expect(parseModifierList(undefined)).toEqual({ names: [], mask: 0, label: '' })
  })
  it('maps names to CDP masks in canonical order', () => {
    expect(parseModifierList(['Shift', 'Control'])).toEqual({
      names: ['Control', 'Shift'],
      mask: 2 | 8,
      label: 'Control+Shift',
    })
  })
  it('rejects non-arrays', () => {
    expect(() => parseModifierList('Control')).toThrow(/array/)
  })
})
