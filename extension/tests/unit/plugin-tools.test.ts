// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeTools, handleProducerToolCall } from '../../../plugin/browser-bridge'

describe('producer tool-call protocol (MCP bridge path)', () => {
  it('runs a registered tool and replies with content or a clear error', async () => {
    const sent: any[] = []
    const socket = { send: (text: string) => sent.push(JSON.parse(text)) }
    const tools = new Map<string, any>([
      ['browser_tabs', { execute: async (args: any, context: any) => ({ content: `tabs ${args.action} for ${context.sessionID}` }) }],
      ['browser_fail', { execute: async () => { throw new Error('kaboom') } }],
    ])
    await handleProducerToolCall(socket, { id: 'm1', name: 'browser_tabs', arguments: { action: 'list' }, sessionID: 'mcp-session-1' }, tools)
    expect(sent[0]).toEqual({ type: 'tool-response', id: 'm1', ok: true, result: { content: 'tabs list for mcp-session-1' } })
    await handleProducerToolCall(socket, { id: 'm2', name: 'browser_fail', arguments: {} }, tools)
    expect(sent[1]).toEqual({ type: 'tool-response', id: 'm2', ok: false, error: 'kaboom' })
    await handleProducerToolCall(socket, { id: 'm3', name: 'nope', arguments: {} }, tools)
    expect(sent[2].error).toBe('unknown tool: nope')
    await handleProducerToolCall(socket, { id: 'm4', name: 'browser_tabs', arguments: {} }, null)
    expect(sent[3].error).toMatch(/not ready yet/)
  })
})

function setup(options: { toolResult?: unknown; sessionDir?: string } = {}) {
  const dir = options.sessionDir ?? mkdtempSync(join(tmpdir(), 'ocb-plugin-test-'))
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const call = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    return options.toolResult ?? 'ok'
  }
  const ctx = {
    location: { directory: dir },
    session: { get: async ({ sessionID }: { sessionID: string }) => ({ location: { directory: sessionID === 's1' ? dir : dir } }) },
  }
  const tools = makeTools(ctx, call as any)
  const find = (name: string) => {
    const tool = tools.find((entry: any) => entry.name === name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool
  }
  return { dir, calls, find, tools, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const context = { sessionID: 's1', signal: undefined }

describe('plugin tool definitions', () => {
  it('registers 24 tools with unique names and strict objects', () => {
    const { tools, cleanup } = setup()
    try {
      expect(tools.map((tool: any) => tool.name)).toEqual([
        'browser_tabs', 'browser_snapshot', 'browser_navigate', 'browser_click', 'browser_type', 'browser_press',
        'browser_scroll', 'browser_select', 'browser_hover', 'browser_wait_for', 'browser_upload', 'browser_downloads',
        'browser_console', 'browser_screenshot', 'browser_find', 'browser_js', 'browser_network', 'browser_drag',
        'browser_storage', 'browser_pdf', 'browser_device', 'workflow_list', 'workflow_create', 'workflow_update',
      ])
      for (const tool of tools as any[]) {
        expect(tool.input.type).toBe('object')
        expect(tool.input.additionalProperties).toBe(false)
      }
    } finally {
      cleanup()
    }
  })

  it('exposes the new schema parameters', () => {
    const { find, cleanup } = setup()
    try {
      expect(find('browser_tabs').input.properties.action.enum).toContain('release')
      expect(find('browser_snapshot').input.properties.mode.enum).toEqual(['full', 'roles', 'diff'])
      expect(find('browser_click').input.properties.modifiers.items.enum).toEqual(['Alt', 'Control', 'Meta', 'Shift'])
      expect(find('browser_click').input.properties.dialog_policy.enum).toEqual(['accept', 'dismiss'])
      expect(find('browser_press').input.properties.modifiers.type).toBe('array')
      expect(find('browser_press').input.properties.dialog_text.type).toBe('string')
      expect(find('browser_screenshot').input.properties.annotate.type).toBe('boolean')
      expect(find('browser_network').input.required).toEqual(['action'])
      expect(find('browser_storage').input.properties.action.enum).toContain('clear_cookies')
      expect(find('browser_device').input.required).toEqual(['action'])
      expect(find('browser_js').input.properties.helper.type).toBe('string')
      expect(find('browser_drag').input.properties.to_ref.type).toBe('string')
    } finally {
      cleanup()
    }
  })
})

describe('browser_js', () => {
  it('runs inline code and passes args', async () => {
    const { find, calls, cleanup } = setup({ toolResult: '3' })
    try {
      const result = await find('browser_js').execute({ code: 'return args.n + 1', args: { n: 2 } }, context)
      expect(result.content).toBe('3')
      expect(calls[0]?.method).toBe('js')
      expect(calls[0]?.params.code).toBe('const args = {"n":2};\nreturn args.n + 1')
    } finally {
      cleanup()
    }
  })

  it('loads saved helpers from .opencode/browser-helpers and lists missing ones', async () => {
    const { find, calls, dir, cleanup } = setup()
    try {
      mkdirSync(join(dir, '.opencode', 'browser-helpers'), { recursive: true })
      writeFileSync(join(dir, '.opencode', 'browser-helpers', 'extract_prices.js'), 'return args.multiplier * 2')
      const ok = await find('browser_js').execute({ helper: 'extract_prices.js', args: { multiplier: 21 } }, context)
      expect(ok.content).toBe('ok')
      expect(calls[0]?.params.code).toBe('const args = {"multiplier":21};\nreturn args.multiplier * 2')
      expect(calls[0]?.params.helper).toBeUndefined()

      await expect(find('browser_js').execute({ helper: 'missing_helper' }, context)).rejects.toThrow(
        /not found.*Available helpers: extract_prices/,
      )
      await expect(find('browser_js').execute({ helper: '../evil' }, context)).rejects.toThrow(/file name/)
      await expect(find('browser_js').execute({}, context)).rejects.toThrow(/needs code or helper/)
      await expect(find('browser_js').execute({ code: '1', helper: 'extract_prices' }, context)).rejects.toThrow(/either code or helper/)
    } finally {
      cleanup()
    }
  })
})

describe('file outputs', () => {
  it('saves annotated screenshots and includes the annotation summary', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d', 'hex').toString('base64')
    const { find, calls, dir, cleanup } = setup({
      toolResult: {
        base64: png,
        mime: 'image/png',
        tab: { id: 7, title: 'Demo', url: 'https://demo.test' },
        annotation: 'annotated 1 interactive element(s) with their refs: e1: button "Save"',
      },
    })
    try {
      const result = await find('browser_screenshot').execute({ annotate: true }, context)
      expect(calls[0]?.params.annotate).toBe(true)
      expect(result.content).toContain('Screenshot saved:')
      expect(result.content).toContain(join(dir, '.opencode-screenshots'))
      expect(result.content).toContain('annotated 1 interactive element')
      const path = /Screenshot saved: (.+\.png)/.exec(result.content)?.[1]
      expect(path).toBeTruthy()
      expect(readFileSync(path!).subarray(0, 4).toString('hex')).toBe('89504e47')
    } finally {
      cleanup()
    }
  })

  it('saves PDFs into .opencode-exports', async () => {
    const pdf = Buffer.from('%PDF-1.4 test pdf').toString('base64')
    const { find, dir, cleanup } = setup({
      toolResult: { base64: pdf, mime: 'application/pdf', tab: { id: 3, title: 'Report', url: 'https://demo.test/r' } },
    })
    try {
      const result = await find('browser_pdf').execute({ landscape: true, scale: 1.2 }, context)
      expect(result.content).toContain('PDF saved:')
      const path = /PDF saved: (.+\.pdf)/.exec(result.content)?.[1]
      expect(path).toBeTruthy()
      expect(path).toContain(join(dir, '.opencode-exports'))
      expect(readFileSync(path!, 'utf8')).toBe('%PDF-1.4 test pdf')
    } finally {
      cleanup()
    }
  })
})

describe('validation and routing', () => {
  it('validates browser_network, browser_find, browser_storage and browser_device', async () => {
    const { find, calls, cleanup } = setup({ toolResult: 'body #1' })
    try {
      await expect(find('browser_network').execute({ action: 'nope' }, context)).rejects.toThrow(/list, body or clear/)
      await expect(find('browser_network').execute({ action: 'body' }, context)).rejects.toThrow(/needs id/)
      await expect(find('browser_find').execute({}, context)).rejects.toThrow(/query, role, or both/)
      await expect(find('browser_find').execute({ query: 'x' }, context)).resolves.toEqual({ content: 'body #1' })
      expect(calls[0]?.method).toBe('find')
      await find('browser_storage').execute({ action: 'cookies', include_values: true }, context)
      expect(calls[1]?.method).toBe('storage')
      expect(calls[1]?.params.include_values).toBe(true)
      await find('browser_device').execute({ action: 'set', width: 390, height: 844, mobile: true }, context)
      expect(calls[2]?.method).toBe('device')
    } finally {
      cleanup()
    }
  })

  it('forwards action arguments unchanged', async () => {
    const { find, calls, cleanup } = setup({ toolResult: 'done' })
    try {
      await find('browser_click').execute({ ref: 'e1', modifiers: ['Control'], dialog_policy: 'accept', dialog_text: 'yes' }, context)
      expect(calls[0]).toMatchObject({
        method: 'click',
        params: { ref: 'e1', modifiers: ['Control'], dialog_policy: 'accept', dialog_text: 'yes' },
      })
      await find('browser_press').execute({ key: 'Control+A', modifiers: ['Shift'] }, context)
      expect(calls[1]).toMatchObject({ method: 'press', params: { key: 'Control+A', modifiers: ['Shift'] } })
      await find('browser_drag').execute({ from_ref: 'e1', to_selector: '#zone' }, context)
      expect(calls[2]).toMatchObject({ method: 'drag', params: { from_ref: 'e1', to_selector: '#zone' } })
    } finally {
      cleanup()
    }
  })
})
