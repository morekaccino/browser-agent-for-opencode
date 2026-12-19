// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  cleanUserText,
  countRevertedUserMessages,
  filterVisibleMessages,
  formatElapsed,
  isBuiltinCommand,
  mapInboxItems,
  mergeCommands,
  reasoningHeading,
  restoreAttachments,
} from '../../entrypoints/sidepanel/chat/session-helpers'

describe('session helpers', () => {
  it('maps pending user and compaction inbox items and hides synthetic context', () => {
    const items = mapInboxItems([
      {
        id: 'in1',
        type: 'user',
        delivery: 'queue',
        time: { created: 10 },
        payload: {
          text: 'first',
          files: [{ mime: 'image/png', name: 'shot.png', source: { type: 'uri', uri: 'data:image/png;base64,AAAA' } }],
        },
      },
      { id: 'in2', type: 'synthetic', delivery: 'steer', time: { created: 11 }, payload: { text: 'context' } },
      { id: 'in3', type: 'compaction', delivery: 'steer', time: { created: 12 }, payload: {} },
      {
        id: 'in4',
        type: 'user',
        delivery: 'steer',
        time: { created: 13 },
        payload: { text: '<browser-context>old</browser-context>\n\nsecond' },
      },
    ])
    expect(items.map((item) => [item.id, item.type, item.delivery])).toEqual([
      ['in1', 'user', 'queue'],
      ['in3', 'compaction', 'steer'],
      ['in4', 'user', 'steer'],
    ])
    expect(items[0]?.text).toBe('first')
    expect(items[0]?.files).toEqual(['shot.png'])
    expect(items[0]?.restoreFiles[0]?.dataUrl).toBe('data:image/png;base64,AAAA')
    expect(items[2]?.text).toBe('second')
  })

  it('rebuilds inline and uri attachments for composer editing', () => {
    const files = restoreAttachments([
      { mime: 'text/plain', name: 'notes.txt', data: 'aGVsbG8=', source: { type: 'inline' } },
      { mime: 'image/png', name: 'page.png', source: { type: 'uri', uri: 'data:image/png;base64,AAAA' } },
      { mime: 'application/pdf', name: 'local.pdf', source: { type: 'uri', uri: 'file:///tmp/local.pdf' } },
    ])
    expect(files).toHaveLength(2)
    expect(files[0]).toMatchObject({ filename: 'notes.txt', mime: 'text/plain', dataUrl: 'data:text/plain;base64,aGVsbG8=' })
    expect(files[1]).toMatchObject({ filename: 'page.png', dataUrl: 'data:image/png;base64,AAAA' })
    expect(files[0]?.size).toBeGreaterThan(0)
  })

  it('strips only the browser-context fallback block', () => {
    expect(cleanUserText('<browser-context>\nfoo\n</browser-context>\n\nhello')).toBe('hello')
    expect(cleanUserText('  hello  ')).toBe('hello')
    expect(cleanUserText(undefined)).toBe('')
  })

  it('filters visible messages and counts reverted user messages at the boundary', () => {
    const messages = [
      { id: 'm1', role: 'user' },
      { id: 'm2', role: 'assistant' },
      { id: 'm3', role: 'user' },
      { id: 'm4', role: 'assistant' },
    ]
    expect(filterVisibleMessages(messages, undefined)).toEqual(messages)
    expect(filterVisibleMessages(messages, 'm3').map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(filterVisibleMessages(messages, 'missing')).toEqual(messages)
    expect(countRevertedUserMessages(messages, 'm3')).toBe(1)
    expect(countRevertedUserMessages(messages, 'm1')).toBe(2)
    expect(countRevertedUserMessages(messages, null)).toBe(0)
  })

  it('formats opencode-style elapsed durations and thought headings', () => {
    expect(formatElapsed(400)).toBe('0s')
    expect(formatElapsed(4_000)).toBe('4s')
    expect(formatElapsed(65_000)).toBe('1m 5s')
    expect(formatElapsed(3_720_000)).toBe('1h 2m')
    expect(reasoningHeading('\n## **Plan** the fix\nmore')).toBe('Plan the fix')
    expect(reasoningHeading('x'.repeat(90))).toHaveLength(72)
    expect(reasoningHeading('')).toBe('')
  })

  it('merges built-in commands with server commands, letting server commands override', () => {
    expect(isBuiltinCommand('undo')).toBe(true)
    expect(isBuiltinCommand('custom')).toBe(false)
    const merged = mergeCommands([{ name: 'compact', description: 'custom compact' }, { name: 'review', description: 'review diffs' }])
    expect(merged.find((command) => command.name === 'compact')?.description).toBe('custom compact')
    expect(merged.find((command) => command.name === 'review')?.description).toBe('review diffs')
    expect(merged.some((command) => command.name === 'undo')).toBe(true)
  })
})
