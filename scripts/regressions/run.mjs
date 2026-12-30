#!/usr/bin/env node
/** Run every regression file under scripts/regressions/ against the built bundle. */
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const files = readdirSync(here)
  .filter(name => name.endsWith('.mjs') && name !== 'run.mjs')
  .sort()

if (files.length === 0) {
  console.log('no regression files')
  process.exit(0)
}

let failed = 0
let totalChecks = 0
for (const file of files) {
  console.log(`\n── ${file} ──`)
  const result = spawnSync(
    process.execPath,
    ['--experimental-transform-types', join(here, file)],
    { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 },
  )
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.status !== 0) {
    failed += 1
    console.error(`✗ ${file} failed (exit ${String(result.status)}, signal ${String(result.signal)})`)
    continue
  }
  const match = /all (\d+) checks? passed/.exec(result.stdout ?? '')
  if (match) totalChecks += Number(match[1])
}

if (failed > 0) {
  console.error(`\n${failed} of ${files.length} regression file(s) failed`)
  process.exit(1)
}
console.log(`\nall ${files.length} regression files passed` + (totalChecks > 0 ? ` (${totalChecks} checks)` : ''))