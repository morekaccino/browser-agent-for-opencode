/**
 * Shared Runtime.evaluate helpers for browser_js / console.exec.
 * Source level code is always sent to Chrome through Runtime.evaluate; this
 * module only shapes the expression text and the returned value.
 */

export interface EvalResult {
  text: string
  isError: boolean
}

export type RawEvaluate = (expression: string, replMode: boolean) => Promise<any>

const WRAP_RETRY = /Illegal return statement|Cannot use import|Unexpected token 'export'|import statement/i

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n… (output truncated at ${maxChars} characters)`
}

export function formatEvaluateResponse(response: any, maxChars = 20000): EvalResult {
  if (response?.exceptionDetails) {
    const details = response.exceptionDetails
    const description = details.exception?.description ?? details.text ?? 'evaluation error'
    return { text: clip(String(description), Math.min(maxChars, 12000)), isError: true }
  }
  const result = response?.result
  if (!result) return { text: 'undefined', isError: false }
  try {
    if ('value' in result && result.value !== undefined) {
      const value = result.value
      if (typeof value === 'string') return { text: clip(value, maxChars), isError: false }
      if (value === null) return { text: 'null', isError: false }
      if (typeof value === 'object') {
        const json = JSON.stringify(value, null, 2)
        return { text: clip(json ?? String(value), maxChars), isError: false }
      }
      return { text: String(value), isError: false }
    }
    if (result.type === 'undefined') return { text: 'undefined', isError: false }
    if (result.unserializableValue != null) return { text: String(result.unserializableValue), isError: false }
    return { text: clip(String(result.description ?? result.type ?? 'undefined'), maxChars), isError: false }
  } catch {
    return { text: clip(String(result.description ?? 'undefined'), maxChars), isError: false }
  }
}

/**
 * Evaluates a JavaScript expression. When the code uses top-level `await`,
 * `return`, `import()`-style module syntax or re-declares a top-level binding,
 * it retries as the body of an async function so both styles work:
 *   document.title
 *   const rows = [...document.querySelectorAll('a')]; return rows.map(a => a.href)
 */
export async function evaluateSmart(raw: RawEvaluate, code: string, maxChars = 20000): Promise<EvalResult> {
  // replMode supports top-level await and redeclarations while still returning
  // the completion value of the last statement (Chrome DevTools console rules).
  let response = await raw(code, true)
  if (response?.exceptionDetails) {
    const details = response.exceptionDetails
    const description = String(details.exception?.description ?? details.text ?? '')
    const isSyntax = details.exception?.className === 'SyntaxError' || /^SyntaxError\b/.test(description)
    if (isSyntax && WRAP_RETRY.test(description)) {
      // `return` at the top level (and module syntax) still needs a function body.
      response = await raw(`(async () => { ${code}\n })()`, false)
    }
  }
  return formatEvaluateResponse(response, maxChars)
}
