#!/usr/bin/env node
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { cli, defaultRepo } from '../adapter.mjs'
const { main, fail } = await import(pathToFileURL(cli))
const live = process.argv[2] === 'serve'
main(
  process.argv.slice(2),
  {
    adapter: path.resolve(import.meta.dirname, '../adapter.mjs'),
    repo: defaultRepo,
    live,
    theme: 'dark',
    lang: 'zh-CN',
    title: 'Mau 真实界面前后对比',
    mode: 'after',
    ...(live ? { port: '8910' } : { out: 'mau-preview-compare.html' }),
  },
  { chat: { type: 'string' }, fixture: { type: 'string' }, 'skip-ui-build': { type: 'boolean' } },
).catch(fail)
