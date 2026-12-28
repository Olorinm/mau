#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { cli } from '../adapter.mjs'
const { main, fail } = await import(pathToFileURL(cli))
main(['gallery', ...process.argv.slice(2)]).catch(fail)
