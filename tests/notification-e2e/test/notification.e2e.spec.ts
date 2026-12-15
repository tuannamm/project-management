import { randomUUID } from 'node:crypto';
import type { Page } from '@lib-infrastructure/pagination';
import type { NotificationView } from 'w-notification';
import type { CentrifugoTestClient } from 'w-notification/testing';
import {
  startNotificationE2EStack,
  until,
  type ActorKey,
  type NotificationE2EStack,
} from './helpers/notification-e2e-stack';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function addDays(date: string, amount: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + amount);
  return value.toISOString().slice(0, 10);
}

function monday(date: string): string {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

function todayInHoChiMinh(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  return ['year', 'month', 'day']
    .map((type) => parts.find((part) => part.type === type)!.value)
    .join('-');
}

jest.setTimeout(180_000);

describe('notification E2E (8 scenarios via real HTTP api-gateway + fake JWKS + RabbitMQ + Mongo rs + Redis + Centrifugo)', () => {
  let stack: NotificationE2EStack;
  let mainProject: { id: string; key: string; name: string };
  let tsApprovalId = '';
  const clients = {} as Record<ActorKey, CentrifugoTestClient>;
  const allActors: readonly ActorKey[] = [
    'admin',
    'senior1',
    'senior2',
    'pm',
    'member',
    'member2',
  ];

  async function subscribeOwnChannel(actor: ActorKey): Promise<{
    client: CentrifugoTestClient;
    epoch: string;
  }> {
    if (clients[actor] && !clients[actor].isClosed) {
      await clients[actor].close().catch(() => undefined);
    }
    const client = await stack.openClient(actor);
    const sub = await client.subscribe(stack.userChannel(stack.users[actor].id));
    expect(sub.error).toBeUndefined();
    clients[actor] = client;
    return { client, epoch: sub.subscribe?.epoch ?? '' };
  }

  async function ensureLiveClients(actors: readonly ActorKey[]): Promise<void> {
    for (const actor of actors) {
      if (!clients[actor] || clients[actor].isClosed) {
        await subscribeOwnChannel(actor);
      }
    }
  }

  async function listNotifications(
    actor: ActorKey,
    query = '',
  ): Promise<Page<NotificationView>> {
    const suffix = query ? `?${query}` : '';
    const res = await stack.httpRequest<Page<NotificationView>>(
      'GET',
      `/notifications${suffix}`,
      actor,
    );
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  async function unreadCount(actor: ActorKey): Promise<number> {
    const res = await stack.httpRequest<{ count: number }>(
      'GET',
      '/notifications/unread-count',
      actor,
    );
    expect(res.statusCode).toBe(200);
    return res.body.count;
  }

  beforeAll(async () => {
    stack = await startNotificationE2EStack();

    const projRes = await stack.httpRequest(
      'POST',
      '/projects',
      'senior1',
      {
        key: 'N5P',
        name: 'Notification E2E Project',
        managerId: stack.users.pm.id,
      },
    );
    expect(projRes.statusCode).toBe(201);
    mainProject = projRes.body;

    // Adding member triggers project.member_added; wait and clear it before Scenario 1.
    const addMemberRes = await stack.httpRequest(
      'POST',
      `/projects/${mainProject.id}/members`,
      'pm',
      { userId: stack.users.member.id },
    );
    expect(addMemberRes.statusCode).toBe(201);

    await until(async () => {
      const page = await listNotifications('member');
      return page.items.some(
        (item) =>
          item.template === 'project.member_added' &&
          item.link?.id === mainProject.id,
      );
    }, 'initial member notification before cleanup');

    const clearRes = await stack.httpRequest('DELETE', '/notifications', 'member');
    expect(clearRes.statusCode).toBe(204);
    expect(await unreadCount('member')).toBe(0);

    for (const actor of allActors) {
      await subscribeOwnChannel(actor);
      clients[actor].clearBufferedPublications();
    }
  }, 240_000);

  afterAll(async () => {
    if (stack) {
      await stack.close();
    }
  }, 90_000);

  it('Scenario 1: assign task -> assignee gets notification via GET /notifications & Centrifugo realtime; actor gets nothing', async () => {
    const createRes = await stack.httpRequest(
      'POST',
      `/projects/${mainProject.id}/tasks`,
      'pm',
      { title: 'Build notification bell' },
    );
    expect(createRes.statusCode).toBe(201);
    const task = createRes.body;

    const assignRes = await stack.httpRequest(
      'PUT',
      `/tasks/${task.id}/assignee`,
      'pm',
      { assigneeId: stack.users.member.id },
    );
    expect(assignRes.statusCode).toBe(200);

    const pub = await clients.member.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.link?.id === task.id &&
        p.data.notification.template === 'task.assigned',
      15_000,
      'member task.assigned realtime publication',
    );
    expect(pub.channel).toBe(stack.userChannel(stack.users.member.id));
    expect(pub.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.member.id,
        template: 'task.assigned',
        title: 'Được giao công việc',
        body: 'Bạn được giao công việc "Build notification bell" trong dự án Notification E2E Project',
        params: {
          taskTitle: 'Build notification bell',
          projectName: 'Notification E2E Project',
        },
        link: { type: 'task', id: task.id },
        readAt: null,
      },
    });
    if (pub.data.kind !== 'created') {
      throw new Error('Expected created realtime payload');
    }
    const createdNotifId = pub.data.notification.id;

    const memberPage = await listNotifications('member');
    expect(memberPage.items).toHaveLength(1);
    expect(memberPage.items[0]).toMatchObject({
      id: createdNotifId,
      template: 'task.assigned',
      title: 'Được giao công việc',
      body: 'Bạn được giao công việc "Build notification bell" trong dự án Notification E2E Project',
      link: { type: 'task', id: task.id },
      readAt: null,
    });

    // Actor (pm) gets nothing; also verify self-assignment excludes actor.
    await clients.pm.assertNoPublication(() => true, 400, 'pm task.assigned');
    expect((await listNotifications('pm')).items).toHaveLength(0);

    const selfTaskRes = await stack.httpRequest(
      'POST',
      `/projects/${mainProject.id}/tasks`,
      'pm',
      { title: 'PM self task', assigneeId: stack.users.pm.id },
    );
    expect(selfTaskRes.statusCode).toBe(201);
    await clients.pm.assertNoPublication(
      () => true,
      500,
      'pm self-assigned task notification',
    );
    expect((await listNotifications('pm')).items).toHaveLength(0);
  });

  it('Scenario 2: member sends task to review -> PM notified (approval.pending); request changes, withdraw, and approve with notifications', async () => {
    const tasksRes = await stack.httpRequest(
      'GET',
      `/projects/${mainProject.id}/tasks`,
      'member',
    );
    expect(tasksRes.statusCode).toBe(200);
    const task = tasksRes.body.items.find(
      (t: { title: string }) => t.title === 'Build notification bell',
    );
    expect(task).toBeTruthy();

    expect(
      (
        await stack.httpRequest('POST', `/tasks/${task.id}/status`, 'member', {
          status: 'in_progress',
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await stack.httpRequest('POST', `/tasks/${task.id}/status`, 'member', {
          status: 'in_review',
        })
      ).statusCode,
    ).toBe(200);

    const req1 = await until(async () => {
      const inbox = await stack.httpRequest(
        'GET',
        '/approvals?subjectType=task',
        'pm',
      );
      return inbox.body.items.find(
        (item: { subject?: { id?: string } }) => item.subject?.id === task.id,
      );
    }, 'first task approval request in PM inbox');

    const pmPendingPub1 = await clients.pm.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.pending' &&
        p.data.notification.link?.id === req1.id,
      15_000,
      'pm approval.pending realtime publication',
    );
    expect(pmPendingPub1.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.pm.id,
        template: 'approval.pending',
        title: 'Yêu cầu cần duyệt',
        body: 'Có yêu cầu cần duyệt: Build notification bell',
        link: { type: 'approval', id: req1.id },
      },
    });
    expect(
      (await listNotifications('pm')).items.some(
        (n) => n.link?.id === req1.id && n.template === 'approval.pending',
      ),
    ).toBe(true);
    await clients.member.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.pending',
      300,
      'member should not get approval.pending for own task review',
    );

    // Reject with reason -> member receives approval.rejected containing the reason
    const rejectNote = 'Missing error handling for reconnect';
    const rejectRes = await stack.httpRequest(
      'POST',
      `/approvals/${req1.id}/request-changes`,
      'pm',
      { note: rejectNote },
    );
    expect(rejectRes.statusCode).toBe(200);

    const rejectedPub = await clients.member.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.changes_requested' &&
        p.data.notification.link?.id === req1.id,
      15_000,
      'member approval.rejected realtime publication',
    );
    expect(rejectedPub.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.member.id,
        template: 'approval.changes_requested',
        title: 'Yêu cầu chỉnh sửa',
        body: `Yêu cầu chỉnh sửa Build notification bell: ${rejectNote}`,
        params: {
          subjectLabel: 'Build notification bell',
          note: rejectNote,
        },
        link: { type: 'approval', id: req1.id },
      },
    });
    expect(
      (await listNotifications('member')).items.some(
        (n) =>
          n.link?.id === req1.id &&
          n.template === 'approval.changes_requested' &&
          n.body.includes(rejectNote),
      ),
    ).toBe(true);
    await clients.pm.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.changes_requested',
      300,
      'pm should not receive approval.rejected',
    );

    // Wait for task to return to in_progress, then resubmit and approve
    await until(async () => {
      const res = await stack.httpRequest('GET', `/tasks/${task.id}`, 'member');
      return res.body.status === 'in_progress';
    }, 'task returns to in_progress after changes requested');

    expect(
      (
        await stack.httpRequest('POST', `/tasks/${task.id}/status`, 'member', {
          status: 'in_review',
        })
      ).statusCode,
    ).toBe(200);

    const req2 = await until(async () => {
      const inbox = await stack.httpRequest(
        'GET',
        '/approvals?subjectType=task',
        'pm',
      );
      return inbox.body.items.find(
        (item: { id: string; subject?: { id?: string } }) =>
          item.subject?.id === task.id && item.id !== req1.id,
      );
    }, 'second task approval request in PM inbox');

    await clients.pm.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.pending' &&
        p.data.notification.link?.id === req2.id,
      15_000,
      'pm second approval.pending publication',
    );

    const withdrawRes = await stack.httpRequest(
      'POST', `/approvals/${req2.id}/withdraw`, 'member', {},
    );
    expect(withdrawRes.statusCode).toBe(200);
    await clients.pm.waitForPublication(
      (p) => p.data.kind === 'created' &&
        p.data.notification.template === 'approval.withdrawn' &&
        p.data.notification.link?.id === req2.id,
      15_000, 'pm approval.withdrawn publication',
    );
    await until(async () => {
      const res = await stack.httpRequest('GET', `/tasks/${task.id}`, 'member');
      return res.body.status === 'in_progress';
    }, 'task returns to in_progress after withdrawal');
    expect((await stack.httpRequest('POST', `/tasks/${task.id}/status`, 'member', {
      status: 'in_review',
    })).statusCode).toBe(200);
    const req3 = await until(async () => {
      const inbox = await stack.httpRequest('GET', '/approvals?subjectType=task', 'pm');
      return inbox.body.items.find((item: { id: string; subject?: { id?: string } }) =>
        item.subject?.id === task.id && item.id !== req1.id && item.id !== req2.id);
    }, 'third task approval request in PM inbox');
    await clients.pm.waitForPublication(
      (p) => p.data.kind === 'created' && p.data.notification.template === 'approval.pending' &&
        p.data.notification.link?.id === req3.id,
      15_000, 'pm third approval.pending publication',
    );

    const approveRes = await stack.httpRequest(
      'POST',
      `/approvals/${req3.id}/approve`,
      'pm',
      { note: 'Looks solid' },
    );
    expect(approveRes.statusCode).toBe(200);

    const approvedPub = await clients.member.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.approved' &&
        p.data.notification.link?.id === req3.id,
      15_000,
      'member approval.approved realtime publication',
    );
    expect(approvedPub.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.member.id,
        template: 'approval.approved',
        title: 'Đã được duyệt',
        body: 'Build notification bell đã được duyệt',
        link: { type: 'approval', id: req3.id },
      },
    });
    expect(
      (await listNotifications('member')).items.some(
        (n) => n.link?.id === req3.id && n.template === 'approval.approved',
      ),
    ).toBe(true);
    await until(async () => (await stack.httpRequest('GET', `/tasks/${task.id}`, 'member')).body.status === 'done', 'task completes after approval');
    await clients.pm.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.approved',
      300,
      'pm should not receive approval.approved',
    );
  });

  it('Scenario 3: PM submits project timesheet -> every user with approvals:decide (senior-managers) is notified; approve notifies PM', async () => {
    const weekStart = addDays(monday(todayInHoChiMinh()), -7);
    const tasksRes = await stack.httpRequest(
      'GET',
      `/projects/${mainProject.id}/tasks`,
      'pm',
    );
    expect(tasksRes.statusCode).toBe(200);
    const existingTask = tasksRes.body.items.find(
      (t: { title: string }) => t.title === 'Build notification bell',
    );
    expect(existingTask).toBeTruthy();

    const logRes = await stack.httpRequest('POST', '/me/time-entries', 'member', {
      projectId: mainProject.id,
      taskId: existingTask.id,
      workDate: weekStart,
      durationMinutes: 60,
    });
    expect(logRes.statusCode).toBe(201);

    const submitRes = await stack.httpRequest(
      'POST',
      `/projects/${mainProject.id}/timesheets/${weekStart}/submit`,
      'pm',
    );
    expect(submitRes.statusCode).toBe(200);
    const submittedTs = submitRes.body;

    const tsReq = await until(async () => {
      const inbox = await stack.httpRequest(
        'GET',
        '/approvals?subjectType=timesheet',
        'senior1',
      );
      return inbox.body.items.find(
        (item: { subject?: { id?: string } }) =>
          item.subject?.id === submittedTs.id,
      );
    }, 'timesheet approval request in senior1 inbox');
    expect(tsReq.approvers).toEqual([]);
    const expectedLabel = `Timesheet ${mainProject.name} tuần ${weekStart}`;
    expect(tsReq.subject.label).toBe(expectedLabel);
    expect(tsReq.scope).toEqual({
      type: 'project',
      id: mainProject.id,
      label: mainProject.name,
    });
    tsApprovalId = tsReq.id;

    for (const senior of ['senior1', 'senior2'] as const) {
      const pub = await clients[senior].waitForPublication(
        (p) =>
          p.data.kind === 'created' &&
          p.data.notification.template === 'approval.pending' &&
          p.data.notification.link?.id === tsReq.id,
        15_000,
        `${senior} timesheet approval.pending publication`,
      );
      expect(pub.data).toMatchObject({
        kind: 'created',
        notification: {
          userId: stack.users[senior].id,
          template: 'approval.pending',
          title: 'Yêu cầu cần duyệt',
          body: `Có yêu cầu cần duyệt: ${expectedLabel}`,
          link: { type: 'approval', id: tsReq.id },
        },
      });
      const page = await listNotifications(senior);
      expect(
        page.items.some(
          (n) => n.link?.id === tsReq.id && n.template === 'approval.pending',
        ),
      ).toBe(true);
    }

    // Admin does not hold approvals:decide -> must not receive any notification.
    await clients.admin.assertNoPublication(
      () => true,
      500,
      'admin should not receive approvals:decide notification',
    );
    expect((await listNotifications('admin')).items).toHaveLength(0);
    expect(await unreadCount('admin')).toBe(0);

    // Member and actor (PM) must not receive approval.pending for the submitted timesheet.
    await clients.member.assertNoPublication(
      (p) =>
        p.data.kind === 'created' && p.data.notification.link?.id === tsReq.id,
      300,
      'member should not be notified for project timesheet submission',
    );
    await clients.pm.assertNoPublication(
      (p) =>
        p.data.kind === 'created' && p.data.notification.link?.id === tsReq.id,
      300,
      'pm actor should not receive approval.pending for own submission',
    );

    // Senior approves -> exercises precheck on unlimited project and notifies PM (approval.approved).
    const approveRes = await stack.httpRequest(
      'POST',
      `/approvals/${tsReq.id}/approve`,
      'senior1',
      { note: 'Approved timesheet' },
    );
    expect(approveRes.statusCode).toBe(200);

    const pmApprovedPub = await clients.pm.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.approved' &&
        p.data.notification.link?.id === tsReq.id,
      15_000,
      'pm timesheet approval.approved realtime publication',
    );
    expect(pmApprovedPub.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.pm.id,
        template: 'approval.approved',
        title: 'Đã được duyệt',
        body: `${expectedLabel} đã được duyệt`,
        link: { type: 'approval', id: tsReq.id },
      },
    });
    expect(
      (await listNotifications('pm')).items.some(
        (n) => n.link?.id === tsReq.id && n.template === 'approval.approved',
      ),
    ).toBe(true);
    await clients.member.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.approved' &&
        p.data.notification.link?.id === tsReq.id,
      300,
      'member should not receive pm timesheet approval.approved',
    );
    await clients.admin.assertNoPublication(
      () => true,
      200,
      'admin should not receive timesheet approval.approved',
    );
    await clients.senior1.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'approval.approved' &&
        p.data.notification.link?.id === tsReq.id,
      200,
      'senior1 decider should not receive timesheet approval.approved',
    );
  });

  it('Scenario 4: add member / set manager -> the target user is notified', async () => {
    const createProjRes = await stack.httpRequest(
      'POST',
      '/projects',
      'senior1',
      {
        key: 'N5M',
        name: 'Manager Notify Project',
        managerId: stack.users.pm.id,
      },
    );
    expect(createProjRes.statusCode).toBe(201);
    const proj4 = createProjRes.body;

    const addMemberRes = await stack.httpRequest(
      'POST',
      `/projects/${proj4.id}/members`,
      'pm',
      { userId: stack.users.member2.id },
    );
    expect(addMemberRes.statusCode).toBe(201);

    const addedPub = await clients.member2.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'project.member_added' &&
        p.data.notification.link?.id === proj4.id,
      15_000,
      'member2 project.member_added publication',
    );
    expect(addedPub.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.member2.id,
        template: 'project.member_added',
        title: 'Được thêm vào dự án',
        body: 'Bạn đã được thêm vào dự án Manager Notify Project',
        link: { type: 'project', id: proj4.id },
      },
    });
    await clients.pm.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'project.member_added',
      300,
      'pm actor should not receive project.member_added',
    );

    const setMgrRes = await stack.httpRequest(
      'PUT',
      `/projects/${proj4.id}/manager`,
      'senior1',
      { userId: stack.users.member2.id },
    );
    expect(setMgrRes.statusCode).toBe(200);

    const managerPub = await clients.member2.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'project.manager_assigned' &&
        p.data.notification.link?.id === proj4.id,
      15_000,
      'member2 project.manager_assigned publication',
    );
    expect(managerPub.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.member2.id,
        template: 'project.manager_assigned',
        title: 'Được chỉ định quản lý dự án',
        body: 'Bạn được chỉ định làm quản lý dự án Manager Notify Project',
        link: { type: 'project', id: proj4.id },
      },
    });
    await clients.senior1.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'project.manager_assigned',
      300,
      'senior1 actor should not receive project.manager_assigned',
    );
    await clients.pm.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.template === 'project.manager_assigned',
      300,
      'previous manager pm should not receive project.manager_assigned',
    );

    const member2Page = await listNotifications('member2');
    expect(member2Page.items).toHaveLength(2);
    expect(member2Page.items.map((n) => n.template)).toEqual([
      'project.manager_assigned',
      'project.member_added',
    ]);
  });

  it('Scenario 5: unread-count, markRead, markAllRead, delete, deleteAll are user-scoped (404 across users) and emit realtime sync events', async () => {
    expect(await unreadCount('member')).toBe(3);
    expect(await unreadCount('member2')).toBe(2);

    const initialPage = await listNotifications('member');
    expect(initialPage.items).toHaveLength(3);
    const targetId = initialPage.items[0].id;

    // Cross-user scoping -> 404
    const foreignRead = await stack.httpRequest(
      'POST',
      `/notifications/${targetId}/read`,
      'member2',
    );
    expect(foreignRead.statusCode).toBe(404);
    expect(foreignRead.body).toMatchObject({ code: 'NOTIFICATION_NOT_FOUND' });

    const foreignDelete = await stack.httpRequest(
      'DELETE',
      `/notifications/${targetId}`,
      'member2',
    );
    expect(foreignDelete.statusCode).toBe(404);
    expect(foreignDelete.body).toMatchObject({ code: 'NOTIFICATION_NOT_FOUND' });
    expect(await unreadCount('member')).toBe(3);

    // markRead -> emits 'read'
    const markReadRes = await stack.httpRequest<NotificationView>(
      'POST',
      `/notifications/${targetId}/read`,
      'member',
    );
    expect(markReadRes.statusCode).toBe(200);
    expect(markReadRes.body.id).toBe(targetId);
    expect(markReadRes.body.readAt).toBeTruthy();

    const readPub = await clients.member.waitForPublication(
      (p) => p.data.kind === 'read' && p.data.id === targetId,
      10_000,
      'member read realtime publication',
    );
    expect(readPub.data).toEqual({
      kind: 'read',
      id: targetId,
      readAt: markReadRes.body.readAt,
    });
    expect(await unreadCount('member')).toBe(2);
    expect((await listNotifications('member', 'unread=true')).items).toHaveLength(
      2,
    );
    const readOnly = await listNotifications('member', 'unread=false');
    expect(readOnly.items).toHaveLength(1);
    expect(readOnly.items[0].id).toBe(targetId);

    // markAllRead -> emits 'read_all'
    const markAllRes = await stack.httpRequest<{
      updatedCount: number;
      readAt: string;
    }>('POST', '/notifications/read-all', 'member');
    expect(markAllRes.statusCode).toBe(200);
    expect(markAllRes.body.updatedCount).toBe(2);
    expect(markAllRes.body.readAt).toBeTruthy();

    const readAllPub = await clients.member.waitForPublication(
      (p) => p.data.kind === 'read_all',
      10_000,
      'member read_all realtime publication',
    );
    expect(readAllPub.data).toEqual({
      kind: 'read_all',
      readAt: markAllRes.body.readAt,
      updatedCount: 2,
    });
    expect(await unreadCount('member')).toBe(0);
    expect(await unreadCount('member2')).toBe(2);

    // delete -> emits 'deleted'
    const delRes = await stack.httpRequest(
      'DELETE',
      `/notifications/${targetId}`,
      'member',
    );
    expect(delRes.statusCode).toBe(204);
    await clients.member.waitForPublication(
      (p) => p.data.kind === 'deleted' && p.data.id === targetId,
      10_000,
      'member deleted realtime publication',
    );
    expect((await listNotifications('member')).items).toHaveLength(2);
    expect(
      (await stack.httpRequest('DELETE', `/notifications/${targetId}`, 'member'))
        .statusCode,
    ).toBe(404);

    // deleteAll -> emits 'deleted_all', leaves member2 untouched
    const delAllRes = await stack.httpRequest('DELETE', '/notifications', 'member');
    expect(delAllRes.statusCode).toBe(204);
    const delAllPub = await clients.member.waitForPublication(
      (p) => p.data.kind === 'deleted_all',
      10_000,
      'member deleted_all realtime publication',
    );
    expect(delAllPub.data).toEqual({
      kind: 'deleted_all',
      deletedCount: 2,
    });
    expect((await listNotifications('member')).items).toHaveLength(0);
    expect(await unreadCount('member2')).toBe(2);
    expect((await listNotifications('member2')).items).toHaveLength(2);
  });

  it('Scenario 6: Centrifugo unreachable while event processed -> notification stored & visible via API; reconnect & Redis history recovery recover missed events', async () => {
    await stack.stopCentrifugo();
    await clients.member.waitForClose(10_000);

    const downTaskRes = await stack.httpRequest(
      'POST',
      `/projects/${mainProject.id}/tasks`,
      'pm',
      { title: 'Task while Centrifugo stopped', assigneeId: stack.users.member.id },
    );
    expect(downTaskRes.statusCode).toBe(201);
    const downTask = downTaskRes.body;

    const downNotif = await until(async () => {
      const page = await listNotifications('member');
      return page.items.find((n) => n.link?.id === downTask.id);
    }, 'stored notification while Centrifugo is stopped');

    expect(downNotif).toMatchObject({
      template: 'task.assigned',
      title: 'Được giao công việc',
      body: 'Bạn được giao công việc "Task while Centrifugo stopped" trong dự án Notification E2E Project',
      link: { type: 'task', id: downTask.id },
      readAt: null,
    });
    expect(await unreadCount('member')).toBe(1);

    // Wait briefly for Centrifugo publish best-effort retry to finish while stopped; must not hit DLQ.
    await delay(400);
    expect(await stack.getNotificationDlqCount()).toBe(0);

    await stack.startCentrifugo();

    // Reconnect member (and other actors whose sockets dropped during Centrifugo stop)
    const { client: reconnectedMember, epoch } = await subscribeOwnChannel('member');
    expect(epoch).toBeTruthy();

    // Verify live realtime delivery resumes after Centrifugo restart
    const liveTaskRes = await stack.httpRequest(
      'POST',
      `/projects/${mainProject.id}/tasks`,
      'pm',
      { title: 'Task after Centrifugo restart', assigneeId: stack.users.member.id },
    );
    expect(liveTaskRes.statusCode).toBe(201);
    const liveTask = liveTaskRes.body;

    const livePub = await reconnectedMember.waitForPublication(
      (p) =>
        p.data.kind === 'created' && p.data.notification.link?.id === liveTask.id,
      15_000,
      'live publication after Centrifugo restart',
    );
    const lastOffset = livePub.offset!;
    expect(lastOffset).toBeGreaterThan(0);

    // Now test client-side disconnect + reconnect recovery using Centrifugo Redis history
    await reconnectedMember.close();

    const missedTaskRes = await stack.httpRequest(
      'POST',
      `/projects/${mainProject.id}/tasks`,
      'pm',
      {
        title: 'Task missed during client disconnect',
        assigneeId: stack.users.member.id,
      },
    );
    expect(missedTaskRes.statusCode).toBe(201);
    const missedTask = missedTaskRes.body;

    await until(async () => {
      const page = await listNotifications('member');
      return page.items.find((n) => n.link?.id === missedTask.id);
    }, 'missed notification persisted before client reconnect');
    await delay(200);

    const recoveredMember = await stack.openClient('member');
    const recSub = await recoveredMember.subscribe(stack.userChannel(stack.users.member.id), {
      recover: true,
      offset: lastOffset,
      epoch,
    });
    expect(recSub.error).toBeUndefined();
    expect(recSub.subscribe?.recovered).toBe(true);
    expect(recSub.subscribe?.publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            kind: 'created',
            notification: expect.objectContaining({
              template: 'task.assigned',
              link: { type: 'task', id: missedTask.id },
            }),
          }),
        }),
      ]),
    );
    clients.member = recoveredMember;

    // Reopen remaining actor sockets dropped when Centrifugo restarted.
    for (const actor of ['admin', 'senior1', 'senior2', 'pm', 'member2'] as const) {
      await subscribeOwnChannel(actor);
      clients[actor].clearBufferedPublications();
    }
  });

  it('Scenario 7: duplicate event delivery produces one notification per recipient', async () => {
    await ensureLiveClients(['member', 'senior1', 'senior2']);
    clients.member.clearBufferedPublications();
    clients.senior1.clearBufferedPublications();
    clients.senior2.clearBufferedPublications();

    // 7a. Single-recipient duplicate delivery (task.assigned)
    const dedupTaskRes = await stack.httpRequest(
      'POST',
      `/projects/${mainProject.id}/tasks`,
      'pm',
      { title: 'Dedup single task', assigneeId: stack.users.member.id },
    );
    expect(dedupTaskRes.statusCode).toBe(201);
    const dedupTask = dedupTaskRes.body;

    const firstPub = await clients.member.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.link?.id === dedupTask.id,
      15_000,
      'dedup single task first publication',
    );
    if (firstPub.data.kind !== 'created') {
      throw new Error('Expected created notification');
    }
    const sourceEventId = firstPub.data.notification.sourceEventId;

    const outboxRow = await stack.outboxCol.findOne({
      source: 'w-resource-management',
      routingKey: 'task.assigned',
      'envelope.id': sourceEventId,
    });
    expect(outboxRow).toBeTruthy();

    const unreadBefore = await unreadCount('member');
    await stack.publishRawEvent(
      'task.assigned',
      outboxRow!.envelope as Record<string, unknown>,
    );
    await stack.publishRawEvent(
      'task.assigned',
      outboxRow!.envelope as Record<string, unknown>,
    );

    await clients.member.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.sourceEventId === sourceEventId,
      500,
      'duplicate task.assigned realtime publication',
    );
    expect(
      await stack.notificationsCol.countDocuments({ sourceEventId }),
    ).toBe(1);
    expect(await unreadCount('member')).toBe(unreadBefore);
    expect(await stack.getNotificationDlqCount()).toBe(0);

    // 7b. Multi-recipient permission-expanded duplicate delivery (approval_request.created from Scenario 3)
    expect(tsApprovalId).toBeTruthy();
    const tsOutboxRow = await stack.outboxCol.findOne({
      source: 'w-manage-approval',
      routingKey: 'approval_request.created',
      'envelope.data.requestId': tsApprovalId,
    });
    expect(tsOutboxRow).toBeTruthy();
    const tsSourceEventId = (tsOutboxRow!.envelope as { id: string }).id;

    await stack.publishRawEvent(
      'approval_request.created',
      tsOutboxRow!.envelope as Record<string, unknown>,
    );

    await clients.senior1.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.sourceEventId === tsSourceEventId,
      500,
      'duplicate approval_request.created for senior1',
    );
    await clients.senior2.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.sourceEventId === tsSourceEventId,
      200,
      'duplicate approval_request.created for senior2',
    );
    expect(
      await stack.notificationsCol.countDocuments({
        sourceEventId: tsSourceEventId,
      }),
    ).toBe(2);
    expect(
      await stack.notificationsCol.countDocuments({
        sourceEventId: tsSourceEventId,
        userId: stack.users.admin.id,
      }),
    ).toBe(0);
    expect(await stack.getNotificationDlqCount()).toBe(0);
  });

  it('Scenario 8: a user cannot subscribe to another user personal channel', async () => {
    await ensureLiveClients(['member', 'member2', 'admin']);
    clients.member.clearBufferedPublications();
    clients.member2.clearBufferedPublications();
    clients.admin.clearBufferedPublications();

    const subMember2ToMember = await clients.member2.subscribe(
      stack.userChannel(stack.users.member.id),
    );
    expect(subMember2ToMember.error?.code).toBe(103);

    const subMember2ToAdmin = await clients.member2.subscribe(
      stack.userChannel(stack.users.admin.id),
    );
    expect(subMember2ToAdmin.error?.code).toBe(103);

    const subAdminToMember = await clients.admin.subscribe(
      stack.userChannel(stack.users.member.id),
    );
    expect(subAdminToMember.error?.code).toBe(103);

    // Confirm member receives private task notification while member2 and admin do not
    const privTaskRes = await stack.httpRequest(
      'POST',
      `/projects/${mainProject.id}/tasks`,
      'pm',
      { title: 'Private channel check', assigneeId: stack.users.member.id },
    );
    expect(privTaskRes.statusCode).toBe(201);
    const privTask = privTaskRes.body;

    await clients.member.waitForPublication(
      (p) =>
        p.data.kind === 'created' && p.data.notification.link?.id === privTask.id,
      15_000,
      'member receives private channel notification',
    );
    await clients.member2.assertNoPublication(
      (p) =>
        p.data.kind === 'created' && p.data.notification.link?.id === privTask.id,
      300,
      'member2 should not receive member channel notification',
    );
    await clients.admin.assertNoPublication(
      (p) =>
        p.data.kind === 'created' && p.data.notification.link?.id === privTask.id,
      200,
      'admin should not receive member channel notification',
    );
  });

  it('Scenario 9: task.due_soon notifies assignee and PM once each with localized vi/en content, and notifies once when assignee == PM', async () => {
    await ensureLiveClients(['member', 'pm']);
    clients.member.clearBufferedPublications();
    clients.pm.clearBufferedPublications();

    // 9a. Distinct assignee (member) and PM (pm) -> each gets 1 localized notification + realtime push
    const taskId = randomUUID();
    const eventId = randomUUID();
    await stack.publishRawEvent('task.due_soon', {
      id: eventId,
      type: 'task',
      action: 'due_soon',
      version: 1,
      source: 'w-resource-management',
      occurredAt: new Date().toISOString(),
      correlationId: `corr-${eventId}`,
      actor: { type: 'system', id: 'w-resource-management' },
      data: {
        taskId,
        taskKey: `${mainProject.key}-12`,
        title: 'Hoàn thiện API',
        projectId: mainProject.id,
        projectName: mainProject.name,
        dueDate: '2026-12-15',
        daysLeft: 2,
        assigneeId: stack.users.member.id,
        managerId: stack.users.pm.id,
      },
    });

    const expectedVi = {
      title: 'Task sắp đến hạn',
      body: `${mainProject.key}-12 “Hoàn thiện API” còn 2 ngày đến hạn (15/12)`,
    };
    const expectedEn = {
      title: 'Task due soon',
      body: `${mainProject.key}-12 “Hoàn thiện API” is due in 2 days (Dec 15)`,
    };

    const [memberPub, pmPub] = await Promise.all([
      clients.member.waitForPublication(
        (p) =>
          p.data.kind === 'created' &&
          p.data.notification.sourceEventId === eventId,
        15_000,
        'assignee task.due_soon realtime publication',
      ),
      clients.pm.waitForPublication(
        (p) =>
          p.data.kind === 'created' &&
          p.data.notification.sourceEventId === eventId,
        15_000,
        'pm task.due_soon realtime publication',
      ),
    ]);

    expect(memberPub.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.member.id,
        template: 'task.due_soon',
        content: { vi: expectedVi, en: expectedEn },
        link: { type: 'task', id: taskId },
      },
    });
    expect(pmPub.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.pm.id,
        template: 'task.due_soon',
        content: { vi: expectedVi, en: expectedEn },
        link: { type: 'task', id: taskId },
      },
    });

    const [memberPage, pmPage] = await Promise.all([
      listNotifications('member', 'limit=20'),
      listNotifications('pm', 'limit=20'),
    ]);
    const memberNotifs = memberPage.items.filter(
      (item) => item.sourceEventId === eventId,
    );
    const pmNotifs = pmPage.items.filter(
      (item) => item.sourceEventId === eventId,
    );
    expect(memberNotifs).toHaveLength(1);
    expect(pmNotifs).toHaveLength(1);
    expect(memberNotifs[0]).toMatchObject({
      template: 'task.due_soon',
      content: { vi: expectedVi, en: expectedEn },
      link: { type: 'task', id: taskId },
    });
    expect(pmNotifs[0]).toMatchObject({
      template: 'task.due_soon',
      content: { vi: expectedVi, en: expectedEn },
      link: { type: 'task', id: taskId },
    });
    expect(
      await stack.notificationsCol.countDocuments({ sourceEventId: eventId }),
    ).toBe(2);

    // 9b. Same person (assignee == PM) -> deduplicated to 1 notification + 1 realtime push
    clients.member.clearBufferedPublications();
    clients.pm.clearBufferedPublications();

    const sameTaskId = randomUUID();
    const sameEventId = randomUUID();
    await stack.publishRawEvent('task.due_soon', {
      id: sameEventId,
      type: 'task',
      action: 'due_soon',
      version: 1,
      source: 'w-resource-management',
      occurredAt: new Date().toISOString(),
      correlationId: `corr-${sameEventId}`,
      actor: { type: 'system', id: 'w-resource-management' },
      data: {
        taskId: sameTaskId,
        taskKey: `${mainProject.key}-13`,
        title: 'Kiểm thử cuối',
        projectId: mainProject.id,
        projectName: mainProject.name,
        dueDate: '2026-12-15',
        daysLeft: 1,
        assigneeId: stack.users.pm.id,
        managerId: stack.users.pm.id,
      },
    });

    const sameExpectedVi = {
      title: 'Task sắp đến hạn',
      body: `${mainProject.key}-13 “Kiểm thử cuối” còn 1 ngày đến hạn (15/12)`,
    };
    const sameExpectedEn = {
      title: 'Task due soon',
      body: `${mainProject.key}-13 “Kiểm thử cuối” is due in 1 day (Dec 15)`,
    };

    const samePub = await clients.pm.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.sourceEventId === sameEventId,
      15_000,
      'deduplicated pm task.due_soon realtime publication',
    );
    expect(samePub.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: stack.users.pm.id,
        template: 'task.due_soon',
        content: { vi: sameExpectedVi, en: sameExpectedEn },
        link: { type: 'task', id: sameTaskId },
      },
    });

    await clients.pm.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.sourceEventId === sameEventId,
      400,
      'duplicate pm task.due_soon realtime publication when assignee == PM',
    );
    await clients.member.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.sourceEventId === sameEventId,
      200,
      'member should not receive task.due_soon when assignee == PM',
    );

    const pmSamePage = await listNotifications('pm', 'limit=20');
    const pmSameNotifs = pmSamePage.items.filter(
      (item) => item.sourceEventId === sameEventId,
    );
    expect(pmSameNotifs).toHaveLength(1);
    expect(pmSameNotifs[0]).toMatchObject({
      template: 'task.due_soon',
      content: { vi: sameExpectedVi, en: sameExpectedEn },
      link: { type: 'task', id: sameTaskId },
    });
    expect(
      await stack.notificationsCol.countDocuments({
        sourceEventId: sameEventId,
      }),
    ).toBe(1);
    expect(await stack.getNotificationDlqCount()).toBe(0);
  });
});
