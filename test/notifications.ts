import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import tediousTask from '../extensions/tedious_task.ts';

export default function (pi: ExtensionAPI) {
  pi.on('session_start', async () => {
    const hooks = new Map();
    const tools = new Map();
    const messages = [];
    let idle = false;
    const ctx = {
      cwd: process.cwd(),
      isIdle: () => idle,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => 'notification-test' },
    };
    const invoke = (tool: string, args: object) =>
      tools.get(tool).execute(tool, args, undefined, undefined, ctx);
    tediousTask({
      on: (event, handler) => hooks.set(event, handler),
      registerTool: (tool) => tools.set(tool.name, tool),
      sendMessage: (message, options) => messages.push({ message, options }),
      sendUserMessage: () => assert.fail('Completion must not impersonate the user'),
    } as ExtensionAPI);

    const start = (exitCode: number, notify?: boolean) => invoke('task', {
      command: process.execPath,
      args: ['-e', `setTimeout(() => process.exit(${exitCode}), 100)`],
      async_notify: notify,
    });
    const until = async (condition: () => boolean, message: string) => {
      const deadline = Date.now() + 3000;
      while (!condition() && Date.now() < deadline) await delay(10);
      assert.ok(condition(), message);
    };

    await hooks.get('session_start')({}, ctx);
    try {
      await hooks.get('agent_start')({}, ctx);
      const active = await start(0);
      const started = JSON.parse(active.content[0].text);
      assert.equal(started.notify_on_exit, true);
      assert.match(started.next_step, /end this turn/);
      const status = await invoke('task_status', { jobId: active.details.jobId });
      assert.equal(status.details.status, 'running');
      assert.match(status.content[0].text, /Do not poll/);
      await until(() => messages.length === 1, 'Busy run must get a completion before settling');
      assert.deepEqual(messages[0].options, { deliverAs: 'steer', triggerTurn: true });
      assert.equal(messages[0].message.customType, 'tedious-task-completion');
      assert.equal(messages[0].message.details.jobId, active.details.jobId);
      assert.match(messages[0].message.content, new RegExp(`Task ${active.details.jobId} succeeded`));
      await hooks.get('message_start')({ message: { role: 'custom', ...messages[0].message } }, ctx);

      idle = true;
      await hooks.get('agent_settled')({}, ctx);
      const failed = await start(3);
      await until(() => messages.length === 2, 'Idle run must get a completion');
      assert.deepEqual(messages[1].options, { deliverAs: 'steer', triggerTurn: true });
      assert.match(messages[1].message.content, new RegExp(`Task ${failed.details.jobId} FAILED`));

      const claimed = await start(0);
      await invoke('task_wait', { jobId: claimed.details.jobId, reason: 'Test inline result' });
      assert.equal(messages.length, 2, 'task_wait claims the completion');

      const quiet = await start(0, false);
      assert.match(JSON.parse(quiet.content[0].text).next_step, /notifications are disabled/);
      const silenced = await start(0);
      await invoke('task_silence', { jobId: silenced.details.jobId });
      for (const job of [quiet, silenced]) {
        const statusPath = job.details.log.replace(/\.log$/, '.status.json');
        await until(() => existsSync(statusPath), 'Suppressed job must finish');
      }
      assert.equal(messages.length, 2, 'Opted-out and silenced jobs must not notify');
    } finally {
      await hooks.get('session_shutdown')({}, ctx);
    }
    writeFileSync(join(process.cwd(), 'notifications.ok'), 'ok');
  });
}
