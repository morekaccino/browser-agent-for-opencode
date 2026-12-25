import { describe, expect, it } from 'vitest'
import { runStatusLabel } from '../../lib/workflows/labels'

describe('workflow run labels', () => {
  it('separates missed runs from runs skipped because the previous one was active', () => {
    expect(runStatusLabel('skipped', 'missed — Chrome was not running at the scheduled time')).toBe('Missed')
    expect(runStatusLabel('skipped', 'skipped — the previous run is still active')).toBe('Skipped')
    expect(runStatusLabel('skipped')).toBe('Skipped')
  })

  it('keeps the opencode status vocabulary', () => {
    expect(runStatusLabel('queued')).toBe('Queued')
    expect(runStatusLabel('running')).toBe('Running')
    expect(runStatusLabel('waiting')).toBe('Needs approval')
    expect(runStatusLabel('succeeded')).toBe('Completed')
    expect(runStatusLabel('failed')).toBe('Failed')
    expect(runStatusLabel('cancelled')).toBe('Stopped')
  })
})
