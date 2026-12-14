import { Workbook } from 'exceljs';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { startNotificationE2EStack, until, type ActorKey } from './helpers/notification-e2e-stack';

jest.setTimeout(360_000);

it('exports through the real gateway, owner services, file service and notifications', async () => {
  const stack = await startNotificationE2EStack(true);
  try {
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, actor: ActorKey, body?: unknown, status = 200) => {
      const result = await stack.httpRequest(method, url, actor, body);
      expect({ status: result.statusCode, body: result.body }).toEqual(expect.objectContaining({ status }));
      return result.body;
    };
    const type = await call('POST', '/task-types', 'admin', { code: 'DXTEST', name: 'dx-type', color: 'ok', icon: 'info' }, 201);
    await call('POST', `/task-types/${type.id}/fields`, 'admin', { version: 1, key: 'severity', label: 'dx-severity', type: 'text', required: true }, 201);
    const project = await call('POST', '/projects', 'senior1', { key: 'DXT', name: 'dx-project', managerId: stack.users.pm.id }, 201);
    await call('POST', `/projects/${project.id}/members`, 'pm', { userId: stack.users.member.id }, 201);
    let firstTask = '';
    for (let n = 0; n < 102; n++) {
      const task = await call('POST', `/projects/${project.id}/tasks`, 'pm', {
        title: n === 0 ? '=dx-injection' : `dx-task-${n}`, typeId: type.id,
        customFields: { severity: `dx-value-${n}` }, assigneeId: stack.users.member.id,
      }, 201);
      if (n === 0) firstTask = task.id;
    }
    await call('POST', `/projects/${project.id}/tasks`, 'pm', { title: 'dx-excluded', typeId: type.id, customFields: { severity: 'dx-excluded' } }, 201);
    const create = async (actor: ActorKey, typeName: string, format = 'csv', params: object = {}, filters: object = {}) =>
      call('POST', '/exports', actor, { type: typeName, format, locale: 'vi', params, filters }, 202);
    const done = async (actor: ActorKey, id: string) => until(async () => {
      const item = await call('GET', `/exports/${id}`, actor);
      return ['ready', 'failed'].includes(item.status) ? item : false;
    }, `export ${id}`, 120_000);
    const download = async (actor: ActorKey, id: string, format: string) => {
      const { url } = await call('GET', `/exports/${id}/download`, actor);
      const response = await fetch(url);
      expect(response.ok).toBe(true);
      const bytes = Buffer.from(await response.arrayBuffer());
      const book = new Workbook();
      if (format === 'csv') {
        expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
        await book.csv.read(Readable.from([bytes]));
      } else await book.xlsx.load(bytes as any);
      return book.worksheets[0];
    };
    for (const format of ['csv', 'xlsx']) {
      const job = await create('pm', 'project-tasks', format, { projectId: project.id }, { assigneeId: stack.users.member.id });
      expect(await done('pm', job.exportId)).toMatchObject({ status: 'ready', rowCount: 102 });
      const note = await until(async () => stack.notificationsCol.findOne({ template: 'export.completed', 'params.exportId': job.exportId }), 'export notification', 60_000);
      expect(note.params.exportId).toBe(job.exportId);
      const sheet = await download('pm', job.exportId, format);
      const headers = sheet.getRow(1).values as any[];
      expect(headers).toEqual(expect.arrayContaining(['Mã', 'Tiêu đề', 'Người thực hiện', 'severity']));
      expect(sheet.rowCount).toBe(103);
      const rows = sheet.getRows(2, 102)!.map(row => row.values as any[]);
      expect(rows.some(row => row.includes("'=dx-injection"))).toBe(true);
      expect(rows.some(row => row.includes('dx-value-101'))).toBe(true);
      expect(rows.every(row => !row.includes('dx-excluded'))).toBe(true);
      expect(rows.some(row => row.some(value => String(value).includes('member')))).toBe(true);
      await call('GET', `/exports/${job.exportId}`, 'member2', undefined, 404);
      await call('GET', `/exports/${job.exportId}/download`, 'member2', undefined, 404);
      await stack.publishExportCommand('export.run', { exportId: job.exportId });
      await new Promise(resolve => setTimeout(resolve, 1000));
      expect(await stack.mongoConn.db!.collection('files').countDocuments({ ownerType: 'export', ownerId: job.exportId, status: 'ready' })).toBe(1);
      if (format === 'csv') {
        const { url } = await call('GET', `/exports/${job.exportId}/download`, 'pm');
        await stack.mongoConn.db!.collection('exports').updateOne({ _id: job.exportId }, { $set: { expiresAt: new Date(0) } });
        await stack.publishExportCommand('export.cleanup', {});
        await until(async () => (await call('GET', `/exports/${job.exportId}`, 'pm')).status === 'expired', 'export cleanup');
        expect(await stack.mongoConn.db!.collection('files').countDocuments({ ownerType: 'export', ownerId: job.exportId, status: 'ready' })).toBe(0);
        await stack.cleanupFiles();
        await until(async () => (await fetch(url)).status === 404, 'file removal');
      }
    }
    await call('POST', '/exports', 'member', { type: 'users', format: 'csv', locale: 'vi' }, 403);
    const denied = await create('member2', 'project-tasks', 'csv', { projectId: project.id });
    expect((await done('member2', denied.exportId)).status).toBe('failed');

    await call('PUT', `/users/${stack.users.senior2.id}/role`, 'admin', { roleKey: 'admin' });
    const requests = await Promise.all(Array.from({ length: 4 }, () => stack.httpRequest('POST', '/exports', 'pm', {
      type: 'project-tasks', params: { projectId: project.id }, format: 'xlsx', locale: 'vi',
    })));
    expect(requests.map(response => response.statusCode).sort()).toEqual([202, 202, 202, 429]);
    const delayed = await create('senior2', 'users');
    await call('PUT', `/users/${stack.users.senior2.id}/role`, 'admin', { roleKey: 'member' });
    expect(await done('senior2', delayed.exportId)).toMatchObject({ status: 'failed', errorCode: 'FORBIDDEN' });
    for (const result of requests.filter(response => response.statusCode === 202)) await done('pm', result.body.exportId);

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
    const monday = new Date(`${today}T00:00:00Z`);
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7) - 7);
    const week = monday.toISOString().slice(0, 10);
    await call('POST', '/me/time-entries', 'member', { projectId: project.id, taskId: firstTask, workDate: week, durationMinutes: 60 }, 201);
    await call('POST', `/projects/${project.id}/timesheets/${week}/submit`, 'pm');

    const active = stack.mongoConn.db!.collection('exports');
    const ids = Array.from({ length: 3 }, () => `dx-${randomUUID()}`);
    await active.insertMany(ids.map(_id => ({ _id, 'requestedBy': { sub: stack.users.member2.id, iss: 'dx-test' }, status: 'queued' })) as any);
    try { await call('POST', '/exports', 'member2', { type: 'projects', format: 'csv', locale: 'vi' }, 429); }
    finally { await active.deleteMany({ _id: { $in: ids } } as any); }

    await call('POST', `/tasks/${firstTask}/status`, 'member', { status: 'in_progress' });
    await call('POST', `/tasks/${firstTask}/status`, 'member', { status: 'in_review' });
    await until(async () => (await call('GET', '/approvals', 'pm')).items.length > 0, 'approval inbox');
    for (const [typeName, actor] of [['activities', 'admin'], ['approvals-inbox', 'pm'], ['roles', 'admin'], ['notifications', 'pm'], ['dashboard-projects', 'pm']] as [string, ActorKey][]) {
      const job = await create(actor, typeName);
      const result = await done(actor, job.exportId);
      if (result.status !== 'ready') throw new Error(`${typeName} export failed: ${JSON.stringify(result)}`);
      const sheet = await download(actor, job.exportId, 'csv');
      expect({ typeName, rows: sheet.rowCount }).toEqual(expect.objectContaining({ rows: expect.any(Number) }));
      if (sheet.rowCount <= 1) throw new Error(`${typeName} exported no data rows`);
      expect((sheet.getRow(2).values as any[]).filter(Boolean).length).toBeGreaterThan(1);
    }
    const rest: [string, ActorKey, string, object, object][] = [
      ['projects', 'pm', '/projects', {}, {}],
      ['my-tasks', 'member', '/me/tasks', {}, {}],
      ['project-members', 'pm', `/projects/${project.id}/members`, { projectId: project.id }, {}],
      ['my-time-entries', 'member', `/me/time-entries?from=${week}&to=${today}`, {}, { from: week, to: today }],
      ['project-time-entries', 'pm', `/projects/${project.id}/time-entries?from=${week}&to=${today}`, { projectId: project.id }, { from: week, to: today }],
      ['project-timesheets', 'pm', `/projects/${project.id}/timesheets`, { projectId: project.id }, {}],
      ['project-types', 'admin', '/project-types', {}, {}],
      ['task-types', 'admin', '/task-types', {}, {}],
      ['project-activities', 'pm', `/projects/${project.id}/activities`, { projectId: project.id }, {}],
      ['my-approvals', 'member', '/approvals/mine', {}, {}],
      ['approvals-all', 'admin', '/approvals/all', {}, {}],
      ['users', 'admin', '/users', {}, {}],
      ['directory-users', 'pm', '/directory/users', {}, {}],
      ['role-users', 'admin', '/roles/member/users', { key: 'member' }, {}],
      ['permissions', 'admin', '/permissions', {}, {}],
    ];
    for (const [typeName, actor, url, params, filters] of rest) {
      const owner = await call('GET', url, actor);
      expect({ typeName, rows: owner.items?.length }).toEqual(expect.objectContaining({ rows: expect.any(Number) }));
      if (!owner.items.length) throw new Error(`${typeName} owner returned no rows`);
      const job = await create(actor, typeName, 'csv', params, filters);
      const result = await done(actor, job.exportId);
      if (result.status !== 'ready') throw new Error(`${typeName} export failed: ${JSON.stringify(result)}`);
      const sheet = await download(actor, job.exportId, 'csv');
      if (sheet.rowCount <= 1) throw new Error(`${typeName} exported no data rows`);
      expect((sheet.getRow(2).values as any[]).filter(Boolean).length).toBeGreaterThan(1);
    }
  } finally {
    await stack.close();
  }
});
