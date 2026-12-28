import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'pi-tedious-task-smoke-'));
const agentDir = join(sandbox, 'agent');
const probe = join(sandbox, 'probe.ts');
const resultFile = join(sandbox, 'tools.json');
const env = { ...process.env, HOME: sandbox, XDG_CONFIG_HOME: join(sandbox, 'config'), PI_OFFLINE: '1' };
delete env.HERDR_ENV;

function pi(args, input = '') {
  const run = spawnSync('pi', ['--agent-dir', agentDir, ...args], {
    cwd: sandbox, env, input, encoding: 'utf8', timeout: 15_000,
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return run.stdout + run.stderr;
}

try {
  pi(['install', root]);
  writeFileSync(probe, `
    import { writeFileSync } from 'node:fs';
    export default function (pi) {
      pi.on('session_start', () => {
        const names = pi.getAllTools().map(tool => tool.name);
        writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(names));
      });
    }
  `);
  const output = pi([
    '--mode', 'rpc', '--no-session', '--offline', '--no-context-files',
    '--no-skills', '--no-themes', '--no-prompt-templates', '-e', probe,
  ], '{"type":"get_state"}\n');
  assert.doesNotMatch(output, /Failed to load extension|Extension error/i);
  const tools = JSON.parse(readFileSync(resultFile, 'utf8'));
  for (const name of ['task', 'task_list', 'task_status', 'task_stop', 'task_silence', 'task_wait']) {
    assert.ok(tools.includes(name), `Missing tool: ${name}\n${output}`);
  }
  console.log('Installed the local Pi package and verified all six task tools.');
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
