import { createConnection } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { Client } from 'minio';
import { startResourceStack } from './helpers/resource-stack';

jest.setTimeout(180000);

it('uploads and downloads task attachments through the gateway and enforces upload policies', async () => {
  const stack = await startResourceStack({ withApproval: false, withFiles: true, suite: 'fm-attachments' });
  try {
    const { request, users } = stack;
    const project = await request('POST', '/projects', 'senior', { key: 'FM1', name: 'fm-project', managerId: users.memberA.id }, 201);
    const task = await request('POST', `/projects/${project.id}/tasks`, 'memberA', { title: 'fm-task' }, 201);
    const path = `/tasks/${task.id}/attachments`;
    const prepare = (mimeType: string, sizeBytes: number) => request('POST', path, 'memberA', { fileName: 'fm-file', mimeType, sizeBytes }, 201);
    const post = async (upload: { url: string; fields: Record<string, string> }, content: string, type: string) => {
      const form = new FormData();
      for (const [key, value] of Object.entries({ ...upload.fields, 'Content-Type': type })) form.append(key, value);
      form.append('file', new Blob([content], { type }), 'fm-file');
      return fetch(upload.url, { method: 'POST', body: form });
    };
    await request('POST', path, 'memberA', { fileName: 'fm-large', mimeType: 'text/plain', sizeBytes: 33 }, 422, 'FILE_TOO_LARGE');
    await request('POST', path, 'memberA', { fileName: 'fm-bad', mimeType: 'text/html', sizeBytes: 1 }, 422, 'FILE_TYPE_NOT_ALLOWED');
    const png = await prepare('image/png', 3);
    expect((await post(png.upload, 'abcd', 'image/png')).ok).toBe(false);
    await request('POST', `${path}/${png.fileId}/confirm`, 'memberA', undefined, 409, 'FILE_UPLOAD_MISSING');
    expect((await post(png.upload, 'abc', 'image/png')).ok).toBe(true);
    await request('POST', `${path}/${png.fileId}/confirm`, 'memberA');
    expect((await post(png.upload, 'xyz', 'image/png')).ok).toBe(true);
    const pdf = await prepare('application/pdf', 3);
    expect((await post(pdf.upload, 'abc', 'application/pdf')).ok).toBe(true);
    await request('POST', `${path}/${pdf.fileId}/confirm`, 'memberA');
    const list = await request('GET', path, 'memberA');
    expect(list.limits).toEqual({ maxSizeBytes: 32, maxFilesPerOwner: 3, allowedMimeTypes: ['image/png', 'application/pdf', 'text/plain'], inlineMimeTypes: ['image/png'] });
    expect(list.items.map((item: { fileId: string }) => item.fileId)).toEqual(expect.arrayContaining([png.fileId, pdf.fileId]));
    for (const [fileId, disposition, expected] of [[png.fileId, 'inline', 'inline'], [png.fileId, 'attachment', 'attachment'], [pdf.fileId, 'inline', 'attachment']]) {
      const { url } = await request('GET', `${path}/${fileId}/url?disposition=${disposition}`, 'memberA');
      const response = await fetch(url);
      expect(response.headers.get('content-disposition')).toMatch(new RegExp(`^${expected}`));
      expect(await response.text()).toBe('abc');
    }
    const wrong = await prepare('text/plain', 3);
    expect((await post(wrong.upload, 'a', 'text/plain')).ok).toBe(true);
    await request('POST', `${path}/${wrong.fileId}/confirm`, 'memberA', undefined, 409, 'FILE_UPLOAD_MISSING');
    await request('POST', path, 'memberA', { fileName: 'fm-over', mimeType: 'text/plain', sizeBytes: 1 }, 422, 'FILE_LIMIT_REACHED');
    await request('GET', path, 'memberB', undefined, 404, 'TASK_NOT_FOUND');
    await request('POST', `/projects/${project.id}/members`, 'memberA', { userId: users.memberB.id }, 201);
    await request('POST', path, 'memberB', { fileName: 'fm-no-right', mimeType: 'text/plain', sizeBytes: 1 }, 403);
    const other = await request('POST', `/projects/${project.id}/tasks`, 'memberA', { title: 'fm-other' }, 201);
    await request('GET', `/tasks/${other.id}/attachments/${png.fileId}/url`, 'memberA', undefined, 404, 'FILE_NOT_FOUND');
    await request('DELETE', `${path}/${png.fileId}`, 'memberB', undefined, 403);
    await request('DELETE', `${path}/${wrong.fileId}`, 'memberA', undefined, 204);
    await request('PUT', `/tasks/${task.id}/assignee`, 'memberA', { assigneeId: users.memberB.id });
    const own = await request('POST', path, 'memberB', { fileName: 'fm-own', mimeType: 'text/plain', sizeBytes: 3 }, 201);
    expect((await post(own.upload, 'own', 'text/plain')).ok).toBe(true);
    await request('POST', `${path}/${own.fileId}/confirm`, 'memberB');
    await request('DELETE', `${path}/${png.fileId}`, 'memberB', undefined, 404, 'FILE_NOT_FOUND');
    await request('DELETE', `${path}/${own.fileId}`, 'memberB', undefined, 204);
    await request('DELETE', `${path}/${own.fileId}`, 'memberB', undefined, 204);
    await request('POST', `/projects/${project.id}/archive`, 'senior');
    await request('POST', path, 'memberA', { fileName: 'fm-locked', mimeType: 'text/plain', sizeBytes: 1 }, 409);
    await request('DELETE', `${path}/${png.fileId}`, 'memberA', undefined, 409);
    await request('POST', `/projects/${project.id}/restore`, 'senior');
    const db = await createConnection(stack.mongoUri).asPromise();
    const broker = await require('amqplib').connect(stack.rabbitUri);
    try {
      const channel = await broker.createChannel();
      await request('DELETE', `/tasks/${task.id}`, 'memberA', undefined, 204);
      const files = db.collection('files');
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && await files.countDocuments({ ownerId: task.id, status: { $ne: 'deleted' } })) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await files.countDocuments({ ownerId: task.id, status: { $ne: 'deleted' } })).toBe(0);
      const event = await db.collection('event_outbox').findOne({ routingKey: 'task.deleted', 'envelope.data.taskId': task.id });
      expect(event).toBeTruthy();
      const management = stack.rabbitManagement!;
      const queueUrl = `${management.managementUrl}/api/queues/${encodeURIComponent(management.vhost)}/${encodeURIComponent(stack.fileQueue)}`;
      const queueStats = async () => {
        const response = await fetch(queueUrl, { headers: { authorization: `Basic ${Buffer.from(`${management.user}:${management.password}`).toString('base64')}` } });
        if (!response.ok) throw new Error(`RabbitMQ management returned ${response.status}`);
        return response.json() as Promise<{ messages: number; message_stats?: { ack?: number } }>;
      };
      const waitForAcks = async (target: number) => {
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          const stats = await queueStats();
          if (!stats.messages && (stats.message_stats?.ack ?? 0) >= target) return;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error(`Timed out waiting for ${target} RabbitMQ acknowledgements`);
      };
      const waitForIdle = async () => {
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          const stats = await queueStats();
          if (!stats.messages) return stats.message_stats?.ack ?? 0;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error('Timed out waiting for RabbitMQ queue to drain');
      };
      await waitForAcks(1);
      const beforeDuplicates = await waitForIdle();
      const owners = db.collection('file_owners');
      const ownerBefore = await owners.findOne({ ownerId: task.id });
      const publish = (data: object) => channel.publish(stack.exchange, 'task.deleted', Buffer.from(JSON.stringify({ pattern: 'task.deleted', data })), { headers: { 'x-event-version': 1 }, persistent: true });
      publish(event!.envelope);
      const marker = { ...event!.envelope, id: randomUUID() };
      publish(marker);
      const inbox = db.collection('event_inbox');
      const duplicateDeadline = Date.now() + 15000;
      while (Date.now() < duplicateDeadline && !(await inbox.findOne({ eventId: marker.id, consumer: 'w-file-management' }))) await new Promise((resolve) => setTimeout(resolve, 100));
      await waitForAcks(beforeDuplicates + 2);
      expect(await inbox.countDocuments({ eventId: event!.envelope.id, consumer: 'w-file-management' })).toBe(1);
      expect(await inbox.countDocuments({ eventId: marker.id, consumer: 'w-file-management' })).toBe(1);
      expect((await owners.findOne({ ownerId: task.id }))!.lockSeq).toBe(ownerBefore!.lockSeq + 1);
      const envelope = { id: randomUUID(), source: 'fm-e2e', version: 1, actor: { type: 'system', id: 'fm-e2e' }, occurredAt: new Date().toISOString(), correlationId: 'fm-e2e', pattern: 'file.cleanup', target: 'w-file-management', data: { runId: 'fm-e2e', scheduledAt: new Date().toISOString(), timezone: 'Asia/Ho_Chi_Minh' } };
      const command = () => channel.sendToQueue(stack.fileQueue, Buffer.from(JSON.stringify({ pattern: 'file.cleanup', data: { ...envelope, id: randomUUID() } })), { persistent: true, headers: { 'x-rmq-command': 1, 'x-command-version': 1 } });
      command();
      const cleanupDeadline = Date.now() + 15000;
      while (Date.now() < cleanupDeadline && await files.countDocuments({ ownerId: task.id })) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await files.countDocuments({ ownerId: task.id })).toBe(0);
      const minio = stack.minio!;
      const endpoint = new URL(minio.endpoint);
      const storage = new Client({ endPoint: endpoint.hostname, port: Number(endpoint.port), useSSL: endpoint.protocol === 'https:', accessKey: minio.accessKey, secretKey: minio.secretKey, region: minio.region });
      await expect(storage.statObject(minio.bucket, png.upload.fields.key)).rejects.toBeDefined();
      await expect(storage.statObject(minio.bucket, `task/${task.id}/${png.fileId}`)).rejects.toBeDefined();
      await waitForAcks(beforeDuplicates + 3);
      const beforeRerun = await waitForIdle();
      command();
      await waitForAcks(beforeRerun + 1);
      expect(await files.countDocuments({ ownerId: task.id })).toBe(0);
      await expect(storage.statObject(minio.bucket, png.upload.fields.key)).rejects.toBeDefined();
      await expect(storage.statObject(minio.bucket, `task/${task.id}/${png.fileId}`)).rejects.toBeDefined();
    } finally { await broker.close(); await db.close(); }
  } finally {
    await stack.close();
  }
});
