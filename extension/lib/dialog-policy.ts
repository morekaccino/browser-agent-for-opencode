/** Active dialog policy for the tool call currently running on a tab. */

export interface ActiveDialogPolicy {
  policy: 'dismiss' | 'accept'
  text?: string
}

const active = new Map<number, ActiveDialogPolicy>()

export function setActiveDialogPolicy(tabId: number, policy: 'dismiss' | 'accept', text?: string): void {
  active.set(tabId, { policy, ...(text != null ? { text: String(text) } : {}) })
}

export function getActiveDialogPolicy(tabId: number): ActiveDialogPolicy {
  return active.get(tabId) ?? { policy: 'dismiss' }
}

export function clearActiveDialogPolicy(tabId: number): void {
  active.delete(tabId)
}
