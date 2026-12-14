import React from 'react'
import ReactDOM from 'react-dom/client'
import './design/fonts.css'
import './design/tokens.css'
import App from './App'
import './styles.css'
import { settings } from '../../lib/settings'
import { resolveMode } from '../../lib/theme'

async function applyTheme(): Promise<void> {
  const mode = await settings.themeMode.getValue()
  document.documentElement.dataset.theme = resolveMode(mode)
}

void applyTheme()

settings.themeMode.watch(() => void applyTheme())
window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
  void settings.themeMode.getValue().then((mode) => {
    if (mode === 'auto') void applyTheme()
  })
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
