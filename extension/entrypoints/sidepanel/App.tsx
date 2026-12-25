import { useEffect, useState } from 'react'
import { sessionOwnedByOtherWindow } from '../../lib/routing'
import { PRIVACY_VERSION, settings } from '../../lib/settings'
import { callBackground, getWindowId, refreshWindowId } from './rpc'
import { useActiveTab, useBridgeStatus } from './hooks'
import { parseSlashCommand, useOpencode } from './useOpencode'
import { useWorkflows } from './useWorkflows'
import { useLayoutMode } from './design/useLayoutMode'
import { Snackbar, TooltipProvider } from './design/primitives'
import { ChatView } from './chat/ChatView'
import { OnboardingFlow } from './onboarding/OnboardingFlow'
import { SettingsView } from './settings/SettingsView'
import { NavDrawer } from './shell/NavDrawer'
import { NavRail, type Destination } from './shell/NavRail'
import { WorkflowsView } from './workflows/WorkflowsView'
import type { AttachedFile } from './attachments'

/** A hung tab/screenshot call must not stop the user's message from being sent. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export default function App() {
  const { mode } = useLayoutMode()
  const bridge = useBridgeStatus()
  const workflows = useWorkflows()

  const [serverUrl, setServerUrl] = useState('')
  const [auth, setAuth] = useState<{ username: string; password: string } | null>(null)
  const [includeContext, setIncludeContext] = useState(true)
  const [followByWindow, setFollowByWindow] = useState<Record<string, boolean>>({})
  const [consentVersion, setConsentVersion] = useState<number | null>(null)
  const [onboardingComplete, setOnboardingComplete] = useState<boolean | null>(null)
  const [destination, setDestination] = useState<Destination>('chat')
  const [navOpen, setNavOpen] = useState(false)
  const [contextError, setContextError] = useState<string | null>(null)
  const [currentWindowId, setCurrentWindowId] = useState<number | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [url, username, password, includePage, follow, consent, complete] = await Promise.all([
        settings.opencodeUrl.getValue(),
        settings.opencodeUsername.getValue(),
        settings.opencodePassword.getValue(),
        settings.includePageContext.getValue(),
        settings.followAgentByWindow.getValue(),
        settings.privacyConsentVersion.getValue(),
        settings.onboardingComplete.getValue(),
      ])
      if (cancelled) return
      setServerUrl(url)
      setAuth({ username, password })
      setIncludeContext(includePage)
      setFollowByWindow(follow)
      setConsentVersion(consent)
      setOnboardingComplete(complete)
    })()

    const unwatchUrl = settings.opencodeUrl.watch((value) => {
      if (value) setServerUrl(value)
    })
    const unwatchUser = settings.opencodeUsername.watch((value) => {
      setAuth((previous) => ({ username: value ?? '', password: previous?.password ?? '' }))
    })
    const unwatchPassword = settings.opencodePassword.watch((value) => {
      setAuth((previous) => ({ username: previous?.username ?? '', password: value ?? '' }))
    })
    const unwatchContext = settings.includePageContext.watch((value) => setIncludeContext(value ?? true))
    const unwatchFollow = settings.followAgentByWindow.watch((value) => setFollowByWindow(value ?? {}))
    const unwatchConsent = settings.privacyConsentVersion.watch((value) => setConsentVersion(value ?? 0))
    const unwatchOnboarding = settings.onboardingComplete.watch((value) => setOnboardingComplete(value ?? false))

    return () => {
      cancelled = true
      unwatchUrl()
      unwatchUser()
      unwatchPassword()
      unwatchContext()
      unwatchFollow()
      unwatchConsent()
      unwatchOnboarding()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const sync = () => {
      void refreshWindowId().then((id) => {
        if (!cancelled && id != null) setCurrentWindowId(id)
      })
    }
    sync()
    const onFocus = () => sync()
    const onVisibility = () => {
      if (!document.hidden) sync()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  const windowId = currentWindowId
  const tab = useActiveTab(windowId)
  const opencode = useOpencode(serverUrl, auth, windowId)
  const followAgent = windowId != null && followByWindow[String(windowId)] === true

  useEffect(() => {
    if (!contextError) return
    const timer = setTimeout(() => setContextError(null), 7000)
    return () => clearTimeout(timer)
  }, [contextError])

  const reconnect = () => {
    void callBackground('bridge.reconnect').catch((error) => {
      setContextError(error instanceof Error ? error.message : String(error))
    })
  }

  const revealAgentTab = () => {
    void callBackground('agent.reveal', {
      ...(opencode.currentId ? { sessionID: opencode.currentId } : {}),
    }).catch((error) => {
      setContextError(error instanceof Error ? error.message : String(error))
    })
  }

  const setFollow = (value: boolean) => {
    void (async () => {
      const id = (await getWindowId()) ?? windowId
      if (id == null) {
        setContextError('This panel has not found its Chrome window yet. Click inside the panel and try again.')
        return
      }
      setFollowByWindow((previous) => ({ ...previous, [String(id)]: value }))
      const map = await settings.followAgentByWindow.getValue().catch(() => ({}))
      await settings.followAgentByWindow.setValue({ ...map, [String(id)]: value }).catch(() => {})
    })()
  }

  const setPageContext = (value: boolean) => {
    setIncludeContext(value)
    void settings.includePageContext.setValue(value)
  }

  const send = async (
    text: string,
    files: AttachedFile[] = [],
    delivery: 'steer' | 'queue' = 'steer',
  ): Promise<boolean> => {
    setContextError(null)
    // Always resolve the host window for this action; never reuse a cached id
    // after focus may have moved to another Chrome window.
    const targetWindowId = (await getWindowId()) ?? windowId
    if (targetWindowId == null) {
      setContextError('This panel has not found its Chrome window yet. Click inside the panel and try again.')
      return false
    }
    if (targetWindowId !== windowId) setCurrentWindowId(targetWindowId)
    // Checked here too so a blocked send does not snapshot or switch tabs first.
    if (opencode.currentId && (await sessionOwnedByOtherWindow(opencode.currentId, targetWindowId))) {
      setContextError('This session belongs to another Chrome window. Start a session for this window.')
      return false
    }
    const slash = parseSlashCommand(text)
    if (slash && opencode.commands.some((command) => command.name === slash.name)) {
      return opencode.runCommand(text, files, delivery, targetWindowId)
    }

    let system: string | undefined
    let contextFiles: Array<{ mime: string; filename: string; dataUrl: string }> = []
    if (includeContext) {
      let pageBlock = ''
      let tabsBlock = ''
      try {
        const snapshot = await withTimeout(
          callBackground<string>(
            'snapshot',
            {
              include_console: false,
              include_iframes: false,
              ...(tab.id != null ? { tab_id: tab.id } : {}),
            },
            targetWindowId,
          ),
          8000,
        )
        if (snapshot) pageBlock = `<current-page>\n${snapshot}\n</current-page>`
      } catch (error) {
        setContextError(`page context failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        const tabs = await withTimeout(callBackground<string>('tabs.list', {}, targetWindowId), 4000)
        if (tabs && tabs !== '(no tabs)') {
          tabsBlock = `<open-tabs>\n${tabs.length > 4000 ? `${tabs.slice(0, 4000)}…` : tabs}\n</open-tabs>`
        }
      } catch {
        /* tab list unavailable */
      }
      try {
        const activeModel = opencode.models.find(
          (model) => model.value === (opencode.model ? `${opencode.model.providerID}/${opencode.model.modelID}` : ''),
        )
        if (activeModel?.supportsImages) {
          // Viewport capture uses tabs.captureVisibleTab: no debugger banner
          // and no viewport resize.
          const shot = await withTimeout(
            callBackground<{ base64?: string }>(
              'screenshot',
              {
                full_page: false,
                context_only: true,
                ...(tab.id != null ? { tab_id: tab.id } : {}),
              },
              targetWindowId,
            ),
            12000,
          ).catch(() => null)
          if (shot?.base64) {
            contextFiles = [
              {
                mime: 'image/png',
                filename: 'page.png',
                dataUrl: `data:image/png;base64,${shot.base64}`,
              },
            ]
          }
        }
      } catch {
        /* screenshot context is best-effort */
      }
      if (pageBlock || tabsBlock) {
        system = [
          "You are running inside the user's Chrome browser through the opencode browser extension — you can freely interact with their browser on their behalf. The browser_* tools let you navigate, click, drag, press key combos, type, scroll, find elements, inspect fetch/XHR traffic, read and execute JavaScript (browser_js, with reusable helpers in .opencode/browser-helpers/), inspect or clear cookies and local storage, take or annotate screenshots, export PDFs, emulate mobile viewports, open/close/release tabs, upload files, and list downloads. Snapshots can be compact (mode=\"roles\") or incremental (mode=\"diff\"). Use browser_find for targeted lookups. Act directly when asked; when the user wants only a plan — or you are in plan mode — research first and propose steps instead of making changes.",
          pageBlock &&
            `Here is a fresh snapshot of their active tab (element refs may go stale after navigation — take a new browser_snapshot when acting):\n\n${pageBlock}`,
          tabsBlock &&
            `These are the tabs in this Chrome window; pick whichever is relevant (the active tab is usually the right starting point) and pass its tab id to browser_* tools when working on another tab. Other Chrome windows are separate contexts and are not listed here:\n\n${tabsBlock}`,
        ]
          .filter(Boolean)
          .join('\n\n')
      }
    }
    return opencode.send(text, {
      system,
      files: [...files, ...contextFiles],
      delivery,
      windowId: targetWindowId,
    })
  }

  if (consentVersion == null || onboardingComplete == null) {
    return (
      <div className="app-splash" aria-busy="true">
        <img src="/icon/96.png" alt="" />
        <span>Loading…</span>
      </div>
    )
  }

  if (!onboardingComplete || consentVersion < PRIVACY_VERSION) {
    const initialStep =
      consentVersion < PRIVACY_VERSION
        ? consentVersion === 0 && !onboardingComplete
          ? 'welcome'
          : 'privacy'
        : 'connect'
    return (
      <OnboardingFlow
        initialStep={initialStep}
        bridge={bridge}
        serverUrl={serverUrl}
        health={opencode.health}
        includePageContext={includeContext}
        onReconnect={reconnect}
        onComplete={(includePage) => {
          setIncludeContext(includePage)
          setConsentVersion(PRIVACY_VERSION)
          setOnboardingComplete(true)
        }}
      />
    )
  }

  return (
    <TooltipProvider delayDuration={350}>
      <div className={`app-shell mode-${mode}`}>
        {mode !== 'compact' ? (
          <NavRail destination={destination} onChange={setDestination} />
        ) : null}

        <main className="app-main">
          {destination === 'chat' ? (
            <ChatView
              opencode={opencode}
              bridge={bridge}
              tab={tab}
              serverUrl={serverUrl}
              mode={mode}
              onMenu={() => setNavOpen(true)}
              followAgent={followAgent}
              onToggleFollow={() => setFollow(!followAgent)}
              includeContext={includeContext}
              onIncludeContextChange={setPageContext}
              onReveal={revealAgentTab}
              onReconnect={reconnect}
              onSend={send}
            />
          ) : null}

          {destination === 'workflows' ? (
            <WorkflowsView
              mode={mode}
              onMenu={() => setNavOpen(true)}
              workflows={workflows.workflows}
              runs={workflows.runs}
              loaded={workflows.loaded}
              activeRun={workflows.activeRun}
              models={opencode.models}
              agents={opencode.agents}
              onCreate={workflows.create}
              onUpdate={workflows.update}
              onDelete={workflows.remove}
              onRun={workflows.runNow}
              onStop={workflows.stop}
              onOpenSession={(sessionId) => {
                void opencode.selectSession(sessionId)
                setDestination('chat')
              }}
            />
          ) : null}

          {destination === 'settings' ? (
            <SettingsView
              mode={mode}
              onMenu={() => setNavOpen(true)}
              bridge={bridge}
              health={opencode.health}
              includeContext={includeContext}
              followAgent={followAgent}
              onIncludeContextChange={setPageContext}
              onToggleFollow={() => setFollow(!followAgent)}
              onReconnect={reconnect}
              onSaved={(url, username, password) => {
                setServerUrl(url)
                setAuth({ username, password })
              }}
            />
          ) : null}
        </main>

        <NavDrawer
          open={navOpen}
          onOpenChange={setNavOpen}
          destination={destination}
          onChange={setDestination}
          draftCount={workflows.drafts.length}
        />

        {contextError ? (
          <div className="app-snackbar">
            <Snackbar message={contextError} onClose={() => setContextError(null)} />
          </div>
        ) : null}
      </div>
    </TooltipProvider>
  )
}
