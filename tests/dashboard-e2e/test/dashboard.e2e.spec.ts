import { randomUUID } from 'node:crypto';
import {
  startDashboardE2EStack,
  until,
  type ActorKey,
  type DashboardE2EStack,
} from './helpers/dashboard-e2e-stack';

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

function stripAsOf<T extends Record<string, any>>(payload: T): Omit<T, 'asOf'> {
  const { asOf: _asOf, ...rest } = payload;
  return rest;
}

jest.setTimeout(240_000);

describe('dashboard cross-service E2E (resource + identity + authorization + approval + activity-log + w-dashboard + gateway + centrifugo)', () => {
  let stack: DashboardE2EStack;

  const today = todayInHoChiMinh();
  const currentWeek = monday(today);

  async function call<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    actor: ActorKey,
    body?: unknown,
    expectedStatus = 200,
  ): Promise<T> {
    const res = await stack.httpRequest<T>(method, url, actor, body);
    expect(res.statusCode).toBe(expectedStatus);
    return res.body;
  }

  beforeAll(async () => {
    stack = await startDashboardE2EStack();
  }, 180_000);

  afterAll(async () => {
    if (stack) {
      await stack.close();
    }
  }, 60_000);

  it('covers member realtime updates, PM warn/over budget cards, SM company & admin views, duplicate redelivery, and empty-read-model reconciliation', async () => {
    const memberClient = await stack.openClient('member');
    await memberClient.subscribe(stack.userChannel(stack.users.member.id));
    memberClient.clearBufferedPublications();

    // 1. Seed warnProject (budget 5h = 300 min), add member, assign task1, log 60 min today.
    const warnProject = await call<{ id: string; name: string; key: string }>(
      'POST',
      '/projects',
      'senior1',
      {
        key: 'DBW',
        name: 'Dashboard Warn Project',
        managerId: stack.users.pm.id,
        budgetHours: 5,
      },
      201,
    );
    await call(
      'POST',
      `/projects/${warnProject.id}/members`,
      'pm',
      { userId: stack.users.member.id },
      201,
    );
    const task1 = await call<{ id: string }>(
      'POST',
      `/projects/${warnProject.id}/tasks`,
      'pm',
      {
        title: 'Implement dashboard feed',
        assigneeId: stack.users.member.id,
      },
      201,
    );

    await until(async () => {
      const me = await call('GET', '/dashboard/me', 'member');
      return me.tasksByStatus.todo === 1;
    }, 'initial task projection in /dashboard/me');

    // Drain any signal emitted from task creation before logging time.
    await memberClient
      .waitForPublication(
        (pub) => pub.data?.kind === 'dashboard.changed',
        5_000,
        'initial task dashboard.changed',
      )
      .catch(() => undefined);
    memberClient.clearBufferedPublications();

    const firstEntry = await call<{ id: string }>(
      'POST',
      '/me/time-entries',
      'member',
      {
        projectId: warnProject.id,
        taskId: task1.id,
        workDate: today,
        durationMinutes: 60,
      },
      201,
    );

    const changedPub = await memberClient.waitForPublication(
      (pub) =>
        pub.data?.kind === 'dashboard.changed' &&
        Array.isArray(pub.data.scopes) &&
        pub.data.scopes.includes('me'),
      15_000,
      'member dashboard.changed after logging time',
    );
    expect(changedPub.data.kind).toBe('dashboard.changed');
    expect(changedPub.data.scopes).toContain('me');

    const meAfterFirstLog = await until(async () => {
      const me = await call('GET', '/dashboard/me', 'member');
      const dayRow = me.weekDays.find((d: any) => d.date === today);
      return dayRow?.minutes === 60 ? me : false;
    }, '/dashboard/me updated to 60 minutes');

    expect(meAfterFirstLog.tasksByStatus).toEqual({
      todo: 1,
      in_progress: 0,
      in_review: 0,
      done: 0,
    });
    expect(meAfterFirstLog.weekDays).toHaveLength(7);
    expect(meAfterFirstLog.trend).toHaveLength(12);
    expect(meAfterFirstLog.trend[0].weekStart < meAfterFirstLog.trend[11].weekStart).toBe(true);
    expect(meAfterFirstLog.trend[11]).toEqual({
      weekStart: currentWeek,
      loggedMinutes: 60,
      approvedMinutes: 0,
    });

    const meFiltered = await call<Record<string, unknown>>(
      'GET',
      '/dashboard/me?widgets=weekDays',
      'member',
    );
    expect(Object.keys(meFiltered).sort()).toEqual(['asOf', 'weekDays']);

    // 2. Log 180 more minutes (total 240 = 80% of 300), submit & approve -> PM sees warn card.
    await call(
      'POST',
      '/me/time-entries',
      'member',
      {
        projectId: warnProject.id,
        taskId: task1.id,
        workDate: today,
        durationMinutes: 180,
      },
      201,
    );
    await call(
      'POST',
      `/projects/${warnProject.id}/timesheets/${currentWeek}/submit`,
      'pm',
    );
    const tsApproval = await until(async () => {
      const page = await call('GET', '/approvals?subjectType=timesheet', 'senior1');
      return page.items.find(
        (item: any) => item.scope?.type === 'project' && item.scope.id === warnProject.id,
      );
    }, 'pending timesheet approval');
    await call('POST', `/approvals/${tsApproval.id}/approve`, 'senior1', {
      note: 'Approved 80% week',
    });

    const warnDetail = await until(async () => {
      const detail = await call('GET', `/dashboard/projects/${warnProject.id}`, 'pm');
      return detail.budget.consumedMinutes === 240 &&
        detail.budget.reservedMinutes === 0 &&
        detail.trend[11]?.approvedMinutes === 240
        ? detail
        : false;
    }, 'warn project approved 240 min');
    expect(warnDetail.budget).toEqual({
      budgetMinutes: 300,
      consumedMinutes: 240,
      reservedMinutes: 0,
      remainingMinutes: 60,
      usageRatio: 0.8,
      level: 'warn',
    });
    expect(warnDetail.trend).toHaveLength(12);
    expect(warnDetail.trend[11]).toEqual({
      weekStart: currentWeek,
      loggedMinutes: 240,
      approvedMinutes: 240,
    });

    // Create overProject (budget 60 min) and record 75 consumedMinutes (125% = over)
    // identically in resource DB and via project.budget_changed so event & snapshot views match.
    const overProject = await call<{ id: string }>(
      'POST',
      '/projects',
      'senior1',
      {
        key: 'DBO',
        name: 'Dashboard Over Project',
        managerId: stack.users.pm.id,
        budgetHours: 1,
      },
      201,
    );
    await until(async () => {
      const res = await stack.httpRequest(
        'GET',
        `/dashboard/projects/${overProject.id}`,
        'pm',
      );
      return res.statusCode === 200;
    }, 'overProject created in w-dashboard');

    const overDoc = await stack.projectsCol.findOne({ _id: overProject.id as any });
    const nextBudgetSeq = Number(overDoc?.budgetSeq ?? 0) + 1;
    await stack.projectsCol.updateOne(
      { _id: overProject.id as any },
      { $set: { consumedMinutes: 75, reservedMinutes: 0, budgetSeq: nextBudgetSeq } },
    );
    await stack.publishRawEvent('project.budget_changed', {
      id: randomUUID(),
      type: 'project',
      action: 'budget_changed',
      version: 1,
      source: 'w-resource-management',
      occurredAt: new Date().toISOString(),
      correlationId: `corr-over-${randomUUID()}`,
      actor: { type: 'system', id: 'w-resource-management' },
      data: {
        projectId: overProject.id,
        budgetMinutes: 60,
        consumedMinutes: 75,
        reservedMinutes: 0,
        budgetSeq: nextBudgetSeq,
      },
    });

    const overDetail = await until(async () => {
      const detail = await call('GET', `/dashboard/projects/${overProject.id}`, 'pm');
      return detail.budget.level === 'over' ? detail : false;
    }, 'over project budget alert in w-dashboard');
    expect(overDetail.budget).toEqual({
      budgetMinutes: 60,
      consumedMinutes: 75,
      reservedMinutes: 0,
      remainingMinutes: -15,
      usageRatio: 1.25,
      level: 'over',
    });

    const pmList = await call('GET', '/dashboard/projects?limit=20', 'pm');
    const warnCard = pmList.items.find((p: any) => p.projectId === warnProject.id);
    const overCard = pmList.items.find((p: any) => p.projectId === overProject.id);
    expect(warnCard?.budget.level).toBe('warn');
    expect(overCard?.budget.level).toBe('over');

    // 3. Create live pending task approval, check company route & role guard.
    await call('POST', `/tasks/${task1.id}/status`, 'member', {
      status: 'in_progress',
    });
    await call('POST', `/tasks/${task1.id}/status`, 'member', {
      status: 'in_review',
    });

    await call('GET', '/dashboard/company', 'member', undefined, 403);
    await call('GET', '/dashboard/admin', 'member', undefined, 403);

    const company = await until(async () => {
      const view = await call('GET', '/dashboard/company', 'senior1');
      return view.pendingApprovals.total >= 1 && view.budgetAlerts.length >= 2
        ? view
        : false;
    }, 'SM company view with pending approval and budget alerts');

    expect(
      company.pendingApprovals.byType.some(
        (row: any) => row.type === 'task' && row.count >= 1,
      ),
    ).toBe(true);
    const bucketSum = company.pendingApprovals.byAge.reduce(
      (sum: number, row: any) => sum + Number(row.count),
      0,
    );
    expect(bucketSum).toBe(company.pendingApprovals.total);
    expect(company.budgetAlerts[0]).toMatchObject({
      projectId: overProject.id,
      level: 'over',
      usageRatio: 1.25,
    });
    expect(company.budgetAlerts[1]).toMatchObject({
      projectId: warnProject.id,
      level: 'warn',
      usageRatio: 0.8,
    });
    expect(company.trend).toHaveLength(12);
    expect(company.topProjects[0]).toMatchObject({
      projectId: warnProject.id,
      minutes: 240,
    });

    // 4. Duplicate event redelivery must not double count.
    const outboxEntry = await until(
      () =>
        stack.outboxCol.findOne({
          routingKey: 'time_entry.created',
          'envelope.data.entryId': firstEntry.id,
          status: 'published',
        }),
      'published time_entry.created outbox record',
    );
    await stack.publishRawEvent(
      'time_entry.created',
      outboxEntry.envelope as Record<string, unknown>,
    );
    await stack.publishRawEvent(
      'time_entry.created',
      outboxEntry.envelope as Record<string, unknown>,
    );

    const sentinelTask = await call<{ id: string }>(
      'POST',
      `/projects/${overProject.id}/tasks`,
      'pm',
      { title: 'Sentinel task after duplicate delivery' },
      201,
    );
    await until(async () => {
      const detail = await call('GET', `/dashboard/projects/${overProject.id}`, 'pm');
      return detail.taskCounts.todo === 1;
    }, 'sentinel task projected after duplicate deliveries');

    const meAfterDuplicates = await call('GET', '/dashboard/me', 'member');
    expect(
      meAfterDuplicates.weekDays.find((d: any) => d.date === today)?.minutes,
    ).toBe(240);
    expect(meAfterDuplicates.trend[11].loggedMinutes).toBe(240);

    // 5. Wait for activity-log ingestion, verify /dashboard/admin, then reconcile empty read model.
    await until(
      () =>
        stack.activitiesCol.findOne({
          'target.type': 'task',
          'target.id': sentinelTask.id,
        }),
      'activity-log ingested sentinel task event',
    );

    const adminView = await call('GET', '/dashboard/admin', 'admin');
    expect(adminView.users.active).toBeGreaterThanOrEqual(6);
    expect(adminView.users.disabled).toBe(0);
    expect(adminView.activityByDay).toHaveLength(30);
    expect(
      adminView.activityByDay.find((row: any) => row.day === today)?.count,
    ).toBeGreaterThan(0);

    const expectedMe = stripAsOf(await call('GET', '/dashboard/me', 'member'));
    const expectedProjects = stripAsOf(
      await call('GET', '/dashboard/projects?limit=20', 'pm'),
    );
    const expectedWarnDetail = stripAsOf(
      await call('GET', `/dashboard/projects/${warnProject.id}`, 'pm'),
    );
    const expectedOverDetail = stripAsOf(
      await call('GET', `/dashboard/projects/${overProject.id}`, 'pm'),
    );
    const expectedCompany = stripAsOf(
      await call('GET', '/dashboard/company', 'senior1'),
    );
    const expectedAdmin = stripAsOf(adminView);

    await stack.restartDashboardWithEmptyReadModel();

    await until(async () => {
      const res = await stack.httpRequest(
        'GET',
        `/dashboard/projects/${overProject.id}`,
        'pm',
      );
      return (
        res.statusCode === 200 &&
        res.body?.taskCounts?.todo === 1 &&
        res.body?.budget?.level === 'over'
      );
    }, 'empty-read-model startup reconciliation completed');

    expect(stripAsOf(await call('GET', '/dashboard/me', 'member'))).toEqual(
      expectedMe,
    );
    expect(
      stripAsOf(await call('GET', '/dashboard/projects?limit=20', 'pm')),
    ).toEqual(expectedProjects);
    expect(
      stripAsOf(await call('GET', `/dashboard/projects/${warnProject.id}`, 'pm')),
    ).toEqual(expectedWarnDetail);
    expect(
      stripAsOf(await call('GET', `/dashboard/projects/${overProject.id}`, 'pm')),
    ).toEqual(expectedOverDetail);
    expect(
      stripAsOf(await call('GET', '/dashboard/company', 'senior1')),
    ).toEqual(expectedCompany);
    expect(stripAsOf(await call('GET', '/dashboard/admin', 'admin'))).toEqual(
      expectedAdmin,
    );
  });
});
