import { spawn as spawnProcess, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:net';
import * as amqp from 'amqplib';
import { startNotificationE2EStack, until } from './helpers/notification-e2e-stack';

let mockResourceEnv: Record<string, string>;
let mockResourceChild: ChildProcess;
let mockHook: string;
jest.mock('node:child_process', () => {
  const actual = jest.requireActual('node:child_process');
  return {
    ...actual,
    spawn: (command: string, args: string[], options: any) => {
      if (options?.env?.SERVICE_NAME === 'w-resource-management') {
        options.env.NODE_OPTIONS = `${options.env.NODE_OPTIONS ?? ''} --require=${mockHook}`;
        mockResourceEnv = options.env;
        mockResourceChild = actual.spawn(command, args, options);
        return mockResourceChild;
      }
      return actual.spawn(command, args, options);
    },
  };
});

jest.setTimeout(180_000);

describe('scheduled due-date reminders', () => {
  it('sends reminders, excludes ineligible tasks, deduplicates and handles a changed date', async () => {
    const faultDir = mkdtempSync(path.join(tmpdir(), 'due-reminder-e2e-'));
    mockHook = path.join(faultDir, 'hook.cjs');
    const armFile = path.join(faultDir, 'arm');
    const crashFile = path.join(faultDir, 'crashed');
    const callsFile = path.join(faultDir, 'calls');
    const callsArm = path.join(faultDir, 'calls-arm');
    writeFileSync(mockHook, `
      const fs = require('node:fs');
      const Collection = require(${JSON.stringify(require.resolve('mongoose'))}).mongo.Collection;
      const updateOne = Collection.prototype.updateOne;
      Collection.prototype.updateOne = function (...args) {
        if (this.collectionName === 'event_inbox' && fs.existsSync(${JSON.stringify(armFile)}) && !fs.existsSync(${JSON.stringify(crashFile)})) {
          fs.writeFileSync(${JSON.stringify(crashFile)}, String(process.pid));
          process.kill(process.pid, 'SIGKILL');
        }
        return updateOne.apply(this, args);
      };
      const findOne = Collection.prototype.findOne;
      Collection.prototype.findOne = async function (...args) {
        if (this.collectionName === 'event_inbox' && fs.existsSync(${JSON.stringify(callsArm)})) {
          fs.appendFileSync(${JSON.stringify(callsFile)}, process.pid + ':' + args[0]._id + '\\n');
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
        return findOne.apply(this, args);
      };
    `);
    const stack = await startNotificationE2EStack();
    let scheduler: ChildProcess | undefined;
    const extraChildren: ChildProcess[] = [];
    let rabbit: amqp.ChannelModel | undefined;
    try {
      const db = stack.mongoConn.db!;
      const today = new Date();
      today.setUTCSeconds(0, 0);
      const date = (days: number) => new Date(today.getTime() + days * 86_400_000).toISOString().slice(0, 10);
      const project = randomUUID();
      const completed = randomUUID();
      await db.collection('projects').insertMany([
        { _id: project as never, key: 'E2E', name: 'Reminder project', status: 'active', managerId: stack.users.pm.id, deletedAt: null },
        { _id: completed as never, key: 'END', name: 'Completed project', status: 'completed', managerId: stack.users.pm.id, deletedAt: null },
      ]);
      const tasks = [
        { id: randomUUID(), days: 3 }, { id: randomUUID(), days: 2 }, { id: randomUUID(), days: 1 },
        { id: randomUUID(), days: 4 }, { id: randomUUID(), days: 1, status: 'done' },
        { id: randomUUID(), days: 1, deleted: true }, { id: randomUUID(), days: 1, completed: true },
        { id: randomUUID(), days: 1, unassigned: true },
      ];
      await db.collection('tasks').insertMany(tasks.map((task, index) => ({
        _id: task.id as never, projectId: task.completed ? completed : project, number: index + 1,
        title: `Reminder ${index}`, status: task.status ?? 'todo', dueDate: date(task.days),
        assigneeId: task.unassigned ? null : stack.users.member.id, deletedAt: task.deleted ? new Date() : null,
      })));
      const jobId = randomUUID();
      await db.collection('scheduler_jobs').insertOne({
        _id: jobId as never, name: 'e2e reminders', enabled: true, cron: '0 0 * * *', timezone: 'UTC',
        command: { queue: mockResourceEnv.RABBITMQ_QUEUE, target: 'w-resource-management', type: 'task.scan_due_soon', payload: { daysBefore: [3, 2, 1] } },
      });
      writeFileSync(armFile, 'armed');
      const crashed = once(mockResourceChild, 'exit');
      scheduler = spawnProcess(process.execPath, [path.resolve(__dirname, '../../../apps/w-job-scheduler/dist/main.js')], {
        env: { ...mockResourceEnv, SERVICE_NAME: 'w-job-scheduler' }, stdio: 'ignore',
      });
      const reminders = db.collection('task_due_reminders');
      const notifications = stack.notificationsCol;
      await crashed;
      expect(readFileSync(crashFile, 'utf8')).toBe(String(mockResourceChild.pid));
      expect(await db.collection('event_inbox').countDocuments({ routingKey: 'task.scan_due_soon' })).toBe(0);
      expect(await reminders.countDocuments({ taskId: { $in: tasks.map((task) => task.id) } })).toBe(4);
      const resourcePath = path.resolve(__dirname, '../../../apps/w-resource-management/dist/main.js');
      const restart = spawnProcess(process.execPath, [resourcePath], { env: mockResourceEnv, stdio: 'ignore' });
      extraChildren.push(restart);
      await until(async () => (await db.collection('event_inbox').countDocuments({ routingKey: 'task.scan_due_soon' })) === 1, 'crashed command redelivered', 60_000);
      await until(async () => (await reminders.countDocuments({ taskId: { $in: tasks.map((task) => task.id) } })) === 4, 'four reminder records', 60_000);
      await until(async () => (await notifications.countDocuments({ template: 'task.due_soon' })) === 7, 'seven notifications', 60_000);
      const emitted = await db.collection('event_outbox').find({ routingKey: 'task.due_soon' }).toArray();
      for (const event of emitted) {
        expect(event.envelope.data).not.toHaveProperty('lastDueReminderAt');
        expect(event.envelope.data).not.toHaveProperty('dueReminderLockSeq');
        expect(event.envelope.data).not.toHaveProperty('writeLockSeq');
      }
      const initial = await notifications.find({ template: 'task.due_soon' }).toArray();
      for (const notification of initial) {
        expect(notification.content.vi.title).toBe('Task sắp đến hạn');
        expect(notification.content.en.title).toBe('Task due soon');
        expect([stack.users.pm.id, stack.users.member.id]).toContain(notification.userId);
      }
      for (const [index, task] of tasks.slice(0, 3).entries()) {
        expect(await reminders.countDocuments({ taskId: task.id })).toBe(1);
        const recipients = initial.filter((item) => item.params.taskKey === `E2E-${index + 1}`).map((item) => item.userId).sort();
        expect(recipients).toEqual([stack.users.pm.id, stack.users.member.id].sort());
      }
      expect(initial.filter((item) => item.params.taskKey === 'E2E-8').map((item) => item.userId)).toEqual([stack.users.pm.id]);
      for (const task of tasks.slice(3, 7)) {
        expect(await reminders.countDocuments({ taskId: task.id })).toBe(0);
      }
      expect(await reminders.countDocuments({ taskId: tasks[7].id })).toBe(1);
      rabbit = await amqp.connect(mockResourceEnv.RABBITMQ_URI);
      const channel = await rabbit.createConfirmChannel();
      const original = await until(() => db.collection('event_outbox').findOne({ source: 'w-job-scheduler', kind: 'command', 'envelope.pattern': 'task.scan_due_soon', 'envelope.target': 'w-resource-management', destination: mockResourceEnv.RABBITMQ_QUEUE }), 'scheduled due-reminder command');
      expect(original?.envelope.target).toBe('w-resource-management');
      expect(original?.destination).toBe(mockResourceEnv.RABBITMQ_QUEUE);
      const publish = async (envelope: any) => {
        channel.sendToQueue(mockResourceEnv.RABBITMQ_QUEUE, Buffer.from(JSON.stringify({ pattern: envelope.pattern, data: envelope })), {
          persistent: true, contentType: 'application/json', messageId: envelope.id,
          correlationId: envelope.correlationId, headers: { 'x-rmq-command': 1, 'x-command-version': 1 },
        });
        await channel.waitForConfirms();
      };
      await publish(original!.envelope);
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const healthPort = (server.address() as { port: number }).port;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      const second = spawnProcess(process.execPath, [resourcePath], {
        env: { ...mockResourceEnv, PORT: String(port), HEALTH_PORT: String(healthPort), SERVICE_INSTANCE_ID: randomUUID() }, stdio: 'ignore',
      });
      extraChildren.push(second);
      await until(async () => (await channel.checkQueue(mockResourceEnv.RABBITMQ_QUEUE)).consumerCount >= 2, 'two resource consumers', 30_000);
      const extraTask = randomUUID();
      await db.collection('tasks').insertOne({ _id: extraTask as never, projectId: project, number: 9, title: 'Concurrent', status: 'todo', dueDate: date(3), assigneeId: stack.users.member.id, deletedAt: null });
      const concurrent = { ...original!.envelope, id: randomUUID() };
      writeFileSync(callsArm, 'armed');
      await Promise.all([publish(concurrent), publish(concurrent)]);
      await until(async () => {
        try { return new Set(readFileSync(callsFile, 'utf8').trim().split('\n').filter((line) => line.endsWith(`:${concurrent.id}`)).map((line) => line.split(':')[0])).size === 2; } catch { return false; }
      }, 'same envelope received by two processes', 30_000);
      await until(async () => db.collection('event_inbox').findOne({ _id: `w-resource-management:${concurrent.id}` as never }), 'concurrent command processed', 30_000);
      await until(async () => (await notifications.countDocuments({ template: 'task.due_soon' })) === 9, 'concurrent notification', 30_000);
      expect(await reminders.countDocuments({ taskId: extraTask })).toBe(1);
      expect(await db.collection('event_inbox').countDocuments({ _id: `w-resource-management:${original!.envelope.id}` as never })).toBe(1);
      const poison = { ...original!.envelope, id: randomUUID(), version: 999 };
      await publish(poison);
      await until(async () => (await channel.checkQueue(mockResourceEnv.RABBITMQ_DLQ)).messageCount > 0, 'poison command in DLQ', 30_000);
      const dead = await channel.get(mockResourceEnv.RABBITMQ_DLQ, { noAck: true });
      expect(dead && JSON.parse(dead.content.toString()).data.id).toBe(poison.id);
      const rerun = async () => {
        await db.collection('scheduler_jobs').updateOne({ _id: jobId as never }, { $unset: { lastScheduledAt: '' } });
        await until(async () => (await db.collection('scheduler_jobs').findOne({ _id: jobId as never }))?.lastScheduledAt, 'scheduler rerun');
      };
      await rerun();
      await until(async () => (await db.collection('event_inbox').countDocuments({ routingKey: 'task.scan_due_soon' })) >= 3, 'rerun processed');
      expect(await notifications.countDocuments({ template: 'task.due_soon' })).toBe(9);
      await db.collection('tasks').updateOne({ _id: tasks[0].id as never }, { $set: { dueDate: date(2) } });
      await rerun();
      await until(async () => (await notifications.countDocuments({ template: 'task.due_soon' })) === 11, 'changed due date notifications');
    } finally {
      scheduler?.kill('SIGTERM');
      for (const child of extraChildren) child.kill('SIGTERM');
      await rabbit?.close();
      await stack.close();
      rmSync(faultDir, { recursive: true, force: true });
    }
  });
});
