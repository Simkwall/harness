# @harness/worker

Test worker for the pool: runs on the laptop (or any Windows/Linux/macOS machine on the LAN),
takes Playwright shards from the dispatcher and sends back results and blob reports.

- Connects to the dispatcher's worker listener (`ws://<pc>:4318/worker/ws`) and reconnects on
  its own after network drops, sleep or dispatcher restarts.
- Gets the commit under test as a **git bundle** from the dispatcher: no GitHub access and no
  pushed branches needed. One checkout per project in `.harness-worker/checkouts/`; `node_modules`
  are kept and reinstalled only when the lockfile changes.
- Runs `playwright install <browsers>` once per Playwright version, so the browsers always match
  the project's Playwright (default `chromium`; `--browsers none` to skip).
- Answers heartbeats every 10 s. If it goes silent for 35 s or disconnects, the dispatcher gives
  its shards to another worker; on disconnect the worker stops those shards itself.
- If a shard's port is still held by a web server from a crashed run, the shard moves to a free one.

## Setup on the laptop

Needs Node 24+ and Git.

```powershell
git clone https://github.com/Simkwall/harness
cd harness
# copy this line from the dispatcher UI: Воркеры тестов -> Подключить ноутбук
powershell -ExecutionPolicy Bypass -File .\packages\worker\setup.ps1 -Url http://<pc-ip>:4318 -Token <token> -Name laptop
npm run worker
```

`setup.ps1` installs dependencies, checks the connection and saves `.harness-worker/config.json`.
Add `-Autostart` to register a scheduled task that starts the worker hidden at logon
(log in `.harness-worker/worker.log`). It is a logon task, not a Windows service, because
browsers need a desktop session.

On the PC the dispatcher must be started with `npm start -- --lan`; Windows asks once whether to
allow Node through the firewall (allow it for private networks; the Wi-Fi network profile must
be *Private*).

## Options

| Flag | Env | Default |
|---|---|---|
| `--url` | `HARNESS_DISPATCHER` | — |
| `--token` | `HARNESS_WORKER_TOKEN` | — |
| `--name` | `HARNESS_WORKER_NAME` | computer name |
| `--capacity` | `HARNESS_WORKER_CAPACITY` | 2 shards at a time |
| `--browsers` | `HARNESS_BROWSERS` | `chromium` |
| `--dir` | `HARNESS_WORKER_DIR` | `<harness>/.harness-worker` |

Flags override env, env overrides `config.json`.
