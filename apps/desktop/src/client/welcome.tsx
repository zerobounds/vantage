/** Mount the local React renderer before Electron reveals the welcome window. */
import '@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css'
import '@deepseek-ai/dsh-client-ui-theme/src/styles/gradient-shadow-text.css'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Welcome } from './WelcomePage.tsx'
import type { WelcomeApi } from '../welcome-api.ts'

declare global {
  interface Window {
    dshWelcome: WelcomeApi
  }
}

// Linux has no window material behind the page: welcome.css paints the site's own page color there.
const agent = navigator.userAgent
document.documentElement.dataset.platform = /Macintosh|Mac OS X/u.test(agent) ? 'darwin' : /Windows/u.test(agent) ? 'win32' : 'linux'

const container = document.getElementById('root')
if (container === null) throw new Error('desktop welcome: missing React root')
const root = createRoot(container)
flushSync(() => { root.render(<Welcome api={window.dshWelcome} />) })
window.addEventListener('pagehide', () => { root.unmount() }, { once: true })
