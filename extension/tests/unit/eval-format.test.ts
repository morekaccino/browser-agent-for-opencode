import { describe, expect, it } from 'vitest'
import { evaluateSmart, formatEvaluateResponse } from '../../lib/eval-format'

describe('formatEvaluateResponse', () => {
  it('formats primitives and objects', () => {
    expect(formatEvaluateResponse({ result: { value: 'hello' } })).toEqual({ text: 'hello', isError: false })
    expect(formatEvaluateResponse({ result: { value: 42 } })).toEqual({ text: '42', isError: false })
    expect(formatEvaluateResponse({ result: { value: null } })).toEqual({ text: 'null', isError: false })
    expect(formatEvaluateResponse({ result: { value: { a: 1 } } }).text).toBe('{\n  "a": 1\n}')
    expect(formatEvaluateResponse({ result: { type: 'undefined' } })).toEqual({ text: 'undefined', isError: false })
    expect(formatEvaluateResponse({ result: { unserializableValue: 'NaN' } })).toEqual({ text: 'NaN', isError: false })
  })

  it('reports exceptions and truncates long values', () => {
    const error = formatEvaluateResponse({ exceptionDetails: { exception: { description: 'TypeError: boom' } } })
    expect(error.isError).toBe(true)
    expect(error.text).toContain('TypeError: boom')
    const long = formatEvaluateResponse({ result: { value: 'x'.repeat(200) } }, 50)
    expect(long.text.length).toBeLessThan(120)
    expect(long.text).toContain('truncated')
  })
})

describe('evaluateSmart', () => {
  it('uses replMode first so top-level await and completion values work', async () => {
    const calls: Array<{ expression: string; replMode: boolean }> = []
    const raw = async (expression: string, replMode: boolean) => {
      calls.push({ expression, replMode })
      if (replMode) return { result: { value: 'later' } }
      return { result: { value: 'wrapped-ok' } }
    }
    const result = await evaluateSmart(raw, 'await new Promise((r) => setTimeout(() => r("later"), 10))')
    expect(result).toEqual({ text: 'later', isError: false })
    expect(calls).toEqual([{ expression: 'await new Promise((r) => setTimeout(() => r("later"), 10))', replMode: true }])
  })

  it('retries top-level return inside an async wrapper', async () => {
    const calls: string[] = []
    const raw = async (expression: string, replMode: boolean) => {
      calls.push(replMode ? 'repl' : expression)
      if (expression.includes('async () =>')) return { result: { value: 'wrapped-ok' } }
      return {
        exceptionDetails: {
          exception: { className: 'SyntaxError', description: 'SyntaxError: Illegal return statement' },
        },
      }
    }
    const result = await evaluateSmart(raw, 'const x = 1; return x')
    expect(result).toEqual({ text: 'wrapped-ok', isError: false })
    expect(calls[0]).toBe('repl')
    expect(calls[1]).toContain('const x = 1; return x')
  })

  it('does not retry ordinary runtime errors or real syntax errors', async () => {
    let calls = 0
    const runtimeError = async () => {
      calls++
      return { exceptionDetails: { exception: { className: 'Error', description: 'ReferenceError: nope is not defined' } } }
    }
    const first = await evaluateSmart(runtimeError, 'nope')
    expect(first.isError).toBe(true)
    expect(calls).toBe(1)

    calls = 0
    const syntaxError = async () => {
      calls++
      return { exceptionDetails: { exception: { className: 'SyntaxError', description: 'SyntaxError: Unexpected token' } } }
    }
    const second = await evaluateSmart(syntaxError, 'function (')
    expect(second.isError).toBe(true)
    expect(calls).toBe(1)
  })
})
