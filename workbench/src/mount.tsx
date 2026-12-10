import * as React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import type { Mode } from './clients'
import './index.css'

/** 挂载入口：dev 页面用 #root，内嵌面板由 client.js 传入自己的容器。 */
export function mount(el: Element, mode: Mode) {
  createRoot(el).render(
    <React.StrictMode>
      <App mode={mode} />
    </React.StrictMode>,
  )
}
