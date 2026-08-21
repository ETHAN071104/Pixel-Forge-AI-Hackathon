import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BreakPage } from './BreakPage'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BreakPage />
  </StrictMode>,
)
