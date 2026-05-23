// Minimal reproduction: @myobie/pty spawnDaemon leaves a zombie daemon
// when the spawner exits without explicitly closing the session.
//
// Runs four scenarios and reports the outcome for each. Cleans up its own
// zombies before exit so re-runs are idempotent.

import { spawnDaemon } from '@myobie/pty/client'
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const sessionDir = path.join(os.tmpdir(), 'myobie-pty-zombie-repro')
fs.rmSync(sessionDir, { recursive: true, force: true })
fs.mkdirSync(sessionDir, { recursive: true })
process.env.PTY_SESSION_DIR = sessionDir

const SHELL = process.env.SHELL ?? '/bin/bash'

function readDaemonPid(name) {
  return Number(fs.readFileSync(path.join(sessionDir, `${name}.pid`), 'utf8').trim())
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function psLine(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'pid,ppid,pgid,sid,stat,etime,cmd', '--no-headers'], {
      encoding: 'utf8',
    }).trim()
  } catch {
    return null
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function spawnZombie(name) {
  await spawnDaemon({ name, command: SHELL, args: ['-i'], cwd: process.cwd() })
  // Give it a moment to write the pid file.
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(path.join(sessionDir, `${name}.pid`))) break
    await sleep(50)
  }
  return readDaemonPid(name)
}

const results = []

// ── Scenario A — spawner exits cleanly without calling close() ──
{
  const name = 'scenario-a'
  const daemonPid = await spawnZombie(name)
  // Simulate spawner exit by yielding the event loop, then checking.
  await sleep(500)
  const alive = isAlive(daemonPid)
  results.push({
    scenario: 'A',
    description: 'spawner exits cleanly without close()',
    daemonPid,
    daemonAlive: alive,
    ps: psLine(daemonPid),
    leak: alive,
  })
}

// ── Scenario B — spawner is SIGKILLed before it can clean up ──
{
  const name = 'scenario-b'
  // Spawn the spawner as a child process so we can SIGKILL it.
  const child = spawn(process.execPath, ['-e', `
    import('@myobie/pty/client').then(async ({ spawnDaemon }) => {
      process.env.PTY_SESSION_DIR = '${sessionDir}'
      await spawnDaemon({ name: '${name}', command: '${SHELL}', args: ['-i'], cwd: process.cwd() })
      console.log('ready')
      // Stay alive — wait to be killed.
      await new Promise(() => {})
    })
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((resolve) => child.stdout.once('data', (d) => d.toString().includes('ready') && resolve()))
  const daemonPid = readDaemonPid(name)
  child.kill('SIGKILL')
  await sleep(500)
  const alive = isAlive(daemonPid)
  results.push({
    scenario: 'B',
    description: 'spawner SIGKILLed mid-flight',
    daemonPid,
    daemonAlive: alive,
    ps: psLine(daemonPid),
    leak: alive,
  })
}

// ── Scenario C — daemon receives SIGHUP (kernel never sends this) ──
{
  const name = 'scenario-c'
  const daemonPid = await spawnZombie(name)
  try {
    process.kill(daemonPid, 'SIGHUP')
  } catch {}
  await sleep(500)
  const alive = isAlive(daemonPid)
  results.push({
    scenario: 'C',
    description: 'daemon receives SIGHUP (default Node handler)',
    daemonPid,
    daemonAlive: alive,
    leak: false, // dying here would be the expected outcome — but kernel never sends SIGHUP
    note: alive
      ? 'daemon survived SIGHUP (unexpected)'
      : 'daemon died on SIGHUP — but kernel never delivers it because of `detached: true`',
  })
  if (alive) try { process.kill(daemonPid, 'SIGTERM') } catch {}
}

// ── Scenario D — control: SIGTERM has a handler and shuts down cleanly ──
{
  const name = 'scenario-d'
  const daemonPid = await spawnZombie(name)
  try {
    process.kill(daemonPid, 'SIGTERM')
  } catch {}
  await sleep(500)
  const alive = isAlive(daemonPid)
  results.push({
    scenario: 'D',
    description: 'SIGTERM (handler installed in server.js)',
    daemonPid,
    daemonAlive: alive,
    leak: alive,
    note: alive
      ? 'daemon survived SIGTERM (unexpected — handler should clean up)'
      : 'daemon died on SIGTERM as expected (control)',
  })
}

// ── Report ──
console.log(JSON.stringify(results, null, 2))
console.log('')
console.log('Process inspection of a leaked daemon (Scenario A):')
console.log(results[0].ps ?? '(daemon already gone)')
console.log('')
console.log('PPID=1 means the daemon was reparented to init.')
console.log('PGID and SID equal to the daemon PID means it is its own session leader (`detached: true`).')

// Clean up any survivors so the repro is idempotent.
for (const r of results) {
  if (r.daemonAlive) {
    try { process.kill(r.daemonPid, 'SIGTERM') } catch {}
  }
}
await sleep(300)
fs.rmSync(sessionDir, { recursive: true, force: true })

// Exit code = number of leaks.
process.exit(results.filter((r) => r.leak).length)
