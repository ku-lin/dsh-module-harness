import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
const outDir = join(process.cwd(), 'dist-embed')
const assetsDir = join(process.cwd(), 'assets')
const pairs = [['workbench-app.js', 'workbench-app.js'], ['style.css', 'style.css']]
for (const [src] of pairs) if (!existsSync(join(outDir, src))) throw new Error(`Missing ${join(outDir, src)}; run vite build -c vite.embed.config.ts`)
mkdirSync(assetsDir, { recursive: true })
for (const [src, dst] of pairs) writeFileSync(join(assetsDir, dst), readFileSync(join(outDir, src)))
