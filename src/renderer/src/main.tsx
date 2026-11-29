import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { applyAppearance } from './lib/appearance'
import './styles.css'

const initialAppearance = window.writ?.app?.initialAppearance
if (initialAppearance) applyAppearance(initialAppearance)

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
