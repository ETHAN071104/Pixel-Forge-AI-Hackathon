import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const preloadPath = fileURLToPath(
  new URL('./windows-hide-child-processes.cjs', import.meta.url),
)
const nodeOptions = [
  process.env.NODE_OPTIONS?.trim(),
  process.platform === 'win32' ? `--require=${preloadPath}` : '',
]
  .filter(Boolean)
  .join(' ')

const npmEntryPath =
  process.env.npm_execpath ??
  join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
const npxEntryPath = join(dirname(npmEntryPath), 'npx-cli.js')
const command = process.platform === 'win32' ? process.execPath : 'npx'
const commandPrefix = process.platform === 'win32' ? [npxEntryPath] : []
const child = spawn(
  command,
  [...commandPrefix, '--yes', 'hyperframes@0.8.3', ...process.argv.slice(2)],
  {
    env: { ...process.env, NODE_OPTIONS: nodeOptions },
    stdio: 'inherit',
    windowsHide: true,
  },
)

child.once('error', (error) => {
  console.error(error)
  process.exitCode = 1
})

child.once('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }

  process.exitCode = code ?? 1
})
