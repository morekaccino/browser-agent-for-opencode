import type { WorkflowRunStatus } from './types'

export function runStatusLabel(status: WorkflowRunStatus, error?: string): string {
  switch (status) {
    case 'queued':
      return 'Queued'
    case 'running':
      return 'Running'
    case 'waiting':
      return 'Needs approval'
    case 'succeeded':
      return 'Completed'
    case 'failed':
      return 'Failed'
    case 'cancelled':
      return 'Stopped'
    case 'skipped':
      return error?.startsWith('missed') ? 'Missed' : 'Skipped'
    default:
      return 'Unknown'
  }
}
