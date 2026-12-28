/**
 * Tedious Task Extension (formerly task-async)
 *
 * Run LONG-RUNNING COMMANDS in the background without flooding the conversation
 * with their output. This is not build-specific: anything slow qualifies —
 * a build (via make, a script, docker, bitbake), a long git clone, a migration,
 * a test suite, an image flash, a package install, a rsync of a big tree, etc.
 *
 * Output is teed to a log file; the model only ever sees a thin result: a jobId
 * on start, and on completion either a one-line success or a focused error
 * excerpt plus the log path.
 *
 * Two ways to specify WHAT to run (mutually exclusive; `preset` wins):
 *
 *   - preset:  a named shortcut the USER configured in a config file, so the
 *              model never has to construct a raw command. e.g.
 *              task({ preset: "buildroot" }) or task({ preset: "clone-kernel" })
 *   - command: a command + args + cwd. e.g.
 *              task({ command: "git", args: ["clone", "--depth", "1", url] })
 *              task({ command: "./build.sh" })        # repo-local script
 *
 *   Path-like commands ("./build.sh", "scripts/build", "/abs/path") are resolved
 *   to absolute paths against `cwd` and must exist and be executable. Bare
 *   commands ("git", "docker", "make") are looked up on PATH.
 *
 * Preset config (JSON), looked up in order — first file with the preset wins:
 *   ~/.pi/agent/tasks.json        (global)
 *   <cwd>/.pi/tasks.json          (project, requires trust)
 *
 *   {
 *     "presets": {
 *       "buildroot":   { "command": "make",   "args": ["all"], "cwd": "~/proj/buildroot" },
 *       "docker":      { "command": "docker", "args": ["compose","run","--rm","build"] },
 *       "clone-tree":  { "command": "git", "args": ["clone","--depth","1","https://..."] },
 *       "flash":       { "command": "./scripts/flash.sh", "args": ["sd"],
 *                        "errorRegex": "FLASH FAILED|No such device" }
 *     }
 *   }
 *
 *   Optional per-preset fields: cwd (defaults to cwd, ~ expanded),
 *   env (merged onto process.env), errorRegex (override failure-signature
 *   matching used for the error excerpt).
 *
 * Two ways to collect the result of the same task:
 *
 *   - ASYNC (default): call `task` and move on to other work. When the OS
 *     process exits, the extension pushes a completion message via
 *     pi.sendUserMessage(..., { deliverAs: "followUp" }), waking the model.
 *     The push happens only when pi reports the agent idle (ctx.isIdle());
 *     if the exit lands mid-turn the completion is held and delivered on the
 *     next agent_settled. A notification queued behind a long turn (the agent
 *     blocked in task_wait on something else) would be read hours later,
 *     stale. If a task_wait claims the job first, the held completion is
 *     dropped.
 *   - BLOCKING (discouraged): call `task` with async_notify=false, then
 *     `task_wait` — only when the user explicitly wants the model to block.
 *
 * Verdicts are based on the process exit code. As a safety net, if a task
 * exits 0 but its log tail matches a strong fatal pattern (e.g. `make: ***
 * ... Error 2`) — which happens when a build wrapper swallows make's exit
 * status — the task is marked FAILED. Override/disable with `fail_regex`.
 *
 * Tools: task, task_wait, task_status, task_stop, task_list, task_silence.
 *
 * Logs are size-capped: output is kept up to 64 MB, then a truncation marker
 * plus the last ~8 MB are flushed when the task ends (override via
 * PI_TASK_LOG_MAX_MB / PI_TASK_LOG_TAIL_MB env vars).
 *
 * For easy monitoring, two stable symlinks are retargeted (atomically) on
 * every task start:
 *   /tmp/pi-tasks/<project>-<hash>/current.log -> newest task's log (relative)
 *   /tmp/pi-tasks/current                      -> that link (absolute)
 * So `tail -F /tmp/pi-tasks/current` (capital F!) always follows whatever task
 * started most recently, across projects, with no manual switching. The real
 * per-job logs are untouched (ownership stays with the extension).
 *
 * Logs live at /tmp/pi-tasks/<project>-<hash>/<jobId>.log so they are
 * greppable outside pi and never touch the repo; they are ephemeral
 * (/tmp is wiped on reboot). A <jobId>.status.json is written on exit
 * so task_status can still recover a finished task's outcome after a
 * pi restart within the same boot.
 *
 * NOTE on error signalling: pi derives a tool result's is_error flag from whether
 * execute() THROWS, not from any field on the returned object (AgentToolResult has
 * no isError field). So every error path below throws `new Error(msg)`; the thrown
 * message becomes the error result text the model sees. Mirrors the built-in bash tool.
 *
 * Usage:
 *   pi -e ./extensions/tedious_task.ts     # ad-hoc from the package root
 *   # or drop in ~/.pi/agent/extensions/ for auto-discovery
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync, openSync, closeSync, accessSync, constants, readSync, fstatSync, writeSync, symlinkSync, renameSync, unlinkSync, } from "node:fs";
import { join, resolve, basename } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { PiJobStateWriter, type PiJobCounts } from "./lib/shepherdr-task-state.ts";

// ---------------------------------------------------------------------------
// Job registry (lives in the factory closure; holds ChildProcess references so
// Node keeps the detached children alive and the exit listeners fire later).
// ---------------------------------------------------------------------------

interface Job {
	jobId: string;
	/** Exact Pi session that started this job, never inferred from its cwd. */
	sessionId?: string;
	/** Extension-runtime identity; reloads of the same session are different owners. */
	bridgeOwner?: string;
	/** Human-readable label (preset name or command line). */
	label: string;
	/** The resolved command line, for status display and duplicate detection. */
	commandLine: string;
	/** Working directory the command runs in. */
	cwd: string;
	logPath: string;
	statusPath: string;
	proc: ChildProcess;
	pid: number;
	status: "running" | "success" | "error" | "stopped";
	exitCode: number | null;
	startTs: number;
	endTs?: number;
	/** Verdict override regex (null = built-in default); checked on exit 0. */
	failRegex: RegExp | null;
	/** Resolves when the process exits (success or failure). */
	exitPromise: Promise<number | null>;
	/** Who owns the completion notification. */
	notifyOnExit: boolean;
	/** True if the log hit the size cap (head kept + rolling tail flushed). */
	logTruncated: boolean;
	/** True if the task exited 0 but the log matched the failure signature. */
	failSignature: boolean;
	/** Optional failure-signature regex (preset/param override); null = default. */
	errorRegex: RegExp | null;
	/** Live extension ctx for this job, used to ask pi whether it is idle. */
	ctx?: IdleProbe;
}

const jobs = new Map<string, Job>();

/** Logs + status files live under the project config dir so they survive restarts. */
function tasksDir(cwd: string): string {
	// Logs live in /tmp (ephemeral by nature — wiped on reboot) in a per-project
	// subdir so different projects never collide. The hash disambiguates
	// same-named directories at different paths.
	const abs = resolve(cwd);
	const hash = createHash("sha1").update(abs).digest("hex").slice(0, 10);
	const dir = join("/tmp", "pi-tasks", `${basename(abs) || "root"}-${hash}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function newJobId(): string {
	return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

/** Global fixed path: always points at the newest task, any project. */
const GLOBAL_TAIL_LINK = join("/tmp", "pi-tasks", "current");

/**
 * Atomically retarget a symlink (symlink to temp + rename). Atomicity matters:
 * `tail -F` must never observe a missing link mid-flip. Best-effort — symlink
 * failures (e.g. restricted filesystems) never fail the task itself.
 */
function retargetSymlink(linkPath: string, target: string): void {
	const tmp = `${linkPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
	try {
		symlinkSync(target, tmp);
		renameSync(tmp, linkPath);
	} catch {
		try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
	}
}

/**
 * Point both tail links at this task's log:
 *   <project-dir>/current.log -> <jobId>.log            (relative, portable)
 *   /tmp/pi-tasks/current     -> <project-dir>/current.log (absolute)
 * The newest STARTED task wins; `tail -F` (capital F) re-resolves the link on
 * each flip so one command follows whatever task started last.
 */
function updateTailLinks(dir: string, jobId: string): void {
	const projectLink = join(dir, "current.log");
	retargetSymlink(projectLink, `${jobId}.log`); // relative target
	retargetSymlink(GLOBAL_TAIL_LINK, projectLink); // absolute target
}

/** Kill the whole detached process group (the command may spawn a child tree). */
function killJob(job: Job, sig: NodeJS.Signals = "SIGKILL"): boolean {
	try {
		// Negative pid => signal the process group. detached:true made a new group.
		process.kill(-job.pid, sig);
		return true;
	} catch {
		try { job.proc.kill(sig); return true; } catch { return false; }
	}
}

// ---------------------------------------------------------------------------
// Preset config loading. Global first, then project (trust-gated). First file
// with a matching preset wins.
// ---------------------------------------------------------------------------

interface Preset {
	command: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	errorRegex?: string;
	/** Mark the task FAILED even when it exits 0, if the log matches this. */
	failRegex?: string;
}
interface PresetConfig { presets?: Record<string, Preset>; }

const PRESET_CACHE = new Map<string, PresetConfig | null>(); // keyed by file path

function loadPresetFile(path: string): PresetConfig | null {
	if (PRESET_CACHE.has(path)) return PRESET_CACHE.get(path) ?? null;
	let cfg: PresetConfig | null = null;
	try {
		if (existsSync(path)) {
			const raw = JSON.parse(readFileSync(path, "utf8"));
			if (raw && typeof raw === "object" && raw.presets) cfg = raw as PresetConfig;
		}
	} catch { /* malformed; ignore */ }
	PRESET_CACHE.set(path, cfg);
	return cfg;
}

function findPreset(name: string, ctxCwd: string, projectTrusted: boolean): Preset | undefined {
	// Global first, then project (project only if trusted).
	const candidates = [join(homedir(), ".pi", "agent", "tasks.json")];
	if (projectTrusted) candidates.push(join(ctxCwd, CONFIG_DIR_NAME, "tasks.json"));
	for (const p of candidates) {
		const cfg = loadPresetFile(p);
		const preset = cfg?.presets?.[name];
		if (preset) return preset;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Task spec resolution: preset > command.
// ---------------------------------------------------------------------------

interface ResolvedCommand {
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string | undefined>;
	label: string;
	errorRegex: RegExp | null;
	/** Verdict override: pattern that marks the task FAILED even on exit 0. */
	failRegex: RegExp | null;
}

function resolveTilde(p: string, ctxCwd: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return resolve(ctxCwd, p); // relative paths resolve against the project cwd
}

function safeRegex(src: string): RegExp | null {
	// Empty string = explicitly DISABLED. Represented by a never-matching
	// sentinel rather than null, because null means "not specified" and the
	// callers fall back to their built-in defaults on null.
	if (src === "") return /(?!)/;
	try { return new RegExp(src, "i"); } catch { return null; }
}

function isExecutable(p: string): boolean {
	try { accessSync(p, constants.X_OK); return true; } catch { return false; }
}

/** Whether a bare command name resolves to an executable on PATH. */
function isOnPath(name: string): boolean {
	for (const dir of (process.env.PATH ?? "").split(":")) {
		if (!dir) continue;
		const cand = join(dir, name);
		if (existsSync(cand) && isExecutable(cand)) return true;
	}
	return false;
}

/**
 * Path-like commands ("./build.sh", "scripts/build", "/usr/bin/x", "~/tool")
 * are resolved to absolute paths against cwd and validated. Bare commands
 * ("git", "docker", "make") are left for PATH lookup.
 */
function resolveCommandPath(command: string, cwd: string): string {
	if (!command.includes("/")) {
		// Bare command: PATH lookup. If it's not on PATH but a file with that
		// name exists in the project dir, give a "did you mean ./x" hint.
		if (!isOnPath(command)) {
			const local = resolve(cwd, command);
			if (existsSync(local)) {
				throw new Error(`"${command}" was not found on PATH but exists in the project directory (${local}). To run a repo-local script, use command: "./${command}".`);
			}
		}
		return command;
	}
	const abs = resolveTilde(command, cwd);
	if (!existsSync(abs)) {
		throw new Error(`Command not found: ${command} (resolved to ${abs}). For a repo-local script, pass its path relative to cwd, e.g. command: "./build.sh".`);
	}
	if (!isExecutable(abs)) {
		throw new Error(`Command not executable: ${abs}. Make it executable (chmod +x) or run it via a shell, e.g. command: "bash", args: ["${command}"].`);
	}
	return abs;
}

/** Resolve a task spec into a concrete command to spawn. Throws on bad input. */
function resolveTaskSpec(
	params: { preset?: string; command?: string; args?: string[]; cwd?: string; error_regex?: string; fail_regex?: string },
	ctxCwd: string,
	projectTrusted: boolean,
): ResolvedCommand {
	const envBase = { ...process.env } as Record<string, string | undefined>;

	// --- preset wins ---
	if (params.preset) {
		const preset = findPreset(params.preset, ctxCwd, projectTrusted);
		if (!preset) throw new Error(`Unknown task preset: "${params.preset}". Define it in ~/.pi/agent/tasks.json or <cwd>/.pi/tasks.json under "presets".`);
		const cwd = preset.cwd ? resolveTilde(preset.cwd, ctxCwd) : ctxCwd;
		return {
			command: preset.command,
			args: preset.args ?? [],
			cwd: resolve(cwd),
			env: { ...envBase, ...(preset.env ?? {}) },
			label: `preset:${params.preset}`,
			errorRegex: preset.errorRegex ? safeRegex(preset.errorRegex) : null,
			failRegex: preset.failRegex !== undefined ? safeRegex(preset.failRegex) : null,
		};
	}

	// --- ad-hoc command ---
	if (params.command) {
		const cwd = params.cwd ? resolveTilde(params.cwd, ctxCwd) : ctxCwd;
		return {
			command: resolveCommandPath(params.command, cwd),
			args: params.args ?? [],
			cwd: resolve(cwd),
			env: envBase,
			label: `${params.command} ${(params.args ?? []).join(" ")}`.trim(),
			errorRegex: params.error_regex ? safeRegex(params.error_regex) : null,
			failRegex: params.fail_regex !== undefined ? safeRegex(params.fail_regex) : null,
		};
	}

	throw new Error("Nothing to run. Specify either `preset` (a named shortcut from tasks.json) or `command` (+ optional args/cwd).");
}

// ---------------------------------------------------------------------------
// Failure-signature extraction — the anti-flood core. On failure we hand the
// model a tight excerpt of *why* it failed, not the whole log. The default
// signatures cover the usual suspects across ecosystems; a preset or per-call
// error_regex can override.
// ---------------------------------------------------------------------------

const DEFAULT_ERROR_RE =
	/(^make\[\d+\]:\s+\*\*\*|^\s*ERROR:|>>> .+ failed|Build failed|failed to (build|generate|install|solve|clone|fetch|resolve)|error:\s|fatal error:|fatal:|recipe for target .* failed|returned a non-zero code|exit code:\s*\d+|Task .* failed|Log data follows:|Permission denied|No such file or directory|Could not resolve host)/i;

const TAIL_BYTES = 16 * 1024; // only ever read the last 16 KB of the log

// Verdict safety net: some build wrappers swallow make's exit status (e.g. a
// script that ends with `BUILD_EXIT=$?` — an assignment exits 0), so a clearly
// failed build can exit 0. When the process exits 0 but the log tail matches a
// strong FATAL pattern, the task is marked FAILED anyway. Override per task or
// preset with fail_regex; set fail_regex: "" to disable.
const DEFAULT_FAIL_RE =
	/^(make\[\d+\]:\s+\*\*\*|make:\s+\*\*\*|\*\*\*\s+\[.*\]\s+Error\s+\d+|ERROR:.+Stop\.)/;
const FAIL_SCAN_BYTES = 64 * 1024; // scan the last 64 KB of the log

// ---------------------------------------------------------------------------
// Sleep detection + rewrite. A blocking `sleep 300` occupies the agent's only
// tool slot for five minutes: the in-flight tool batch cannot resolve, so a
// steering message the user sends meanwhile just queues, and the model cannot
// do anything else either. The user asked for those sleeps to become
// background tasks instead, which frees the turn immediately.
//
// The bash tool call is intercepted at the `tool_call` event and its
// `input.command` is rewritten in place (pi re-reads the mutated args, no
// re-validation) into a command that forks the real sleep into the background
// and returns at once. The sleep still runs (its side effect — a solo sleep
// delays nothing else — is preserved), it is just detached.
//
// Safety: only rewrite when the sleep is the ENTIRE command, or the final
// element of a `&&` chain that is nothing but sleeps, and only at or above the
// threshold. `sleep 5 && make` / `make && sleep 30` MUST NOT be rewritten:
// detaching the sleep there would reorder the command or drop the wait, so an
// errcode from a preceding command would stop being reflected. Anything with
// `;`, `||`, a pipe, a subshell, command substitution, redirection, a heredoc,
// or a newline is left completely untouched.
//
// Disable entirely with PI_TASK_SLEEP_REWRITE=0; retune with
// PI_TASK_SLEEP_MIN_SECS (default 10).
// ---------------------------------------------------------------------------

/** Below this many seconds a sleep is considered quick; bash runs it normally. */
const SLEEP_MIN_SECS = envNum("PI_TASK_SLEEP_MIN_SECS", 10);
/** Set PI_TASK_SLEEP_REWRITE=0 (or false/no/off) to turn the rewrite off. */
const SLEEP_REWRITE_ENABLED = !/^(0|false|no|off)$/i.test(process.env.PI_TASK_SLEEP_REWRITE ?? "");

function envNum(name: string, fallback: number): number {
	const v = Number(process.env[name]);
	return Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** Strip a trailing `&` (background) — `sleep 60 &` is already detached. */
const TRAILING_BG_RE = /&\s*$/;

/**
 * Parse `sleep <dur>` (or `sleep <dur>; sleep <dur>`) into seconds.
 * Accepts integers, decimals, and an s/m/h/d suffix. GNU `sleep` also takes
 * multiple operands (summed), so `sleep 1m 30` is 90s. Returns null when the
 * token is not a pure sleep or any duration is unparseable — the caller then
 * leaves the command alone.
 */
const DUR_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

function parseDuration(tok: string): number | null {
	const m = /^(\d+(?:\.\d+)?)([smhd]?)$/i.exec(tok);
	if (!m) return null;
	const n = Number(m[1]);
	if (!Number.isFinite(n)) return null;
	return n * DUR_UNITS[(m[2] || "s").toLowerCase()];
}

/** Seconds in a single `sleep ...` invocation, or null if it isn't one. */
function parseSleepClause(clause: string): number | null {
	// Tokenize on whitespace; the first token must be exactly `sleep`.
	const toks = clause.trim().split(/\s+/);
	if (toks[0] !== "sleep") return null;
	let total = 0;
	for (const t of toks.slice(1)) {
		// Reject option-looking tokens (`--help`, `-s`): not worth guessing.
		if (t.startsWith("-") || t.startsWith("+")) return null;
		const secs = parseDuration(t);
		if (secs === null) return null;
		total += secs;
	}
	return toks.length > 1 ? total : null; // bare `sleep` with no operand: leave it
}

/** Characters/constructs that make a command too dynamic to rewrite safely. */
const UNSAFE_SHELL_RE = /[;|`$(){}<>\n\\'"]|\$\{|\(\(|\beval\b|\bexec\b|&\s*\S/;

/**
 * Decide whether a command is a rewriteable long sleep, and how long it sleeps.
 * Returns null when the command must be executed verbatim.
 *
 * Accepted shapes (nothing else):
 *   sleep 30
 *   sleep 30 && sleep 20
 *   sleep 1m 30
 */
function detectRewritableSleep(command: string): { seconds: number } | null {
	const cmd = command.trim();
	if (!cmd) return null;
	// `&` anywhere (other than a trailing one, handled below) would background
	// part of the line, or is `&&`. `&&` is the only chain operator allowed, so
	// test for unsafe constructs after normalising the chain away.
	const chained = cmd.split(/&&/);
	const rest = cmd.replace(/&&/g, " ");
	if (UNSAFE_SHELL_RE.test(rest)) return null;

	let total = 0;
	for (const clause of chained) {
		// A trailing `&` means already backgrounded — no rewrite needed.
		if (TRAILING_BG_RE.test(clause)) return null;
		const secs = parseSleepClause(clause);
		if (secs === null) return null;
		total += secs;
	}
	if (total < SLEEP_MIN_SECS) return null;
	return { seconds: total };
}

/**
 * Build the replacement command: run the same sleep, detached, and return now.
 *
 * The sleep runs in its own session (`setsid` where available) with stdin from
 * /dev/null, so it survives the bash tool's process group being reaped and can
 * never hold the tool call open. `nohup` also detaches it from the terminal's
 * SIGHUP. The whole thing is in parens so the `&& exit 0` applies to the
 * backgrounded group, not to the sleep itself.
 *
 * `sleep` still matters: without it typed, an agent that needs the elapsed time
 * for a reason (rate limits, polling backoff) can still express that, and the
 * blast radius of the rewrite stays the sleeping process only.
 */
function buildDetachedSleepCommand(seconds: number): string {
	const secs = Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(3);
	return (
		`( command -v setsid >/dev/null 2>&1 && setsid nohup sleep ${secs} </dev/null >/dev/null 2>&1 & ) || ` +
		`( nohup sleep ${secs} </dev/null >/dev/null 2>&1 & ) ; exit 0`
	);
}

// Grace period before pushing the completion notification. This closes the
// race where the task exits while the model is still reasoning between its
// Jobs whose completion arrived while the agent was mid-turn. Pushing a
// followUp then would queue it behind the current turn, and it would only be
// read whenever that turn finally ends — possibly hours later if the agent is
// blocked in task_wait on some other job. By then it is stale. Instead we hold
// the completion and deliver it at the next agent_settled boundary, when the
// session is idle: the message then starts a fresh turn and is read at once.
// A task_wait that claims the job sets notifyOnExit = false, so a job the
// agent already has an inline result for is dropped instead of delivered.
//
// Held completions also expire: a task that finished long ago and was never
// picked up is stale news, so it is dropped at flush time rather than waking
// the agent (PI_TASK_NOTIFY_TTL_MS, default 10 min; 0 disables).
const NOTIFY_TTL_MS = (() => {
	const v = Number(process.env.PI_TASK_NOTIFY_TTL_MS);
	return Number.isFinite(v) && v >= 0 ? v : 10 * 60_000;
})();
const pendingNotify = new Set<Job>();

// Whether an agent loop is currently running. Only a FALLBACK for the rare
// case where a job has no ctx: the authoritative check is ctx.isIdle(), which
// reads pi's own state. Kept fresh from the lifecycle events below.
let agentBusy = false;

/** The slice of ExtensionContext this extension needs: pi's own idle state. */
interface IdleProbe {
	isIdle(): boolean;
	sessionManager?: { getSessionId(): string };
}

// Appended to task_wait results so the model treats them as authoritative.
// With the idle gate, a claimed job's notification is dropped rather than
// delivered; the wording still covers the case where one was already in the
// transcript (e.g. delivered in an earlier idle window).
const WAIT_SUPERSEDES_NOTE =
	"\n\n(This result came from task_wait and is authoritative. Any completion notification for this task is superseded by it — if one still arrives, it is stale: discard it.)";

// ---------------------------------------------------------------------------
// The `bash` tool description is patched once at load (pi.registerToolRenderer
// is the only hook that sees non-registered tools). The original guidelines
// already warn against blocking, so the sleep rule slots in ahead of them.
// ---------------------------------------------------------------------------
const SLEEP_GUIDANCE =
	"NEVER block a turn with a long `sleep`: to wait, either run `sleep N` as a `task` (it is detached in the background and the completion message wakes you) or end your turn and let the user or a follow-up prompt resume you.";

// ---------------------------------------------------------------------------
// Sleep-wait tracking. When a rewritten sleep is what the agent was waiting on,
// the bash result tells it how to attach to that wait. We record the rewrite so
// the `tool_result` handler can annotate the result with the exact command for
// collecting the sleep's exit status instead of blindly sleeping again.
// ---------------------------------------------------------------------------
const sleepRewrites = new Map<string, { seconds: number; startedAt: number }>();

/**
 * Log a rewrite to the session's task log dir. A silent argument mutation is
 * invisible otherwise: the model sees a normal result and the transcript shows
 * the call as the model wrote it, so this is the only audit trail.
 */
function sleepRewriteLog(original: string, seconds: number): void {
	try {
		const dir = tasksDir(process.cwd());
		const line = `${new Date().toISOString()}\trewrote sleep (${seconds}s)\t${JSON.stringify(original)}\n`;
		writeSync(openSync(join(dir, "sleep-rewrites.log"), "a"), line);
	} catch { /* best-effort */ }
}

/** Cap the bookkeeping set so a long session cannot grow it without bound. */
function rememberSleepRewrite(toolCallId: string, seconds: number): void {
	sleepRewrites.set(toolCallId, { seconds, startedAt: Date.now() });
	if (sleepRewrites.size > 200) {
		const oldest = sleepRewrites.keys().next().value;
		if (oldest !== undefined) sleepRewrites.delete(oldest);
	}
}

function sleepRewriteNote(seconds: number, startedAt: number): string {
	const endEpoch = Math.floor((startedAt + seconds * 1000) / 1000);
	return [
		`[tedious_task] Detached a ${seconds}s sleep into the background; this command returned immediately.`,
		`The sleep itself is still running — it finishes at epoch ${endEpoch} (${new Date(endEpoch * 1000).toISOString()}).`,
		`Do NOT sleep again to wait for it. Do other work now and let it finish; the user can steer you meanwhile.`,
		`If you genuinely have nothing else to do, end your turn instead of blocking.`,
	].join("\n");
}

// ---------------------------------------------------------------------------
// Log size cap. The child's output is pumped to the log file until the cap is
// reached; after that, a rolling in-memory tail (last LOG_TAIL_KEEP bytes) is
// kept and flushed when the task ends, after a truncation marker. Peak disk
// usage is bounded at roughly MAX_LOG_BYTES + LOG_TAIL_KEEP.
// Override for testing via env: PI_TASK_LOG_MAX_MB / PI_TASK_LOG_TAIL_MB.
// ---------------------------------------------------------------------------
const MAX_LOG_BYTES = envMb("PI_TASK_LOG_MAX_MB", 64 * 1024 * 1024);
const LOG_TAIL_KEEP = envMb("PI_TASK_LOG_TAIL_MB", 8 * 1024 * 1024);

function envMb(name: string, fallback: number): number {
	const v = Number(process.env[name]);
	return Number.isFinite(v) && v > 0 ? Math.round(v * 1024 * 1024) : fallback;
}
const MAX_EXCERPT_LINES = 60;
const MAX_EXCERPT_CHARS = 4000;

function tailText(path: string, bytes = TAIL_BYTES): string {
	// Positional read of only the last `bytes` — never slurps a multi-GB log
	// into memory the way readFileSync + slice would.
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const len = fstatSync(fd).size;
		const start = Math.max(0, len - bytes);
		const buf = Buffer.alloc(Math.min(bytes, len));
		const n = readSync(fd, buf, 0, buf.length, start);
		return buf.subarray(0, n).toString("utf8");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) { try { closeSync(fd); } catch {} }
	}
}

/**
 * Extract a focused failure excerpt from the log. Looks for the last line
 * matching the failure-signature regex (per-task override or default) and
 * returns a bounded block around it. Falls back to the last 40 lines.
 */
function extractError(logPath: string, regex: RegExp | null): string {
	const text = tailText(logPath);
	if (!text) return "(log empty or unreadable)";

	const re = regex ?? DEFAULT_ERROR_RE;
	const lines = text.split(/\r?\n/);

	let errIdx = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (re.test(lines[i])) { errIdx = i; break; }
	}

	let block: string[];
	if (errIdx >= 0) {
		// From a bit before the marker to a bit after, bounded.
		const start = Math.max(0, errIdx - 4);
		const end = Math.min(lines.length, errIdx + 30);
		block = lines.slice(start, end);
	} else {
		// No marker — give the last 40 lines (something obviously went wrong).
		block = lines.slice(Math.max(0, lines.length - 40));
	}

	let excerpt = block.join("\n").trimEnd();
	if (excerpt.length > MAX_EXCERPT_CHARS) {
		excerpt = excerpt.slice(0, MAX_EXCERPT_CHARS) + "\n...[truncated]";
	}
	const exLines = excerpt.split("\n");
	if (exLines.length > MAX_EXCERPT_LINES) {
		excerpt = exLines.slice(0, MAX_EXCERPT_LINES).join("\n") + "\n...[truncated]";
	}
	return excerpt || "(no error context found; inspect full log)";
}

/** Short success/failure summary used by both the notification and task_wait. */
/** Human-readable elapsed time: tenths under 10s, whole seconds above. */
function secsLabel(job: Job): string {
	if (!job.endTs) return "0s";
	const ms = job.endTs - job.startTs;
	return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

/** Labels can be an entire multi-line shell command; keep notifications readable. */
const MAX_LABEL_CHARS = 120;
function shortLabel(job: Job): string {
	const oneLine = job.label.replace(/\s+/g, " ").trim();
	return oneLine.length > MAX_LABEL_CHARS ? `${oneLine.slice(0, MAX_LABEL_CHARS)}…` : oneLine;
}

function summarize(job: Job): string {
	const lbl = shortLabel(job);
	if (job.status === "running") {
		return `Task ${job.jobId} still running (${lbl}). Log: ${job.logPath}`;
	}
	if (job.status === "success") {
		const secs = secsLabel(job);
		return `Task ${job.jobId} succeeded in ${secs} (${lbl}).`;
	}
	if (job.failSignature) {
		const secs = secsLabel(job);
		const excerpt = extractError(job.logPath, job.errorRegex);
		return [
			`Task ${job.jobId} FAILED after ${secs} (${lbl}) — exit code was 0, but the log shows a fatal build error (your build wrapper is swallowing make's exit status; fix the wrapper with \`set -e\` or end it with \`exit $BUILD_EXIT\`).`,
			`Log: ${job.logPath}`,
			``,
			excerpt,
		].join("\n");
	}
	if (job.status === "stopped") {
		return `Task ${job.jobId} stopped by request.`;
	}
	const secs = secsLabel(job);
	const excerpt = extractError(job.logPath, job.errorRegex);
	const trunc = job.logTruncated ? ` (log truncated; head + last ${Math.round(LOG_TAIL_KEEP / 1024 / 1024)} MB kept)` : "";
	return [
		`Task ${job.jobId} FAILED (exit ${job.exitCode}) after ${secs} (${lbl}).${trunc}`,
		`Log: ${job.logPath}`,
		``,
		excerpt,
	].join("\n");
}

function persistStatus(job: Job): void {
	try {
		writeFileSync(job.statusPath, JSON.stringify({
			jobId: job.jobId, label: job.label, command: job.commandLine, cwd: job.cwd,
			status: job.status, exitCode: job.exitCode, logPath: job.logPath,
			startTs: job.startTs, endTs: job.endTs, pid: job.pid, logTruncated: job.logTruncated, failSignature: job.failSignature,
		}, null, 2));
	} catch { /* best-effort */ }
}

/** Module-level reference so the exit callback can reach the pi handle. */
let pi_send: (job: Job) => void = () => {};
let publishJobs: () => void = () => {};
let jobBridgeOwner: string | undefined;

// ---------------------------------------------------------------------------
// Spawn helper shared by the task tool.
// ---------------------------------------------------------------------------

function startTask(
	ctxCwd: string,
	spec: ResolvedCommand,
	notifyOnExit: boolean,
	ctx: IdleProbe | undefined,
): { job: Job } | { error: string } {
	const jobId = newJobId();
	const dir = tasksDir(ctxCwd);
	const logPath = join(dir, `${jobId}.log`);
	const statusPath = join(dir, `${jobId}.status.json`);

	// Log is written by pumping pipe chunks so we can cap its size: everything
	// up to MAX_LOG_BYTES goes to the file; after that a rolling in-memory tail
	// (last LOG_TAIL_KEEP bytes) is buffered and flushed after a marker when
	// the task ends. Peak disk usage is bounded at ~MAX_LOG_BYTES + tail.
	let logFd: number | undefined;
	try {
		logFd = openSync(logPath, "a");
	} catch (e) {
		return { error: `Could not open log ${logPath}: ${(e as Error).message}` };
	}

	let written = 0;
	let truncated = false;
	let tailSize = 0;
	const tailChunks: Buffer[] = [];

	const pump = (chunk: Buffer) => {
		if (written < MAX_LOG_BYTES) {
			try { writeSync(logFd!, chunk); } catch { /* disk full etc; keep draining */ }
			written += chunk.length;
		} else {
			truncated = true;
			tailChunks.push(chunk);
			tailSize += chunk.length;
			while (tailSize > LOG_TAIL_KEEP && tailChunks.length > 1) {
				const drop = tailChunks.shift()!;
				tailSize -= drop.length;
			}
		}
	};

	let proc: ChildProcess;
	try {
		// detached:true => new session/process group so we can kill the tree
		// (most long commands spawn children we must reap on abort).
		// stdio -> pipes that we pump to the log; the model never sees output.
		proc = spawn(spec.command, spec.args, {
			cwd: spec.cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: spec.env,
		});
	} catch (e) {
		try { if (logFd !== undefined) closeSync(logFd); } catch {}
		return { error: `Failed to spawn "${spec.command}": ${(e as Error).message}` };
	}

	if (!proc.pid) {
		proc.on("error", () => {
			try { if (logFd !== undefined) closeSync(logFd); } catch {}
		});
		return { error: `"${spec.command}" spawn produced no pid (command not found or cwd "${spec.cwd}" invalid?)` };
	}

	// Drain stdout/stderr into the capped log. The child blocks if we don't
	// read, so these listeners must never throw.
	const drain = (stream: NodeJS.ReadableStream | null) => {
		if (!stream) return;
		stream.on("data", (d: Buffer) => pump(d));
		stream.on("error", () => { /* e.g. EPIPE on kill; keep going */ });
	};
	drain(proc.stdout);
	drain(proc.stderr);

	let resolveExit!: (code: number | null) => void;
	const exitPromise = new Promise<number | null>((r) => { resolveExit = r; });

	const job: Job = {
		jobId,
		sessionId: ctx?.sessionManager?.getSessionId(),
		bridgeOwner: jobBridgeOwner,
		label: spec.label,
		commandLine: `${spec.command} ${spec.args.join(" ")}`.trim(),
		cwd: spec.cwd,
		logPath, statusPath,
		proc, pid: proc.pid, status: "running", exitCode: null, startTs: Date.now(),
		exitPromise, notifyOnExit, errorRegex: spec.errorRegex, ctx,
		logTruncated: false, failSignature: false,
		/** Verdict override regex (null = built-in default). */
		failRegex: spec.failRegex,
	};

	// 'close' (not 'exit') fires after the stdio streams are fully drained, so
	// flushing the log here can't lose buffered output.
	proc.on("close", (code, signal) => {
		job.endTs = Date.now();
		job.exitCode = code;
		// A non-null signal means we killed it (task_stop / abort).
		job.status = signal ? "stopped" : (code === 0 ? "success" : "error");

		// Safety net: wrappers that swallow make's exit status (e.g. a script
		// ending with `BUILD_EXIT=$?` — an assignment exits 0) can exit 0 on a
		// clearly failed build. If we exited 0 but the log tail matches a
		// strong fatal signature, treat the task as FAILED.
		if (job.status === "success") {
			const re = job.failRegex ?? DEFAULT_FAIL_RE;
			if (re) {
				const tail = tailText(job.logPath, FAIL_SCAN_BYTES);
				if (tail.split(/\r?\n/).some((l) => re.test(l))) {
					job.status = "error";
					job.failSignature = true;
				}
			}
		}

		if (truncated) {
			try {
				const marker = Buffer.from(
					`\n\n[log truncated: exceeded ${MAX_LOG_BYTES} bytes; kept the first ~${Math.round(MAX_LOG_BYTES / 1024 / 1024)} MB and the last ~${Math.round(tailSize / 1024)} KB]\n\n`,
				);
				writeSync(logFd!, marker);
				for (const c of tailChunks) writeSync(logFd!, c);
			} catch { /* best-effort */ }
		}
		try { if (logFd !== undefined) closeSync(logFd); } catch {}
		job.logTruncated = truncated;

		resolveExit(code);
		persistStatus(job);

		if (job.notifyOnExit) {
			// Ask pi directly whether the agent is idle instead of inferring it.
			// ctx.isIdle() is pi's own state (!agentRunActive && !compacting), so
			// it cannot drift the way an event-derived flag can. Only push when
			// idle: a push delivered mid-turn is queued behind the turn and read
			// whenever that turn ends — possibly hours later, stale. Otherwise
			// hold the completion until the agent_settled boundary.
			const idle = job.ctx ? job.ctx.isIdle() : !agentBusy;
			if (idle) pi_send(job);
			else pendingNotify.add(job);
		}
		publishJobs();
	});
	jobs.set(jobId, job);
	publishJobs();
	updateTailLinks(dir, jobId);
	return { job };
}

// ===========================================================================
// Extension factory
// ===========================================================================

export default function tediousTaskExtension(pi: ExtensionAPI) {
	const bridge = new PiJobStateWriter();
	const bridgeOwner = randomUUID();
	jobBridgeOwner = bridgeOwner;
	let bridgeSession: string | undefined;
	let bridgeActive = false;
	// Cover the notification-to-next-turn handoff without an indefinite waiting lease.
	const sentNotifications = new Map<string, number>();
	const bridgeCounts = (): PiJobCounts => {
		const mine = [...jobs.values()].filter((j) => j.sessionId === bridgeSession && j.bridgeOwner === bridgeOwner);
		const running = mine.filter((j) => j.status === "running");
		const auto = running.filter((j) => j.notifyOnExit);
		const pending = mine.filter((j) => j.notifyOnExit && (
			(pendingNotify.has(j) && (!NOTIFY_TTL_MS || !j.endTs || Date.now() - j.endTs <= NOTIFY_TTL_MS)) ||
			Date.now() < (sentNotifications.get(j.jobId) ?? 0)
		));
		return { phase: bridgeActive ? "active" : "idle", running: running.length, autoWake: auto.length,
			completionPending: pending.length, oldestStartedAt: auto.length ? Math.min(...auto.map((j) => j.startTs)) : 0 };
	};
	publishJobs = () => bridge.update(bridgeCounts());
	pi.on("session_start", async (_event, ctx) => {
		bridgeSession = ctx.sessionManager.getSessionId();
		bridgeActive = !ctx.isIdle();
		const pane = process.env.HERDR_PANE_ID;
		const socket = process.env.HERDR_SOCKET_PATH ?? process.env.HERDR_SOCKET ?? join(homedir(), ".config/herdr/herdr.sock");
		if (process.env.HERDR_ENV === "1" && pane) {
			bridge.start({ socket, pane, sessionId: bridgeSession, sessionPath: ctx.sessionManager.getSessionFile() }, bridgeCounts);
		}
	});
	// Only the explicit automatic-nudge envelope is conditional. Ordinary human
	// messages and task tell never pass through this gate. Check at the receiver
	// too, closing the race after Shepherdr checks but before input reaches Pi.
	pi.on("input", async (event, ctx) => {
		const match = /^\[\[shepherdr-auto-nudge:([0-9a-f-]{36}:\d+)\]\]\n([\s\S]*)$/.exec(event.text);
		if (!match) return;
		if (!bridge.accepts(match[1], bridgeCounts(), !ctx.isIdle())) return { action: "handled" as const };
		return { action: "transform" as const, text: match[2] };
	});
	pi.on("tool_execution_end", async () => publishJobs());
	pi_send = (job: Job) => {
		if (job.sessionId !== bridgeSession || job.bridgeOwner !== bridgeOwner) return;
		sentNotifications.set(job.jobId, Date.now() + 30_000);
		publishJobs();
		pi.sendUserMessage(summarize(job), { deliverAs: "followUp" });
	};

	// Idle gate: track whether an agent loop is running. Completions that land
	// mid-turn are held in pendingNotify and released here.
	//
	// IMPORTANT: never push from inside the agent_settled dispatch. While that
	// handler runs pi keeps _isEmittingAgentSettled = true, and sendUserMessage
	// then routes the prompt into _deferredSettledActions instead of starting a
	// turn. Those deferred actions are only drained by a LATER settle, so the
	// notification would sit in the Follow Up queue until the user typed
	// something. flushPending therefore waits for a genuinely idle session
	// (ctx.isIdle()), retrying briefly while a run is still winding down.
	let flushTimer: NodeJS.Timeout | undefined;
	const flushPending = (ctx: IdleProbe | undefined, attempt = 0): void => {
		if (pendingNotify.size === 0) return;
		if (flushTimer) return; // a flush is already scheduled
		const delay = attempt === 0 ? 25 : Math.min(25 * attempt, 250);
		flushTimer = setTimeout(() => {
			flushTimer = undefined;
			// Still running (or still inside the settle dispatch, which also
			// reports not-idle)? Retry shortly, bounded so we never spin.
			if (ctx && !ctx.isIdle() && attempt < 12) {
				flushPending(ctx, attempt + 1);
				return;
			}
			const ready = [...pendingNotify].filter((job) => {
				if (!job.notifyOnExit) return false;
				if (NOTIFY_TTL_MS > 0 && job.endTs && Date.now() - job.endTs > NOTIFY_TTL_MS) {
					// Stale: the agent has moved on. Drop instead of waking it.
					return false;
				}
				return true;
			});
			pendingNotify.clear();
			for (const job of ready) pi_send(job);
		}, delay);
		flushTimer.unref?.();
	};

	pi.on("agent_start", async () => {
		agentBusy = true;
		bridgeActive = true;
		sentNotifications.clear();
		publishJobs();
	});
	pi.on("agent_settled", async (_event, ctx) => {
		agentBusy = false;
		bridgeActive = false;
		publishJobs();
		flushPending(ctx);
	});

	// Backstop: if agent_settled never fires for a run, flush at the next turn
	// boundary instead, so a held completion can never be stranded. A push from
	// here lands while a turn IS running, so pi queues it as a followUp that the
	// loop consumes at the end of that turn — correct, not stranded.
	pi.on("before_agent_start", async (_event, ctx) => {
		agentBusy = true;
		bridgeActive = true;
		publishJobs();
		flushPending(ctx);
	});

	// ---- bash guidance patch ----------------------------------------------
	// The built-in bash tool already says not to block, but it never names
	// `sleep`. `toolGuidelines` is a mutable prompt section keyed by tool name,
	// so the rule lands next to the tool it applies to without owning it, and
	// (unlike a forced systemPrompt) it keeps the prompt incremental.
	pi.on("before_agent_start", async (event) => {
		if (!SLEEP_REWRITE_ENABLED) return;
		try {
			const gl = event.systemPromptOptions.toolGuidelines;
			if (gl && Array.isArray(gl.bash) && !gl.bash.includes(SLEEP_GUIDANCE)) {
				gl.bash = [...gl.bash, SLEEP_GUIDANCE];
			}
		} catch { /* rendering guidance is best-effort */ }
	});

	// ---- sleep rewrite: keep the turn free ---------------------------------
	// A blocking `sleep 600` owns the agent's only tool slot for ten minutes:
	// no other work, and a steering message just sits in the queue until the
	// sleep ends. Rewriting the command in place turns that wait into a
	// detached background process and lets the tool batch resolve at once, so
	// the run ends and the user can steer or follow up immediately.
	//
	// This is a deliberate, narrow mutation of another tool's arguments, so it
	// is heavily guarded (see detectRewritableSleep): only a whole-command
	// sleep, or an `&&` chain of nothing but sleeps, at or above the
	// threshold, and never anything containing a shell metacharacter.
	pi.on("tool_call", async (event) => {
		if (!SLEEP_REWRITE_ENABLED) return;
		if (event.toolName !== "bash") return;
		if (event.parentToolCallId) return; // don't rewrite a nested/codemode call
		const input = event.input as { command?: unknown };
		if (typeof input.command !== "string") return;
		const hit = detectRewritableSleep(input.command);
		if (!hit) return;
		const original = input.command;
		input.command = buildDetachedSleepCommand(hit.seconds);
		rememberSleepRewrite(event.toolCallId, hit.seconds);
		sleepRewriteLog(original, hit.seconds);
	});

	// Annotate the bash result so the model knows the wait is detached, how long
	// is left, and how to block on it properly if it really must.
	pi.on("tool_result", async (event) => {
		if (event.toolName !== "bash") return;
		const rec = sleepRewrites.get(event.toolCallId);
		if (!rec) return;
		sleepRewrites.delete(event.toolCallId);
		return {
			content: [
				...(event.content ?? []),
				{ type: "text" as const, text: sleepRewriteNote(rec.seconds, rec.startedAt) },
			],
		};
	});

	// ---- task -------------------------------------------------------------
	pi.registerTool({
		name: "task",
		label: "Task (async)",
		description:
			"Start a LONG-RUNNING command in the BACKGROUND (builds, clones, migrations, test suites, flashes, rsyncs — anything slow). ASYNC BY DEFAULT: returns {jobId, log} immediately and you are WOKEN with a completion message when it finishes — delivered at the next idle moment, so it is never queued behind a long turn — so after starting, move on to other work and do NOT call task_wait. Output goes to a log file, NOT the conversation. WHAT to run (mutually exclusive, preset wins): (1) preset — a named shortcut the user configured in tasks.json; (2) command + args + cwd — anything else, including repo-local scripts like './build.sh'. Do NOT use this for quick commands — that's the bash tool.",
		promptSnippet: "Run long-running commands (builds, clones, migrations, suites) in the background; output is logged to a file, not returned.",
		promptGuidelines: [
			"ASYNC IS THE DEFAULT AND PREFERRED MODE: once `task` returns a jobId, continue with other work — the completion message wakes you automatically (at the end of the turn in progress, if the task finishes mid-turn).",
			"Do NOT call task_wait right after task; that blocks you for no benefit.",
			"Use `task` for anything that may take more than a few seconds; use bash for quick commands.",
			"Prefer `preset` over constructing a raw command — it's what the user configured.",
			"Never cat/tail the log file yourself — `task_status` and the completion message already extract failures.",
			"Check `task_list` to see what's already in flight before starting more work.",
		],
		parameters: Type.Object({
			preset: Type.Optional(Type.String({
				description: "Named shortcut from tasks.json, e.g. 'buildroot', 'docker', 'clone-tree'. Wins over command.",
			})),
			command: Type.Optional(Type.String({
				description: "Command to run, e.g. 'git', 'docker', './build.sh', '/abs/path/tool'. Path-like commands are resolved against cwd and must be executable. Ignored if preset is set.",
			})),
			args: Type.Optional(Type.Array(Type.String(), {
				description: "Arguments for `command`, e.g. ['clone','--depth','1','<url>']. Ignored if preset is set.",
			})),
			cwd: Type.Optional(Type.String({
				description: "Working directory. Defaults to project cwd. ~ is expanded. Ignored if preset is set.",
			})),
			error_regex: Type.Optional(Type.String({
				description: "Optional failure-signature regex (case-insensitive) to extract the error excerpt for this task. Presets may define their own.",
			})),
			fail_regex: Type.Optional(Type.String({
				description: "Optional regex: if the log matches it, the task is marked FAILED even when it exits 0 (catches build wrappers that swallow make's exit status). Defaults to strong built-in make-fatal patterns; set to \"\" to disable.",
			})),
			async_notify: Type.Optional(Type.Boolean({
				description: "true (default): wake me with a completion message when done. false: I will call task_wait to block.",
			})),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const spec = resolveTaskSpec(params, ctx.cwd, ctx.isProjectTrusted());
			const notify = params.async_notify ?? true;


			const r = startTask(ctx.cwd, spec, notify, ctx);
			if ("error" in r) {
				throw new Error(r.error);
			}
			const j = r.job;
			return {
				content: [{ type: "text", text: JSON.stringify({
					jobId: j.jobId, status: "running", command: j.commandLine, cwd: j.cwd,
					log: j.logPath,
					tail: join(tasksDir(ctx.cwd), "current.log"),
					global_tail: GLOBAL_TAIL_LINK,
					tail_hint: "tail -F <tail> follows whatever task started last",
					notify_on_exit: notify,
				}) }],
				details: { jobId: j.jobId, log: j.logPath },
			};
		},
	});

	// ---- task_wait --------------------------------------------------------
	pi.registerTool({
		name: "task_wait",
		label: "Task Wait",
		description:
			"Block the current turn until background task <jobId> finishes, then return its result. DISCOURAGED — the async completion message is the normal flow. Only use when the user EXPLICITLY asked you to wait/block AND you have no other work to do meanwhile. Requires a `reason`. On Esc/abort the task is killed unless stop_on_abort=false (then it keeps running and the async notification fires later).",
		promptSnippet: "Block until a background task finishes and return its result inline.",
		promptGuidelines: [
			"Avoid. The async completion message already wakes you when the task finishes.",
			"Call only on explicit user request to wait, with no other work available.",
			"Do not call task_wait and task_status for the same job — pick one.",
		],
		parameters: Type.Object({
			jobId: Type.String({ description: "Job id returned by task" }),
			reason: Type.String({
				description: "Why blocking is necessary, e.g. 'user explicitly asked to wait and there is no other work to do'.",
			}),
			timeout_ms: Type.Optional(Type.Number({
				description: "Max time to wait in ms. Default 7200000 (2h). On timeout the task keeps running and (if not claimed) you get notified later.",
			})),
			stop_on_abort: Type.Optional(Type.Boolean({
				description: "If the wait is cancelled (Esc), kill the task. Default true.",
			})),
		}),
		async execute(_id, params, signal, _onUpdate, _ctx) {
			const job = jobs.get(params.jobId);
			if (!job) throw new Error(`No such job: ${params.jobId}`);
			if (job.status !== "running") {
				// Claim the notification even though the job already finished: the
				// exit callback may have armed the grace timer moments ago (the task
				// exited while the model was still composing this tool call).
				// Without this, that timer finds notifyOnExit still true and pushes
				// a notification that this inline result has already superseded.
				job.notifyOnExit = false;
				return { content: [{ type: "text", text: summarize(job) + WAIT_SUPERSEDES_NOTE }], details: {} };
			}

			const stopOnAbort = params.stop_on_abort ?? true;
			const timeoutMs = params.timeout_ms ?? 7_200_000;

			// Claim the notification so the exit callback doesn't double-deliver.
			const wasNotifying = job.notifyOnExit;
			job.notifyOnExit = false;

			const onAbort = () => {
				if (stopOnAbort) killJob(job);
				else job.notifyOnExit = wasNotifying; // give it back; async path resumes
				publishJobs();
			};
			// The listener belongs on the AbortSignal parameter (signal), NOT on
			// ctx.abort — that is the abort() *function*, so registering there was a
			// silent no-op and aborting a wait never reaped the task.
			signal?.addEventListener("abort", onAbort);

			let timer: NodeJS.Timeout | undefined;
			const timerPromise = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), timeoutMs); });

			try {
				const result = await Promise.race([job.exitPromise.then(() => "exit" as const), timerPromise]);
				if (result === "timeout" && job.status === "running") {
					// Timeout: release the claim so the async path can still notify.
					job.notifyOnExit = wasNotifying;
					return {
						content: [{ type: "text", text: `Task ${job.jobId} still running after ${Math.round(timeoutMs / 1000)}s. It continues in the background; you'll be notified on completion. Use task_status to check.` }],
						details: {},
					};
				}
				return { content: [{ type: "text", text: summarize(job) + WAIT_SUPERSEDES_NOTE }], details: {} };
			} finally {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		},
	});

	// ---- task_status ------------------------------------------------------
	pi.registerTool({
		name: "task_status",
		label: "Task Status",
		description:
			"Check the status of a background task. Cheap. Returns {status: running|success|error|stopped}. On failure includes a focused excerpt and the log path. On running, optionally include last N lines (default 0 = none).",
		promptSnippet: "Cheap status check for a background task; returns minimal output, with a failure excerpt only on failure.",
		promptGuidelines: [
			"Prefer this over reading the log file directly.",
			"On failure, read the excerpt; only open the full log if the excerpt is insufficient.",
		],
		parameters: Type.Object({
			jobId: Type.String({ description: "Job id returned by task" }),
			tail_lines: Type.Optional(Type.Number({
				description: "Include this many lines from the end of the log (only when running or failed). Default 0.",
			})),
		}),
		async execute(_id, params, _signal, _onUpdate, _ctx) {
			const job = jobs.get(params.jobId);
			if (!job) {
				// Try recovery from a persisted status file (e.g. after restart).
				const dir = tasksDir(process.cwd());
				const sp = join(dir, `${params.jobId}.status.json`);
				if (existsSync(sp)) {
					try {
						const st = JSON.parse(readFileSync(sp, "utf8"));
						const lp = st.logPath ?? join(dir, `${params.jobId}.log`);
						return { content: [{ type: "text", text: `Job ${params.jobId} not in memory. Last known status: ${st.status} (exit ${st.exitCode}). Log: ${lp}` }], details: {} };
					} catch { /* fall through */ }
				}
				throw new Error(`No such job: ${params.jobId}`);
			}

			const tail = params.tail_lines ?? 0;
			let body = summarize(job);
			if (tail > 0 && (job.status === "running" || job.status === "error")) {
				const text = tailText(job.logPath, Math.min(TAIL_BYTES, tail * 200));
				const lines = text.split(/\r?\n/).slice(-tail).join("\n");
				body += `\n\n--- last ${tail} lines ---\n${lines}`;
			}
			return {
				content: [{ type: "text", text: body }],
				details: { jobId: job.jobId, status: job.status, log: job.logPath },
			};
		},
	});

	// ---- task_stop --------------------------------------------------------
	pi.registerTool({
		name: "task_stop",
		label: "Task Stop",
		description: "Kill a running background task (whole process group). Returns final status. No-op if already finished.",
		promptSnippet: "Kill a running background task.",
		parameters: Type.Object({
			jobId: Type.String({ description: "Job id returned by task" }),
		}),
		async execute(_id, params, _signal, _onUpdate, _ctx) {
			const job = jobs.get(params.jobId);
			if (!job) throw new Error(`No such job: ${params.jobId}`);
			if (job.status === "running") {
				killJob(job, "SIGTERM");
				// Give it a moment, then ensure reaped.
				await new Promise((r) => setTimeout(r, 500));
				if (job.status === "running") killJob(job, "SIGKILL");
			}
			return { content: [{ type: "text", text: summarize(job) }], details: { jobId: job.jobId, status: job.status } };
		},
	});

	// ---- task_list --------------------------------------------------------
	pi.registerTool({
		name: "task_list",
		label: "Task List",
		description:
			"List background tasks known to this session (running and finished). Cheap. Use when the user says 'just run it' without a preset, or to check what's in flight before starting more work.",
		promptSnippet: "List background tasks (running and finished) with id, label, status, and log path.",
		promptGuidelines: [
			"Call this instead of guessing job ids.",
			"Use task_status for detail on one job; this is the overview.",
		],
		parameters: Type.Object({}),
		async execute(_id, _params, _signal, _onUpdate, _ctx) {
			if (jobs.size === 0) {
				return { content: [{ type: "text", text: "No background tasks in this session yet." }], details: {} };
			}
			const lines = [...jobs.values()].map((j) => {
				const secs = Math.round(((j.endTs ?? Date.now()) - j.startTs) / 1000);
				return `- ${j.jobId}  ${j.status.padEnd(8)}  ${secs}s  ${shortLabel(j)}  (log: ${j.logPath})`;
			});
			return { content: [{ type: "text", text: `Background tasks:\n${lines.join("\n")}` }], details: {} };
		},
	});

	// ---- task_silence -----------------------------------------------------
	pi.registerTool({
		name: "task_silence",
		label: "Task Silence",
		description:
			"Stop background tasks from notifying you. Use this when you have finished reporting on a batch of tasks: completion notifications that have not been delivered yet are dropped, and jobs named here will never wake you again. Pass jobId to silence one job, or all:true to silence every task in the session. Running commands are NOT killed (use task_stop for that).",
		promptSnippet: "Suppress pending/future task completion notifications (does not kill the commands).",
		promptGuidelines: [
			"Call this after you have delivered your final summary for a batch of background tasks, so their late completions do not wake you with redundant acknowledgements.",
			"This only silences notifications; it does not stop the commands.",
		],
		parameters: Type.Object({
			jobId: Type.Optional(Type.String({ description: "Silence notifications for this job only." })),
			all: Type.Optional(Type.Boolean({ description: "Silence notifications for every task in this session." })),
		}),
		async execute(_id, params, _signal, _onUpdate, _ctx) {
			if (!params.jobId && !params.all) {
				throw new Error("Specify jobId to silence one task, or all:true to silence every task.");
			}
			const targets = params.all ? [...jobs.values()] : [jobs.get(params.jobId!)];
			if (!params.all && !targets[0]) throw new Error(`No such job: ${params.jobId}`);

			let silenced = 0;
			let dropped = 0;
			for (const job of targets) {
				if (!job) continue;
				job.notifyOnExit = false;
				if (pendingNotify.delete(job)) dropped++;
				silenced++;
			}
			return {
				content: [{ type: "text", text: `Silenced notifications for ${silenced} task(s); dropped ${dropped} pending notification(s). Running commands were left alone.` }],
				details: { silenced, dropped },
			};
		},
	});

	// ---- shutdown: reap any orphaned detached tasks -----------------------
	pi.on("session_shutdown", async () => {
		bridge.stop();
		bridgeSession = undefined;
		if (jobBridgeOwner === bridgeOwner) jobBridgeOwner = undefined;
		publishJobs = () => {};
		sentNotifications.clear();
		if (flushTimer) clearTimeout(flushTimer);
		flushTimer = undefined;
		// Pending completions are moot once the session is gone.
		pendingNotify.clear();
		for (const job of jobs.values()) {
			if (job.status === "running") {
				killJob(job, "SIGTERM");
			}
		}
	});
}
