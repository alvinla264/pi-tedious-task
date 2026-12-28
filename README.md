# Tedious Task for Pi

Run builds, test suites, and other long commands in the background. Pi gets a job ID instead of a wall of output, then receives a short completion summary when it is idle. Full output stays in a local log.

## Install

Tested on Linux with Pi 1.11.0. From this checkout:

```sh
pi install "$PWD"
```

To try it without changing your Pi settings:

```sh
pi -e ./extensions/tedious_task.ts
```

If you already have a standalone copy in `~/.pi/agent/extensions/`, disable that copy before loading the package to avoid duplicate tools.

## Use

Ask Pi: **“Run `make all` as a background task and let me know when it finishes.”** Pi can call `task` with `{"command":"make","args":["all"]}`.

| Tool | Purpose |
| --- | --- |
| `task` | Start a command or named preset and return its job ID and log path. |
| `task_list` | List jobs in the current Pi runtime. |
| `task_status` | Check progress or see a focused failure excerpt. |
| `task_stop` | Stop a running job and its process group. |
| `task_silence` | Suppress completion notifications without stopping jobs. |
| `task_wait` | Wait for a specific job only when you explicitly want to block. |

A task normally wakes Pi on completion. Pass `async_notify: false` to opt out. Logs and status files are stored under `/tmp/pi-tasks/`; run `tail -F /tmp/pi-tasks/current` in another terminal to follow the most recently started task. Logs are temporary and can contain sensitive command output. Commands run with your permissions and inherit Pi's environment; only run commands and presets you trust.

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

Run `npm test` with `pi` on your PATH. The smoke test checks tool registration in an isolated, offline Pi session without credentials or a model call.

## License

No open-source license has been selected yet.
