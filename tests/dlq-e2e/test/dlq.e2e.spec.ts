import { randomUUID } from 'node:crypto';
import { startResourceStack } from './helpers/resource-stack';

const amqp = require('amqplib');

async function until<T>(check: () => Promise<T | undefined>, description: string): Promise<T> {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

describe('dead-letter management', () => {
  let stack: Awaited<ReturnType<typeof startResourceStack>>;
  let connection: any;
  let channel: any;

  beforeAll(async () => {
    stack = await startResourceStack({ withApproval: false, suite: 'dlq-e2e' });
    connection = await amqp.connect(stack.rabbitUri);
    channel = await connection.createChannel();
  }, 120000);

  afterAll(async () => {
    await channel?.close();
    await connection?.close();
    await stack?.close();
  });

  async function park(): Promise<string> {
    const messageId = randomUUID();
    channel.publish(stack.exchange, 'dlq.e2e', Buffer.from(JSON.stringify({ messageId })), { messageId, persistent: true });
    const original = await until(() => channel.get(stack.sourceQueue, { noAck: false }).then((msg) => msg || undefined), 'source delivery');
    channel.nack(original, false, false);
    const observer = await until(() => channel.get(stack.observerQueue, { noAck: false }).then((msg) => msg || undefined), 'observer delivery');
    channel.ack(observer);
    return until(async () => {
      const list = await stack.request('GET', '/admin/dlq/messages', 'admin');
      return list.items.find((item) => item.messageId === messageId)?.id;
    }, 'parked message');
  }

  it('parks a failed delivery and redrives only the original queue', async () => {
    const id = await park();
    const result = await stack.request('POST', '/admin/dlq/messages/redrive', 'admin', { ids: [id] });
    expect(result.results[0]).toMatchObject({ id, status: 'redriven' });
    const delivered = await until(() => channel.get(stack.sourceQueue, { noAck: false }).then((msg) => msg || undefined), 'redrive');
    channel.ack(delivered);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await channel.get(stack.sourceQueue, { noAck: false })).toBe(false);
    expect(await channel.get(stack.observerQueue, { noAck: false })).toBe(false);
  }, 90000);

  it('discards messages and reports bulk redrive progress', async () => {
    const discarded = await park();
    const result = await stack.request('POST', '/admin/dlq/messages/discard', 'admin', { ids: [discarded], note: 'test' });
    expect(result.results[0]).toMatchObject({ id: discarded, status: 'discarded' });
    await park();
    await park();
    const job = await stack.request('POST', '/admin/dlq/jobs/redrive', 'admin', { filter: { dlq: stack.dlqQueue } });
    expect(job.matched).toBe(2);
    const progress = await until(async () => {
      const value = await stack.request('GET', `/admin/dlq/jobs/${job.jobId}`, 'admin');
      return value.done + value.failed === value.matched ? value : undefined;
    }, 'bulk job completion');
    expect(progress).toMatchObject({ matched: 2, done: 2, failed: 0 });
  }, 120000);

  it('rejects non-admin access', async () => {
    await stack.request('GET', '/admin/dlq/messages', 'memberA', undefined, 403);
  });
});
