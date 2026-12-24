import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'
const define = { __SUPERAGENT_VERSION__: JSON.stringify(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version),
  __SUPERAGENT_BUILD__: JSON.stringify(new Date().toISOString()) }
// `?raw` imports a file as its text, as Vite and vitest do; tsdown refuses `.css` ids without @tsdown/css, so this loads them.
const raw = { name: 'raw',
  resolveId: (source: string, importer?: string) => source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined,
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const }
    : undefined }
export default defineConfig([
  { entry: { index: 'src/index.ts', supervisor: 'src/supervisor/index.ts', advisor: 'src/advisor/index.ts', 'github-watch': 'src/sources/github.ts', 'gitlab-watch': 'src/sources/gitlab.ts', 'feishu-watch': 'src/sources/feishu.ts', 'zentao-watch': 'src/sources/zentao.ts', 'remote-ops': 'src/remote-ops/index.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: true, clean: true, define, deps: { neverBundle: [/^@deepseek-ai\//, 'zod', 'proper-lockfile', 'ssh2', 'pg', 'playwright-core'] } },
  { entry: { client: 'src/client/index.tsx' }, outDir: 'lib', format: 'cjs', platform: 'browser', dts: false, clean: false, plugins: [raw],
    deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom'] },
    outputOptions: { entryFileNames: 'client.js', banner: 'window.__ModuleLoader__.load({ id: "dsh-superagent", factory: (require) => {', footer: 'return module.exports; } });', intro: 'var module = { exports: {} }; var exports = module.exports;' } },
  { entry: { 'environment-resources-client': 'src/remote-ops/client.tsx' }, outDir: 'lib', format: 'iife', platform: 'browser',
    dts: false, clean: false, minify: true, plugins: [raw],
    define: { 'process.env.NODE_ENV': '"production"' }, outputOptions: { entryFileNames: '[name].js' } },
])
