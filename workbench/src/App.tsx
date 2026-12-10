import * as React from 'react'
import { Workbench } from '@/components/ui/workbench'
import type { Mode } from '@/clients'

/* 玻璃层：与 creator-dashboard 同一套语义 token 和材质数值（实测壁纸偏亮时
   0.55 底板 + blur34/saturate118 才读得清），但这里只作为工作台的材质，不搬它的内容。 */
const GLASS: React.CSSProperties = {
  '--bg': 'rgba(8, 7, 12, 0.55)',
  '--card': 'rgba(255, 255, 255, 0.07)',
  '--card2': 'rgba(255, 255, 255, 0.04)',
  '--bd': 'rgba(255, 255, 255, 0.10)',
  '--bd2': 'rgba(255, 255, 255, 0.17)',
  '--hv': 'rgba(255, 255, 255, 0.07)',
  '--tx': '#f6f4fa',
  '--tx2': 'rgba(246, 244, 250, 0.70)',
  '--tx3': 'rgba(246, 244, 250, 0.48)',
  '--acc': '#9c8bff',
  '--acc2': 'rgba(156, 139, 255, 0.18)',
  '--good': '#7be0a0',
  '--warn': '#f2c46b',
  '--bad': '#fb7185',
} as React.CSSProperties

export default function App({ mode }: { mode: Mode }) {
  const embed = mode === 'embed' || mode === 'host'
  return (
    <>
      {/* 独立跑时铺壁纸；内嵌时 DSH 自己有壁纸/主题，面板背景交给 .wb-embed 的玻璃层 */}
      {!embed && <div className="wp-layer" aria-hidden />}
      {!embed && <div className="wp-scrim" aria-hidden />}
      <div style={GLASS} className={embed ? 'wb-embed' : 'shell'}>
        <Workbench mode={mode} />
      </div>
    </>
  )
}
