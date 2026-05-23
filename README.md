# @myobie/pty — zombie daemon leak

`@myobie/pty`'s `spawnDaemon()` produces a detached PtyServer process that has
**no mechanism to self-terminate** when its spawner exits or crashes. The
daemon is reparented to init (PPID=1) and survives indefinitely.

## Reproduction

```bash
bun install
bun pm trust @myobie/pty node-pty   # native postinstall + pty.node build
node repro.mjs
```

Exit code = number of leaked daemons (expected: 2).

## Expected

When the spawner exits (cleanly or via SIGKILL) without explicitly closing the
session, the daemon should also terminate — or at minimum offer a built-in way
to detect spawner death and self-shutdown.

## Actual

The daemon stays running, detached from the spawner's process group/session,
with `PPID=1`. Only an explicit `SIGTERM`/`SIGINT` (sent by someone who knows
the daemon's PID) will shut it down.

Sample output:

```json
[
  {
    "scenario": "A",
    "description": "spawner exits cleanly without close()",
    "daemonPid": 2318698,
    "daemonAlive": true,
    "ps": "2318698 2318687 2318698 2318698 Ssl  00:00 node .../@myobie/pty/dist/server.js",
    "leak": true
  },
  {
    "scenario": "B",
    "description": "spawner SIGKILLed mid-flight",
    "daemonPid": 2319904,
    "daemonAlive": true,
    "ps": "2319904       1 2319904 2319904 Ssl  00:00 node .../@myobie/pty/dist/server.js",
    "leak": true
  },
  {
    "scenario": "C",
    "description": "daemon receives SIGHUP (default Node handler)",
    "daemonAlive": false,
    "note": "daemon died on SIGHUP — but kernel never delivers it because of `detached: true`"
  },
  {
    "scenario": "D",
    "description": "SIGTERM (handler installed in server.js)",
    "daemonAlive": false,
    "note": "daemon died on SIGTERM as expected (control)"
  }
]
```

After spawn, the daemon's process tree shows `PPID=1`, `PGID=<self>`,
`SID=<self>` — fully detached. Nothing connects it back to the spawner.

## Root cause

`@myobie/pty/dist/spawn.js`:

```js
const child = spawn(launcherCmd, [...launcherArgs, serverModule], {
  detached: true,                                       // own session via setsid()
  stdio: ["ignore", "ignore", "pipe"],
  env: { ...process.env, PTY_SERVER_CONFIG: config },
});
child.unref();                                          // node event loop ignores it
```

`@myobie/pty/dist/server.js` handles only:

```js
process.on("SIGTERM", () => cleanShutdown(0));
process.on("SIGINT",  () => cleanShutdown(0));
```

No SIGHUP handler, no parent-PID polling, no idle timeout, no
`prctl(PR_SET_PDEATHSIG)`. Combined with the new session via `detached: true`,
the kernel sends nothing when the spawner dies.

## Versions

- `@myobie/pty`: `0.9.0`
- Runtime: Node `24.14.0` (also exercised via Bun `1.3.11` for install)
- OS: Linux

## Fix options (least-disruptive first)

1. **Idle timeout in `server.js`** — shut down after N minutes with no client
   attached. One config field, no API change. Best match for the design
   intent (survives client restarts, not abandonment).
2. **Optional `PTY_SPAWNER_PID` env var** — daemon polls `kill -0 <pid>` and
   shuts down when the spawner is gone. Caller opts in.
3. **`prctl(PR_SET_PDEATHSIG, SIGTERM)`** (Linux only) — kernel sends SIGTERM
   when the daemon's parent dies. Order-sensitive after `detached: true`
   reparenting, but cleanest signal when it lands.
4. **Wrapper-side bookkeeping** in callers — track spawned daemons, kill on
   exit. Doesn't fix the underlying library; leak recurs elsewhere.

## Related Issue

https://github.com/overengineeringstudio/effect-utils/issues/677
