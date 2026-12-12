import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CqrsModule, EventBus } from '@nestjs/cqrs';
import { Payload } from '@nestjs/microservices';
import { IsString } from 'class-validator';
import { DatabaseModule, getDatabaseConnectionToken, UnitOfWork } from '@lib-infrastructure/database';
import { BaseEvent, ConsumedEvent, EventConsumeModule, EventPublishModule, IntegrationEvent, resetDecoratedIntegrationEvents, type ConsumedEnvelope } from '@lib-infrastructure/events';
import { RabbitMQModule, RabbitMQService, startRabbitMQ } from '@lib-infrastructure/rabbitmq';
import type { Connection } from 'mongoose';
import { startResourceStack } from './helpers/resource-stack';

const amqp = require('amqplib');

class EventData {
  @IsString() value!: string;
}

async function until<T>(check: () => Promise<T | undefined>, description: string): Promise<T> {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

it('redrives through the real consumer inbox without repeating either business effect', async () => {
  const previousService = process.env.SERVICE_NAME;
  const stack = await startResourceStack({ withApproval: false, suite: 'dlq-inbox-e2e' });
  const apps: any[] = [];
  let broker: any;
  let failA = true;
  let attemptsA = 0;
  const acknowledgements: Record<string, number> = { a: 0, b: 0 };
  const serviceA = `${stack.eventQueue}-service-a`;
  const serviceB = `${stack.eventQueue}-service-b`;
  const queueB = `${stack.eventQueue}-b`;
  const pattern = 'dlqtest.completed';
  let eventId = '';
  try {
    broker = await amqp.connect(stack.rabbitUri);
    const channel = await broker.createChannel();
    const createConsumer = async (name: string, queue: string, key: 'a' | 'b') => {
      process.env.SERVICE_NAME = name;
      let connection: Connection;
      @Controller()
      class Consumer {
        constructor(private readonly uow: UnitOfWork) {}
        @ConsumedEvent({ type: 'dlqtest', action: 'completed', version: 1, data: EventData })
        async handle(@Payload() event: ConsumedEnvelope<EventData>) {
          if (key === 'a') attemptsA++;
          await connection.db!.collection('dlq_e2e_effects').insertOne(
            { consumer: key, eventId: event.id }, { session: this.uow.currentSession() },
          );
          if (key === 'a' && failA) throw new Error('Consumer A is intentionally failing');
        }
      }
      @Module({
        imports: [DatabaseModule.forRoot({ uri: stack.mongoUri }), RabbitMQModule.forRoot({
          uri: stack.rabbitUri, queue, exchange: stack.exchange, retryDelaysMs: [100, 200], prefetch: 1,
        }), EventConsumeModule.forRoot()],
        controllers: [Consumer],
      }) class ConsumerApp {}
      const app = await NestFactory.create(ConsumerApp, { logger: false, abortOnError: false });
      apps.push(app);
      await app.init();
      connection = app.get(getDatabaseConnectionToken());
      const server = app.get(RabbitMQService).server as any;
      const setup = server.setupChannel.bind(server);
      server.setupChannel = async (ch: any, callback: () => void) => {
        const ack = ch.ack.bind(ch);
        ch.ack = (msg: any, allUpTo?: boolean) => {
          if (JSON.parse(msg.content.toString()).data?.id === eventId) acknowledgements[key]++;
          return ack(msg, allUpTo);
        };
        return setup(ch, callback);
      };
      await startRabbitMQ(app);
      await channel.bindQueue(queue, stack.exchange, pattern);
      return connection;
    };
    const database = await createConsumer(serviceA, stack.eventQueue, 'a');
    await createConsumer(serviceB, queueB, 'b');

    resetDecoratedIntegrationEvents();
    @IntegrationEvent({ type: 'dlqtest', action: 'completed', version: 1, data: EventData })
    class TestEvent extends BaseEvent<EventData> {}
    process.env.SERVICE_NAME = `${stack.eventQueue}-publisher`;
    @Module({ imports: [CqrsModule.forRoot(), DatabaseModule.forRoot({ uri: stack.mongoUri }), RabbitMQModule.forRoot({
      uri: stack.rabbitUri, queue: `${stack.eventQueue}-publisher`, exchange: stack.exchange, retryDelaysMs: [],
    }), EventPublishModule.forRoot({ exchange: stack.exchange, relay: { intervalMs: 50, batchSize: 10, leaseMs: 5000 } }), EventPublishModule.forFeature([TestEvent])] })
    class PublisherApp {}
    const publisher = await NestFactory.create(PublisherApp, { logger: false, abortOnError: false });
    apps.push(publisher);
    await publisher.init();
    const event = new TestEvent({ value: 'one' });
    eventId = event.id;
    await publisher.get(UnitOfWork).run(async () => publisher.get(EventBus).publish(event));

    const id = await until(async () => {
      const list = await stack.request('GET', '/admin/dlq/messages', 'admin');
      return list.items.find((item: any) => item.messageId === event.id)?.id;
    }, 'consumer A message parked after retries');
    expect(attemptsA).toBeGreaterThanOrEqual(3);
    await until(async () => await database.db!.collection('dlq_e2e_effects').countDocuments({ consumer: 'b', eventId }) === 1 ? true : undefined, 'consumer B side effect');
    expect(await database.db!.collection('dlq_e2e_effects').countDocuments({ consumer: 'a', eventId })).toBe(0);

    failA = false;
    const redrive = await stack.request('POST', '/admin/dlq/messages/redrive', 'admin', { ids: [id] });
    expect(redrive.results[0]).toMatchObject({ id, status: 'redriven' });
    await until(async () => acknowledgements.a >= 1 ? true : undefined, 'redriven event acknowledged');
    const conflict = await stack.request('POST', '/admin/dlq/messages/redrive', 'admin', { ids: [id] });
    expect(conflict.results[0]).toMatchObject({ id, status: 'failed', error: { statusCode: 409, code: 'INVALID_STATUS' } });

    channel.sendToQueue(stack.eventQueue, Buffer.from(JSON.stringify({ pattern, data: event })), {
      messageId: event.id, correlationId: event.correlationId, contentType: 'application/json', headers: { 'x-rmq-event': 1, 'x-event-version': 1 },
    });
    await until(async () => acknowledgements.a >= 2 ? true : undefined, 'duplicate acknowledged by inbox');
    expect(await database.db!.collection('dlq_e2e_effects').countDocuments({ consumer: 'a', eventId })).toBe(1);
    expect(await database.db!.collection('dlq_e2e_effects').countDocuments({ consumer: 'b', eventId })).toBe(1);
    expect(await database.db!.collection('event_inbox').countDocuments({ eventId })).toBe(2);
    expect(acknowledgements.b).toBe(1);
    await channel.close();
  } finally {
    for (const app of apps.reverse()) await app.close();
    await broker?.close();
    await stack.close();
    if (previousService === undefined) delete process.env.SERVICE_NAME; else process.env.SERVICE_NAME = previousService;
    resetDecoratedIntegrationEvents();
  }
}, 120000);
