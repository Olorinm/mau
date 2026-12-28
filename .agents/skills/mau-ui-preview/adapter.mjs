import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'

const dir = import.meta.dirname
const asset = (p) => path.join(dir, p)
const read = (file) => fs.readFileSync(file, 'utf8')
const json = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c')
const ancestors = []
for (let cur = dir; ; cur = path.dirname(cur)) {
  ancestors.push(cur)
  if (cur === path.dirname(cur)) break
}
export const defaultRepo = [...ancestors, process.cwd(), path.resolve('mau')].find((p) =>
  fs.existsSync(path.join(p, 'web/src/main.tsx')),
)
export const cli = path.join(os.homedir(), '.agents/skills/ui-diff-preview/scripts/preview.mjs')
function label(repo, src) {
  if (src === 'worktree') return '当前工作区（未提交改动）'
  if (fs.existsSync(src)) return path.basename(src)
  try {
    return (
      src +
      ' · ' +
      execFileSync('git', ['-C', repo, 'rev-parse', '--short', src], {
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim()
    )
  } catch {
    return src
  }
}

async function build({ root, repo, options, role }) {
  const web = path.join(root, 'web'),
    ui = path.join(web, 'ui')
  const source = path.join(repo, 'web/node_modules')
  const deps = path.join(web, 'node_modules')
  if (!fs.existsSync(source)) throw Error('Missing web/node_modules in source checkout')
  // Use isolated metadata and a private workspace link for each revision.
  fs.mkdirSync(deps, { recursive: true })
  for (const name of fs.readdirSync(source)) {
    if (name.startsWith('.') || name === '@olorinm') continue
    fs.symlinkSync(path.join(source, name), path.join(deps, name), 'dir')
  }
  const scope = path.join(deps, '@olorinm')
  fs.mkdirSync(scope, { recursive: true })
  for (const name of fs.readdirSync(path.join(source, '@olorinm'))) {
    fs.symlinkSync(
      name === 'agent-ui' ? ui : path.join(source, '@olorinm', name),
      path.join(scope, name),
      'dir',
    )
  }
  const packages = path.join(repo, 'web/ui/node_modules')
  if (fs.existsSync(packages)) {
    fs.mkdirSync(path.join(ui, 'node_modules'), { recursive: true })
    for (const name of fs.readdirSync(packages).filter((n) => !n.startsWith('.')))
      fs.symlinkSync(path.join(packages, name), path.join(ui, 'node_modules', name), 'dir')
  }
  const router = path.join(repo, 'node_modules/@agent-router')
  if (fs.existsSync(router)) {
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
    fs.symlinkSync(router, path.join(root, 'node_modules/@agent-router'), 'dir')
  }
  const vite = path.join(deps, 'vite/bin/vite.js')
  const run = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, stdio: 'inherit' })
  const existing = path.join(repo, 'web/ui/dist')
  if (
    options['skip-ui-build'] &&
    role === 'after' &&
    fs.existsSync(existing) &&
    (options.after === 'worktree' || !options.after || fs.existsSync(options.after))
  ) {
    fs.cpSync(existing, path.join(ui, 'dist'), { recursive: true })
  } else {
    run(ui, vite, 'build')
    run(ui, 'scripts/copy-styles.mjs')
  }
  const out = path.join(root, 'preview-build')
  if (options.live) {
    run(web, vite, 'build', '--base', '/', '--outDir', out, '--emptyOutDir')
    return out
  }
  const esbuild = createRequire(path.join(web, 'package.json'))('esbuild')
  const prod = JSON.stringify('production')
  await esbuild.build({
    absWorkingDir: web,
    entryPoints: ['src/main.tsx'],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    jsx: 'automatic',
    outfile: path.join(out, 'app.js'),
    define: {
      __MAU_BUILD_ID__: '"preview"',
      'import.meta.env.DEV': 'false',
      'import.meta.env.PROD': 'true',
      'import.meta.env.MODE': prod,
      'process.env.NODE_ENV': prod,
    },
    loader: Object.fromEntries(
      ['svg', 'png', 'jpg', 'jpeg', 'webp', 'woff', 'woff2', 'ttf'].map((ext) => ['.' + ext, 'dataurl']),
    ),
    logLevel: 'warning',
  })
  const css = fs.existsSync(path.join(out, 'app.css')) ? '<link rel="stylesheet" href="app.css">' : ''
  fs.writeFileSync(
    path.join(out, 'index.html'),
    '<!doctype html><html lang="' +
      (options.lang === 'en' ? 'en' : 'zh-CN') +
      '"><head><meta charset="utf-8">' +
      css +
      '</head><body><div id="root"></div><script src="app.js"></script></body></html>',
  )
  return out
}

export default function adapter(o) {
  const file = o.fixture || asset('fixtures/showcase.json')
  const data = () => JSON.parse(read(file))
  const keys = { dm: '单聊', group: '群聊', observed: '只读' }
  const scenes = (data().chats || [])
    .filter((c) => c.chatId && !/^obs:[^:]+:ps-[0-9a-f]{32}$/.test(c.chatId))
    .map((c) => ({
      target: c.kind === 'dm' && c.agentIds?.[0] ? 'agent:' + c.agentIds[0] : 'chat:' + c.chatId,
      label: (c.title || c.chatId) + '（' + (keys[c.kind] || c.kind) + '）',
    }))
  const initial =
    scenes.find((c) => o.chat && (c.target === o.chat || c.label.includes(o.chat)))?.target || o.chat
  o['before-label'] ??= label(o.repo, o.before || 'HEAD')
  o['after-label'] ??= label(o.repo, o.after || 'worktree')
  return {
    build,
    scenes,
    initial,
    interactiveOnly: true,
    refresh: true,
    prebuilt: (src) =>
      fs.existsSync(path.resolve(src, 'index.html')) && !fs.existsSync(path.resolve(src, 'web/src/main.tsx')),
    ready: '.mau-window',
    theme: { type: 'custom' },
    annotation: (item) => ({ ...item, scene: item.scene || item.chat }),
    init(role) {
      const values = { role, language: o.lang, theme: o.theme, initialChat: initial }
      return (
        'window.__MAU_PREVIEW_INIT__=' +
        json(values) +
        ';\nwindow.__MAU_PREVIEW_DATA__=' +
        json(data()) +
        ';\n' +
        read(asset('scripts/mock-shim.js'))
      )
    },
  }
}
