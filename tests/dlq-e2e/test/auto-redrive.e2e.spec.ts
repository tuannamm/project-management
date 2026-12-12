import { randomUUID } from 'node:crypto';
import { startResourceStack } from './helpers/resource-stack';

const amqp = require('amqplib');

async function until<T>(check: () => Promise<T | undefined>, description: string): Promise<T> {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

it('automatically retries, exhausts repeated failures, and excludes selected queues', async () => {
  const stack = await startResourceStack({ withApproval: false, autoRedrive: true, suite: 'dlq-auto-e2e' });
  const connection = await amqp.connect(stack.rabbitUri);
  const channel = await connection.createChannel();
  const fixed = new Set<string>();
  const attempts = new Map<string, number>();
  const effects = new Map<string, number>();
  try {
    const consume = (message: any) => {
      const id = message.properties.messageId;
      attempts.set(id, (attempts.get(id) ?? 0) + 1);
      if (fixed.has(id)) {
        effects.set(id, (effects.get(id) ?? 0) + 1);
        channel.ack(message);
      } else channel.nack(message, false, false);
    };
    await channel.consume(stack.autoQueue, consume, { noAck: false });
    await channel.consume(stack.sourceQueue, consume, { noAck: false });
    const publish = (queue: string) => {
      const id = randomUUID();
      channel.sendToQueue(queue, Buffer.from(JSON.stringify({ id })), { messageId: id, persistent: true });
      return id;
    };
    const list = async (id: string, status?: string) => {
      const response = await stack.request('GET', `/admin/dlq/messages${status ? `?status=${status}` : ''}`, 'admin');
      return response.items.find((item: any) => item.messageId === id && (!status || item.status === status));
    };

    const recovered = publish(stack.autoQueue);
    const parked = await until(() => list(recovered, 'parked'), 'first parked message');
    expect(parked).toMatchObject({ autoRedriveCount: 0, status: 'parked' });
    expect(parked.nextAutoRedriveAt).toBeTruthy();
    fixed.add(recovered);
    await until(async () => effects.get(recovered) === 1 ? true : undefined, 'automatic successful redrive');
    expect(attempts.get(recovered)).toBe(2);

    const failed = publish(stack.autoQueue);
    const exhausted = await until(() => list(failed, 'exhausted'), 'exhausted message');
    expect(exhausted).toMatchObject({ autoRedriveCount: 2, nextAutoRedriveAt: null });
    expect(attempts.get(failed)).toBe(3);
    const detail = await stack.request('GET', `/admin/dlq/messages/${exhausted.id}`, 'admin');
    expect(detail).toMatchObject({ status: 'exhausted', autoRedriveCount: 2, nextAutoRedriveAt: null });
    const summary = await stack.request('GET', '/admin/dlq/summary', 'admin');
    expect(summary.find((item: any) => item.dlq === stack.autoDlq).exhausted).toBeGreaterThanOrEqual(1);

    const excluded = publish(stack.sourceQueue);
    const excludedParked = await until(() => list(excluded, 'parked'), 'excluded message parked');
    expect(excludedParked).toMatchObject({ autoRedriveCount: 0, nextAutoRedriveAt: null });
    await new Promise((resolve) => setTimeout(resolve, 3500));
    expect(attempts.get(excluded)).toBe(1);
    expect(attempts.get(failed)).toBe(3);
    expect(effects.get(recovered)).toBe(1);
    expect((await list(excluded, 'parked')).id).toBe(excludedParked.id);
  } finally {
    await channel.close();
    await connection.close();
    await stack.close();
  }
}, 120000);
