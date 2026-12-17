/** Line diff used by browser_snapshot mode="diff". Pure; safe to unit test. */

export type DiffOp = { kind: 'same' | 'add' | 'remove'; line: string }

const MAX_CELLS = 25_000_000

export function diffLines(prevText: string, nextText: string): DiffOp[] {
  const a = prevText ? prevText.split('\n') : []
  const b = nextText ? nextText.split('\n') : []

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }

  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const ops: DiffOp[] = []
  for (let i = 0; i < start; i++) ops.push({ kind: 'same', line: a[i] as string })

  const n = midA.length
  const m = midB.length
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > MAX_CELLS) {
    for (const line of midA) ops.push({ kind: 'remove', line })
    for (const line of midB) ops.push({ kind: 'add', line })
  } else {
    const width = m + 1
    const table = new Uint32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i--) {
      const ai = midA[i] as string
      for (let j = m - 1; j >= 0; j--) {
        if (ai === midB[j]) {
          table[i * width + j] = (table[(i + 1) * width + j + 1] as number) + 1
        } else {
          const down = table[(i + 1) * width + j] as number
          const right = table[i * width + j + 1] as number
          table[i * width + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      const ai = midA[i] as string
      const bj = midB[j] as string
      if (ai === bj) {
        ops.push({ kind: 'same', line: ai })
        i++
        j++
      } else {
        const down = table[(i + 1) * width + j] as number
        const right = table[i * width + j + 1] as number
        if (down >= right) {
          ops.push({ kind: 'remove', line: ai })
          i++
        } else {
          ops.push({ kind: 'add', line: bj })
          j++
        }
      }
    }
    while (i < n) ops.push({ kind: 'remove', line: midA[i++] as string })
    while (j < m) ops.push({ kind: 'add', line: midB[j++] as string })
  }

  for (let i = endA; i < a.length; i++) ops.push({ kind: 'same', line: a[i] as string })
  return ops
}

export interface SnapshotDiffSummary {
  text: string
  added: number
  removed: number
  unchanged: number
  truncated: boolean
}

export function formatSnapshotDiff(prevText: string, nextText: string, maxChangeLines = 400): SnapshotDiffSummary {
  const ops = diffLines(prevText, nextText)
  let added = 0
  let removed = 0
  let unchanged = 0
  for (const op of ops) {
    if (op.kind === 'add') added++
    else if (op.kind === 'remove') removed++
    else unchanged++
  }
  if (added === 0 && removed === 0) {
    return {
      text: `[diff: no changes — ${unchanged} lines unchanged]`,
      added: 0,
      removed: 0,
      unchanged,
      truncated: false,
    }
  }
  const lines: string[] = []
  let truncated = false
  for (const op of ops) {
    if (op.kind === 'same') continue
    if (lines.length >= maxChangeLines) {
      truncated = true
      break
    }
    lines.push(`${op.kind === 'add' ? '+' : '-'} ${op.line}`)
  }
  if (truncated) lines.push(`… (diff truncated at ${maxChangeLines} changed lines — use mode="full" to see everything)`)
  return {
    text: [`[diff: +${added} added, -${removed} removed, ${unchanged} unchanged]`, ...lines].join('\n'),
    added,
    removed,
    unchanged,
    truncated,
  }
}
