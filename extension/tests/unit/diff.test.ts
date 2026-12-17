import { describe, expect, it } from 'vitest'
import { diffLines, formatSnapshotDiff } from '../../lib/page/diff'

describe('snapshot diff', () => {
  it('reports no changes for identical text', () => {
    const summary = formatSnapshotDiff('a\nb\nc', 'a\nb\nc')
    expect(summary).toMatchObject({ added: 0, removed: 0, unchanged: 3, truncated: false })
    expect(summary.text).toBe('[diff: no changes — 3 lines unchanged]')
  })

  it('finds added and removed lines around unchanged ones', () => {
    const ops = diffLines('a\nb\nc\nd', 'a\nX\nc\nd\ne')
    expect(ops.map((op) => `${op.kind}:${op.line}`)).toEqual(['same:a', 'remove:b', 'add:X', 'same:c', 'same:d', 'add:e'])
    const summary = formatSnapshotDiff('a\nb\nc\nd', 'a\nX\nc\nd\ne')
    expect(summary.added).toBe(2)
    expect(summary.removed).toBe(1)
    expect(summary.unchanged).toBe(3)
    expect(summary.text).toContain('[diff: +2 added, -1 removed, 3 unchanged]')
    expect(summary.text).toContain('- b')
    expect(summary.text).toContain('+ X')
    expect(summary.text).toContain('+ e')
  })

  it('handles full replacement and truncation limits', () => {
    expect(diffLines('', 'a\nb').map((op) => op.kind)).toEqual(['add', 'add'])
    expect(diffLines('a', '').map((op) => op.kind)).toEqual(['remove'])
    const big = formatSnapshotDiff('', Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n'), 4)
    expect(big.truncated).toBe(true)
    expect(big.text).toContain('diff truncated at 4 changed lines')
  })

  it('matches the LCS length of a classic case', () => {
    const ops = diffLines('A\nB\nC\nB\nD\nA\nB', 'B\nD\nC\nA\nB\nA')
    const unchanged = ops.filter((op) => op.kind === 'same').map((op) => op.line)
    expect(unchanged.length).toBe(4)
  })
})
