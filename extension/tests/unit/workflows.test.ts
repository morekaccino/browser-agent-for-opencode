// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  interface StoredAlarm {
    name: string
    when?: number
    periodInMinutes?: number
  }
  interface StoredItem {
    key: string
    getValue: () => Promise<unknown>
    setValue: (value: unknown) => Promise<void>
    watch: (cb: (value: unknown) => void) => () => void
  }

  const state = {
    values: new Map<string, unknown>(),
    items: new Map<string, StoredItem>(),
    alarms: new Map<string, StoredAlarm>(),
    alarmListeners: [] as Array<(alarm: { name: string }) => void>,
    notifications: [] as Array<{ id: string; title: string; message: string }>,
    prompted: [] as Array<{ sessionId: string; body: Record<string, unknown> }>,
    messages: [] as unknown[],
    sessions: {} as Record<string, { type: string }>,
    healthy: true,
    sessionCounter: 0,
  }

  function item(key: string, fallback: unknown): StoredItem {
    const cached = state.items.get(key)
    if (cached) return cached
    const watchers = new Set<(value: unknown) => void>()
    const created: StoredItem = {
      key,
      async getValue() {
        return state.values.has(key) ? state.values.get(key) : fallback
      },
      async setValue(value) {
        state.values.set(key, value)
        for (const cb of watchers) cb(value)
      },
      watch(cb) {
        watchers.add(cb)
        return () => watchers.delete(cb)
      },
    }
    state.items.set(key, created)
    return created
  }

  const opencode = {
    health: vi.fn(async () => state.healthy),
    createSession: vi.fn(async () => ({ id: `sess-${++state.sessionCounter}` })),
    promptAsync: vi.fn(async (sessionId: string, body: Record<string, unknown>) => {
      state.prompted.push({ sessionId, body })
    }),
    abortSession: vi.fn(async () => {}),
    assistantErrorMessage: (error: { message?: string; name?: string } | undefined) =>
      error ? (error.message ?? error.name ?? 'assistant error') : null,
    cancelForm: vi.fn(async () => {}),
    listForms: vi.fn(async () => []),
    listPermissions: vi.fn(async () => []),
    replyPermission: vi.fn(async () => {}),
    sessionMessages: vi.fn(async () => state.messages),
    sessionStatuses: vi.fn(async () => {
      const statuses: Record<string, { type: string }> = {}
      for (let i = 1; i <= state.sessionCounter; i++) statuses[`sess-${i}`] = { type: 'busy' }
      return { ...statuses, ...state.sessions }
    }),
  }

  const browser = {
    alarms: {
      create: vi.fn(async (name: string, info: { when?: number; periodInMinutes?: number }) => {
        state.alarms.set(name, { name, ...info })
      }),
      clear: vi.fn(async (name: string) => {
        state.alarms.delete(name)
        return true
      }),
      onAlarm: {
        addListener: vi.fn((fn: (alarm: { name: string }) => void) => state.alarmListeners.push(fn)),
      },
    },
    runtime: {
      getURL: (path: string) => `chrome-extension://test${path}`,
      onStartup: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
    },
    notifications: {
      create: vi.fn(async (id: string, options: { title: string; message: string }) => {
        state.notifications.push({ id, title: options.title, message: options.message })
      }),
      onClicked: { addListener: vi.fn() },
    },
    action: {
      setBadgeText: vi.fn(async () => {}),
      setBadgeBackgroundColor: vi.fn(async () => {}),
    },
    windows: { getLastFocused: vi.fn(async () => ({ id: 1 })) },
    sidePanel: { open: vi.fn(async () => {}) },
  }

  function reset(): void {
    state.values.clear()
    state.items.clear()
    state.alarms.clear()
    state.alarmListeners = []
    state.notifications = []
    state.prompted = []
    state.messages = []
    state.sessions = {}
    state.healthy = true
    state.sessionCounter = 0
    vi.clearAllMocks()
  }

  return { state, item, opencode, browser, reset }
})

vi.mock('wxt/utils/storage', () => ({
  storage: {
    defineItem: (key: string, options?: { fallback?: unknown }) => h.item(key, options?.fallback),
  },
}))
vi.mock('wxt/browser', () => ({ browser: h.browser }))
vi.mock('../../lib/workflows/opencode', () => h.opencode)
vi.mock('../../lib/automation-windows', () => ({ closeAutomationWindow: vi.fn(async () => {}) }))
vi.mock('../../lib/settings', () => ({
  settings: {
    opencodeUrl: h.item('local:opencodeUrl', 'http://localhost:4096'),
    lastModel: h.item('local:lastModel', null),
    lastAgent: h.item('local:lastAgent', 'build'),
  },
  bridgeStatusItem: h.item('local:bridgeStatus', { state: 'connected' }),
}))

type Runner = typeof import('../../lib/workflows/runner')
type Api = typeof import('../../lib/workflows/api')
type Store = typeof import('../../lib/workflows/store')

async function load(): Promise<{ runner: Runner; api: Api; store: Store }> {
  vi.resetModules()
  const [runner, api, store] = await Promise.all([
    import('../../lib/workflows/runner'),
    import('../../lib/workflows/api'),
    import('../../lib/workflows/store'),
  ])
  return { runner, api, store }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 300; i++) await Promise.resolve()
}

async function fireAlarm(name: string): Promise<void> {
  for (const listener of h.state.alarmListeners) listener({ name })
  await settle()
}

async function createWorkflow(api: Api, overrides: Record<string, unknown> = {}) {
  return (await api.handleWorkflowRequest('workflows.create', {
    input: {
      name: 'Daily check',
      prompt: 'Check the dashboard.',
      schedule: { kind: 'daily', time: '09:00' },
      timezone: 'UTC',
      ...overrides,
    },
  })) as { id: string; nextRunAt: number | null; enabled: boolean }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-25T08:59:00.000Z'))
  h.reset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('workflow scheduling', () => {
  it('fires a due workflow, records the run, finalizes it, and schedules the next occurrence', async () => {
    const { runner, api, store } = await load()
    runner.initWorkflowRunner()
    await settle()

    const workflow = await createWorkflow(api)
    await settle()
    expect(workflow.nextRunAt).toBe(Date.parse('2026-12-25T09:00:00.000Z'))
    expect(h.state.alarms.get('workflow-run')?.when).toBe(Date.parse('2026-12-25T09:00:00.000Z'))
    expect(h.state.alarms.get('workflow-heartbeat')?.periodInMinutes).toBe(1)

    vi.setSystemTime(new Date('2026-12-25T09:00:00.000Z'))
    await fireAlarm('workflow-run')

    expect(h.state.prompted).toHaveLength(1)
    expect(h.state.prompted[0]?.body).toMatchObject({
      parts: [{ type: 'text', text: 'Check the dashboard.' }],
    })
    expect(String(h.state.prompted[0]?.body.system)).toContain('read-only workflow')

    let runs = await store.readRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: 'running',
      sessionId: 'sess-1',
      scheduledFor: Date.parse('2026-12-25T09:00:00.000Z'),
    })

    let workflows = await store.readWorkflows()
    expect(workflows[0]?.nextRunAt).toBe(Date.parse('2026-12-26T09:00:00.000Z'))
    expect(h.state.alarms.get('workflow-run')?.when).toBe(Date.parse('2026-12-26T09:00:00.000Z'))
    expect(h.state.alarms.get('workflow-watch')?.periodInMinutes).toBe(0.5)

    h.state.messages = [
      {
        info: { id: 'm1', role: 'assistant', cost: 0.01, tokens: { input: 1, output: 2 } },
        parts: [{ type: 'text', text: 'All good.' }],
      },
    ]
    runner.notifyAgentIdle('sess-1')
    await settle()

    runs = await store.readRuns()
    expect(runs[0]).toMatchObject({ status: 'succeeded', summary: 'All good.' })
    expect(h.state.notifications.map((entry) => entry.title)).toContain('Workflow finished: Daily check')
    expect(h.state.alarms.has('workflow-watch')).toBe(false)
    workflows = await store.readWorkflows()
    expect(workflows[0]?.nextRunAt).toBe(Date.parse('2026-12-26T09:00:00.000Z'))
  })

  it('runs a workflow when the alarm arrives late while Chrome stayed open', async () => {
    const { runner, api, store } = await load()
    runner.initWorkflowRunner()
    await settle()
    await createWorkflow(api)
    await settle()

    vi.setSystemTime(new Date('2026-12-25T09:20:00.000Z'))
    await fireAlarm('workflow-run')

    expect(h.state.prompted).toHaveLength(1)
    const runs = await store.readRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]?.status).toBe('running')
    expect(runs[0]?.error).toBeUndefined()
    expect(runs.some((run) => run.error?.startsWith('missed'))).toBe(false)
    const workflows = await store.readWorkflows()
    expect(workflows[0]?.nextRunAt).toBe(Date.parse('2026-12-26T09:00:00.000Z'))
  })

  it('records and notifies a missed run when Chrome was closed at the scheduled time', async () => {
    const first = await load()
    first.runner.initWorkflowRunner()
    await settle()
    await createWorkflow(first.api)
    await settle()

    // Closing Chrome clears storage.session, so the boot marker is gone.
    h.state.values.delete('session:workflowBoot')
    h.state.values.delete('local:workflowSessionPolicies')
    vi.setSystemTime(new Date('2026-12-25T09:30:00.000Z'))

    const second = await load()
    second.runner.initWorkflowRunner()
    await settle()

    expect(h.state.prompted).toHaveLength(0)
    const runs = await second.store.readRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: 'skipped',
      scheduledFor: Date.parse('2026-12-25T09:00:00.000Z'),
    })
    expect(runs[0]?.error).toBe('missed — Chrome was not running at the scheduled time')

    const workflows = await second.store.readWorkflows()
    expect(workflows[0]?.enabled).toBe(true)
    expect(workflows[0]?.nextRunAt).toBe(Date.parse('2026-12-26T09:00:00.000Z'))
    expect(h.state.alarms.get('workflow-run')?.when).toBe(Date.parse('2026-12-26T09:00:00.000Z'))

    const missed = h.state.notifications.find((entry) => entry.title === 'Workflow missed: Daily check')
    expect(missed?.message).toContain('Due')
    expect(missed?.message).toContain('Chrome was not running at the scheduled time')
  })

  it('skips and notifies when the previous run of the same workflow is still active', async () => {
    const { runner, api, store } = await load()
    runner.initWorkflowRunner()
    await settle()
    await createWorkflow(api, { schedule: { kind: 'minutes', every: 1 } })
    await settle()

    vi.setSystemTime(new Date('2026-12-25T09:00:00.000Z'))
    await fireAlarm('workflow-run')
    h.state.sessions = { 'sess-1': { type: 'busy' } }
    await settle()

    vi.setSystemTime(new Date('2026-12-25T09:01:00.000Z'))
    await fireAlarm('workflow-run')
    vi.setSystemTime(new Date('2026-12-25T09:02:00.000Z'))
    await fireAlarm('workflow-run')

    const runs = await store.readRuns()
    const skipped = runs.filter((run) => run.status === 'skipped')
    expect(skipped).toHaveLength(2)
    expect(skipped[0]?.error).toBe('skipped — the previous run is still active')
    const skippedNotices = h.state.notifications.filter((entry) => entry.title === 'Workflow skipped: Daily check')
    expect(skippedNotices).toHaveLength(1)
    expect(h.state.notifications.map((entry) => entry.title)).not.toContain('Workflow missed: Daily check')
  })

  it('keeps the retry window for a queued run until it reaches the front of the queue', async () => {
    const { runner, api, store } = await load()
    runner.initWorkflowRunner()
    await settle()

    const blocking = await createWorkflow(api, {
      name: 'Long run',
      enabled: false,
      timeoutMinutes: 180,
      schedule: { kind: 'once', at: Date.parse('2027-01-01T10:00:00.000Z') },
    })
    await createWorkflow(api, {
      name: 'Once run',
      schedule: { kind: 'once', at: Date.parse('2026-12-25T10:05:00.000Z') },
    })
    await settle()

    // A manual run occupies the queue for more than the 10-minute start window.
    await api.handleWorkflowRequest('workflows.run', { id: blocking.id })
    await settle()

    vi.setSystemTime(new Date('2026-12-25T10:05:00.000Z'))
    await fireAlarm('workflow-run')
    let runs = await store.readRuns()
    const queued = runs.find((run) => run.workflowName === 'Once run')
    expect(queued?.status).toBe('queued')
    expect(h.state.prompted).toHaveLength(1)

    // More than 10 minutes pass before the blocking run finishes.
    h.state.sessions = { 'sess-1': { type: 'idle' } }
    h.state.messages = [
      { info: { id: 'm1', role: 'assistant' }, parts: [{ type: 'text', text: 'Done.' }] },
    ]
    vi.setSystemTime(new Date('2026-12-25T10:16:00.000Z'))
    await fireAlarm('workflow-run')

    runs = await store.readRuns()
    const onceRun = runs.find((run) => run.workflowName === 'Once run')
    expect(onceRun?.status).toBe('running')
    expect(onceRun?.error).toBeUndefined()
    expect(onceRun?.sessionId).toBe('sess-2')
    expect(h.state.prompted).toHaveLength(2)
  })

  it('fails a queued run after 10 minutes without dependencies and sends a notification', async () => {
    const { runner, api, store } = await load()
    runner.initWorkflowRunner()
    await settle()
    await createWorkflow(api)
    await settle()

    h.state.healthy = false
    vi.setSystemTime(new Date('2026-12-25T09:00:00.000Z'))
    await fireAlarm('workflow-run')

    let runs = await store.readRuns()
    expect(runs[0]?.status).toBe('queued')
    expect(runs[0]?.error).toBe('waiting for the opencode server')
    expect(runs[0]?.retryUntil).toBe(Date.parse('2026-12-25T09:10:00.000Z'))

    vi.setSystemTime(new Date('2026-12-25T09:10:01.000Z'))
    await fireAlarm('workflow-run')

    runs = await store.readRuns()
    expect(runs[0]?.status).toBe('failed')
    expect(runs[0]?.error).toContain('could not start within 10 minutes')
    const failed = h.state.notifications.find((entry) => entry.title === 'Workflow failed: Daily check')
    expect(failed?.message).toContain('opencode server or browser bridge was unavailable')
  })

  it('recovers an enabled workflow with a missing next run and clears alarms when none are enabled', async () => {
    const { runner, api, store } = await load()
    runner.initWorkflowRunner()
    await settle()
    const workflow = await createWorkflow(api)
    await settle()

    const workflows = await store.readWorkflows()
    await store.workflowsItem.setValue(workflows.map((entry) => ({ ...entry, nextRunAt: null })))
    vi.setSystemTime(new Date('2026-12-25T10:00:30.000Z'))
    await fireAlarm('workflow-heartbeat')

    const healed = await store.readWorkflows()
    expect(healed[0]?.enabled).toBe(true)
    expect(healed[0]?.nextRunAt).toBe(Date.parse('2026-12-26T09:00:00.000Z'))
    expect(h.state.alarms.get('workflow-run')?.when).toBe(Date.parse('2026-12-26T09:00:00.000Z'))

    await api.handleWorkflowRequest('workflows.delete', { id: workflow.id })
    await settle()
    expect(h.state.alarms.has('workflow-heartbeat')).toBe(false)
    expect(h.state.alarms.has('workflow-run')).toBe(false)
  })
})
