# Tedious Task for Pi

Run builds, test suites, and other long commands in the background. Pi gets a job ID instead of a wall of output, then receives a short completion summary automatically, without polling. Full output stays in a local log.

## Install

With Pi installed, run this in your terminal from any directory:

```sh
pi install git:github.com/alvinla264/pi-tedious-task
```

Pi fetches and loads the extension directly from GitHub. No manual clone, `npm install`, or build is needed. Start a new Pi session to use it. Tested on Linux with Pi 1.11.0.

To try it for one session without adding it to your Pi settings:

```sh
pi -e git:github.com/alvinla264/pi-tedious-task
```

If you already have a standalone copy in `~/.pi/agent/extensions/`, disable that copy before loading the package to avoid duplicate tools.

## Use

Ask Pi: **“Run `make all` as a background task and let me know when it finishes.”** Pi can call `task` with `{"command":"make","args":["all"]}`.

| Tool | Purpose |
| --- | --- |
| `task` | Start a command or named preset and return its job ID and log path. |
| `task_list` | List jobs in the current Pi runtime. |
| `task_status` | Inspect a job only when the user asks for an update or when recovering a missed completion. Elapsed time alone is not a reason to check. |
| `task_stop` | Stop a running job and its process group. |
| `task_silence` | Suppress completion notifications without stopping jobs. |
| `task_wait` | Wait for a specific job only when you explicitly want to block. |

On completion, the extension sends a steering message: a busy agent receives it at the next eligible tool boundary, and an idle agent wakes up. Once a job starts, the agent can do independent work or end its turn and wait for the message instead of polling. Pass `async_notify: false` to opt out. `task_silence` stops future notices but does not recall messages already queued in Pi. Logs and status files are stored under `${TMPDIR:-/tmp}/pi-tasks/`; run `tail -F "${TMPDIR:-/tmp}/pi-tasks/current"` in another terminal to follow the most recently started task. Logs are temporary and can contain sensitive command output. Commands run with your permissions and inherit Pi's environment; only run commands and presets you trust.

### Presets

Put reusable commands in `~/.pi/agent/tasks.json` or in `.pi/tasks.json` in a trusted project. The first matching preset wins, with the global file checked first:

```json
{
  "presets": {
    "build": { "command": "make", "args": ["all"] }
  }
}
```

Then ask Pi to run the `build` preset. Restart Pi after changing a loaded preset file.

## Development

Run `npm test` with `pi` on your PATH. The tests check tool registration and completion dispatch in isolated, offline Pi sessions without credentials or model calls.

## Contributing

Bug reports and pull requests are welcome. For a bug report, include your Pi version, operating system, and steps to reproduce. Run `npm test` before submitting extension or packaging changes.

Follow the [commit and pull request guidelines](AGENTS.md) for Conventional Commits and the required `[Problem]`, `[Solution]`, and `[Self-Test Report]` sections.

## License

[MIT](LICENSE).
