import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles.css'

if (typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent)) {
  document.documentElement.classList.add('platform-darwin')
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>
)
