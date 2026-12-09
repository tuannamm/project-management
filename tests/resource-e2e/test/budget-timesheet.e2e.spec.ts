import assert from 'node:assert/strict';
import { startResourceStack } from './helpers/resource-stack';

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

async function eventually<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  description = 'condition',
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | undefined;
  while (Date.now() < deadline) {
    lastValue = await read();
    if (accept(lastValue)) return lastValue;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(
    `Timed out waiting for ${description}; last value: ${JSON.stringify(lastValue)}`,
  );
}

jest.setTimeout(180_000);

describe('BT5 full-stack E2E: project timesheets, review audit, budget reservation & race', () => {
  let stack: Awaited<ReturnType<typeof startResourceStack>>;

  const baseWeek = addDays(monday(todayInHoChiMinh()), -7);

  beforeAll(async () => {
    stack = await startResourceStack({
      withActivityLog: true,
      suite: 'budget-timesheet-e2e',
    });
    for (const actor of ['senior', 'senior2', 'memberA', 'memberB', 'memberC'] as const) {
      await stack.request('GET', '/me', actor);
    }
  }, 180_000);

  afterAll(async () => {
    if (stack) {
      await stack.close();
    }
  }, 60_000);

  it('Scenarios 1-3 & 7: member logging, PM submit/lock, SM review edits/audit, over-budget 409, trim & approve, list-view & activity', async () => {
    const { request, rawRequest, users } = stack;
    const w1 = baseWeek;
    const emptyWeek = addDays(w1, -7);

    // Scenario 1: project with 3h (180 min) budget
    const project = await request(
      'POST',
      '/projects',
      'senior',
      {
        key: 'BT1',
        name: 'Budget Timesheet Project',
        managerId: users.memberA.id,
        budgetHours: 3,
      },
      201,
    );
    expect(project).toMatchObject({
      budgetMinutes: 180,
      consumedMinutes: 0,
      reservedMinutes: 0,
    });
    const listBefore = await request('GET', '/projects?limit=20', 'senior');
    expect(listBefore.items.find((item: any) => item.id === project.id)).toMatchObject({
      budgetMinutes: 180,
      consumedMinutes: 0,
      reservedMinutes: 0,
    });

    await request(
      'POST',
      `/projects/${project.id}/members`,
      'memberA',
      { userId: users.memberB.id },
      201,
    );
    await request(
      'POST',
      `/projects/${project.id}/members`,
      'memberA',
      { userId: users.memberC.id },
      201,
    );

    const task1 = await request(
      'POST',
      `/projects/${project.id}/tasks`,
      'memberA',
      { title: 'Backend API', assigneeId: users.memberB.id },
      201,
    );
    const task2 = await request(
      'POST',
      `/projects/${project.id}/tasks`,
      'memberA',
      { title: 'Frontend UI', assigneeId: users.memberB.id },
      201,
    );

    // 400 on 10 min and missing taskId
    const badDuration = await rawRequest('POST', '/me/time-entries', 'memberB', {
      projectId: project.id,
      taskId: task1.id,
      workDate: w1,
      durationMinutes: 10,
    });
    expect(badDuration.statusCode).toBe(400);

    const missingTask = await rawRequest('POST', '/me/time-entries', 'memberB', {
      projectId: project.id,
      workDate: w1,
      durationMinutes: 30,
    });
    expect(missingTask.statusCode).toBe(400);

    // Valid quarter-hour entries across members
    const e1 = await request(
      'POST',
      '/me/time-entries',
      'memberB',
      {
        projectId: project.id,
        taskId: task1.id,
        workDate: w1,
        durationMinutes: 60,
      },
      201,
    );
    const e2 = await request(
      'POST',
      '/me/time-entries',
      'memberB',
      {
        projectId: project.id,
        taskId: task2.id,
        workDate: addDays(w1, 1),
        durationMinutes: 45,
      },
      201,
    );
    const e3 = await request(
      'POST',
      '/me/time-entries',
      'memberC',
      {
        projectId: project.id,
        taskId: task1.id,
        workDate: addDays(w1, 2),
        durationMinutes: 30,
      },
      201,
    );
    expect([e1.durationMinutes, e2.durationMinutes, e3.durationMinutes]).toEqual([
      60,
      45,
      30,
    ]);

    const virtual = await request(
      'GET',
      `/projects/${project.id}/timesheets/weeks/${w1}`,
      'memberA',
    );
    expect(virtual).toMatchObject({
      id: null,
      projectId: project.id,
      weekStart: w1,
      status: 'draft',
      totalMinutes: 135,
    });
    expect(virtual.entries).toHaveLength(3);

    // Non-PM cannot submit; empty week cannot be submitted
    await request(
      'POST',
      `/projects/${project.id}/timesheets/${w1}/submit`,
      'memberB',
      undefined,
      403,
      'NOT_PROJECT_MANAGER',
    );
    await request(
      'POST',
      `/projects/${project.id}/timesheets/${emptyWeek}/submit`,
      'memberA',
      undefined,
      409,
      'TIMESHEET_EMPTY',
    );

    // PM submits
    const submitted = await request(
      'POST',
      `/projects/${project.id}/timesheets/${w1}/submit`,
      'memberA',
    );
    expect(submitted).toMatchObject({
      projectId: project.id,
      weekStart: w1,
      status: 'submitted',
      submittedBy: users.memberA.id,
      totalMinutes: 135,
      version: 1,
    });
    expect(submitted.id).toBeTruthy();

    const listPage = await request(
      'GET',
      `/projects/${project.id}/timesheets`,
      'memberA',
    );
    expect(listPage.items).toHaveLength(1);
    expect(listPage.items[0]).toMatchObject({
      id: submitted.id,
      status: 'submitted',
      totalMinutes: 135,
    });
    expect(listPage.pageInfo).toBeDefined();

    // Member cannot edit entries of submitted week (409 TIMESHEET_LOCKED)
    await request(
      'POST',
      '/me/time-entries',
      'memberB',
      {
        projectId: project.id,
        taskId: task1.id,
        workDate: addDays(w1, 3),
        durationMinutes: 15,
      },
      409,
      'TIMESHEET_LOCKED',
    );
    await request(
      'PATCH',
      `/time-entries/${e1.id}`,
      'memberB',
      { durationMinutes: 75 },
      409,
      'TIMESHEET_LOCKED',
    );
    await request(
      'DELETE',
      `/time-entries/${e1.id}`,
      'memberB',
      undefined,
      409,
      'TIMESHEET_LOCKED',
    );

    // Scenario 2: SM opens timesheet and budget-impact
    const detailBefore = await request(
      'GET',
      `/timesheets/${submitted.id}`,
      'senior',
    );
    expect(detailBefore.status).toBe('submitted');
    expect(detailBefore.entries).toHaveLength(3);
    for (const row of detailBefore.entries) {
      expect(row.adjustments).toEqual([]);
    }

    const impactBefore = await request(
      'GET',
      `/timesheets/${submitted.id}/budget-impact`,
      'senior',
    );
    expect(impactBefore).toEqual({
      timesheetId: submitted.id,
      projectId: project.id,
      budgetMinutes: 180,
      consumedMinutes: 0,
      reservedMinutes: 0,
      requestedMinutes: 135,
      remainingMinutes: 180,
      shortfallMinutes: 0,
      exceedsBudget: false,
    });

    // Member and PM cannot use SM review entry routes
    for (const actor of ['memberB', 'memberA'] as const) {
      await request(
        'POST',
        `/timesheets/${submitted.id}/entries`,
        actor,
        {
          taskId: task1.id,
          workDate: addDays(w1, 3),
          durationMinutes: 15,
        },
        403,
        'FORBIDDEN',
      );
      await request(
        'PATCH',
        `/timesheets/${submitted.id}/entries/${e1.id}`,
        actor,
        { durationMinutes: 75 },
        403,
        'FORBIDDEN',
      );
      await request(
        'DELETE',
        `/timesheets/${submitted.id}/entries/${e1.id}`,
        actor,
        undefined,
        403,
        'FORBIDDEN',
      );
    }

    // SM adds entry -> owned by SM, carries budgetImpact and audit trail
    const addResult = await request(
      'POST',
      `/timesheets/${submitted.id}/entries`,
      'senior',
      {
        taskId: task1.id,
        workDate: addDays(w1, 3),
        durationMinutes: 60,
        note: 'SM review add',
      },
      201,
    );
    expect(addResult.entry).toMatchObject({
      userId: users.senior.id,
      projectId: project.id,
      taskId: task1.id,
      workDate: addDays(w1, 3),
      durationMinutes: 60,
      note: 'SM review add',
    });
    expect(addResult.entry.adjustments).toEqual([
      {
        by: users.senior.id,
        at: expect.any(String),
        kind: 'created',
      },
    ]);
    expect(addResult.budgetImpact).toEqual({
      timesheetId: submitted.id,
      projectId: project.id,
      budgetMinutes: 180,
      consumedMinutes: 0,
      reservedMinutes: 0,
      requestedMinutes: 195,
      remainingMinutes: 180,
      shortfallMinutes: 15,
      exceedsBudget: true,
    });
    const smEntry = addResult.entry;

    // SM updates memberB entry -> preserves userId, records before snapshot
    const updateResult = await request(
      'PATCH',
      `/timesheets/${submitted.id}/entries/${e1.id}`,
      'senior',
      { durationMinutes: 90, note: 'SM adjusted' },
    );
    expect(updateResult.entry).toMatchObject({
      id: e1.id,
      userId: users.memberB.id,
      durationMinutes: 90,
      note: 'SM adjusted',
    });
    expect(updateResult.entry.adjustments).toEqual([
      {
        by: users.senior.id,
        at: expect.any(String),
        kind: 'updated',
        before: {
          userId: users.memberB.id,
          taskId: task1.id,
          workDate: w1,
          durationMinutes: 60,
          billable: false,
        },
      },
    ]);
    expect(updateResult.budgetImpact).toMatchObject({
      requestedMinutes: 225,
      shortfallMinutes: 45,
      exceedsBudget: true,
    });

    // SM deletes memberC entry -> soft delete with deletedAt/deletedBy & audit
    const deleteResult = await request(
      'DELETE',
      `/timesheets/${submitted.id}/entries/${e3.id}`,
      'senior',
    );
    expect(deleteResult.entry).toMatchObject({
      id: e3.id,
      deletedBy: users.senior.id,
    });
    expect(deleteResult.entry.deletedAt).toBeTruthy();
    expect(deleteResult.entry.adjustments).toEqual([
      {
        by: users.senior.id,
        at: expect.any(String),
        kind: 'deleted',
        before: {
          userId: users.memberC.id,
          taskId: task1.id,
          workDate: addDays(w1, 2),
          durationMinutes: 30,
          billable: false,
        },
      },
    ]);
    expect(deleteResult.budgetImpact).toMatchObject({
      requestedMinutes: 195,
      shortfallMinutes: 15,
      exceedsBudget: true,
    });

    const detailAfterEdits = await request(
      'GET',
      `/timesheets/${submitted.id}`,
      'senior',
    );
    expect(detailAfterEdits.totalMinutes).toBe(195);
    expect(detailAfterEdits.entries).toHaveLength(4);
    const deletedRow = detailAfterEdits.entries.find((r: any) => r.id === e3.id);
    expect(deletedRow.deletedAt).toBeTruthy();
    expect(deletedRow.deletedBy).toBe(users.senior.id);

    // Scenario 3: Over-budget approval rejected with 409 BUDGET_EXCEEDED
    const approvalReq = await eventually(
      async () =>
        (
          await request('GET', '/approvals?subjectType=timesheet', 'senior')
        ).items.find((item: any) => item.subject?.id === submitted.id),
      Boolean,
      'timesheet approval request in senior inbox',
    );

    const rejectedPrecheck = await request(
      'POST',
      `/approvals/${approvalReq.id}/approve`,
      'senior',
      { note: 'Attempt over budget' },
      409,
      'APPROVAL_PRECHECK_REJECTED',
    );
    expect(rejectedPrecheck.details).toEqual({
      reason: 'BUDGET_EXCEEDED',
      details: {
        projectId: project.id,
        budgetMinutes: 180,
        consumedMinutes: 0,
        reservedMinutes: 0,
        requestedMinutes: 195,
        shortfallMinutes: 15,
      },
    });

    // Nothing committed or reserved
    expect(
      await request('GET', `/approvals/${approvalReq.id}`, 'senior'),
    ).toMatchObject({ status: 'pending' });
    expect(
      await request('GET', `/projects/${project.id}`, 'senior'),
    ).toMatchObject({
      budgetMinutes: 180,
      consumedMinutes: 0,
      reservedMinutes: 0,
    });

    // SM trims SM-added entry from 60 -> 30 (total 165 <= 180)
    const trimResult = await request(
      'PATCH',
      `/timesheets/${submitted.id}/entries/${smEntry.id}`,
      'senior',
      { durationMinutes: 30 },
    );
    expect(trimResult.budgetImpact).toMatchObject({
      requestedMinutes: 165,
      shortfallMinutes: 0,
      exceedsBudget: false,
    });

    // Approve now succeeds
    const approvedReq = await request(
      'POST',
      `/approvals/${approvalReq.id}/approve`,
      'senior',
      { note: 'Within budget' },
    );
    expect(approvedReq.status).toBe('approved');

    const approvedSheet = await eventually(
      () => request('GET', `/timesheets/${submitted.id}`, 'senior'),
      (sheet: any) => sheet.status === 'approved',
      'timesheet transitions to approved after trim',
    );
    expect(approvedSheet).toMatchObject({
      status: 'approved',
      reviewedBy: users.senior.id,
      reviewNote: 'Within budget',
      totalMinutes: 165,
    });

    // Project and list view show consumedMinutes = 165, reservedMinutes = 0
    expect(
      await request('GET', `/projects/${project.id}`, 'senior'),
    ).toMatchObject({
      budgetMinutes: 180,
      consumedMinutes: 165,
      reservedMinutes: 0,
    });
    const listAfter = await request('GET', '/projects?limit=20', 'senior');
    expect(listAfter.items.find((item: any) => item.id === project.id)).toMatchObject({
      budgetMinutes: 180,
      consumedMinutes: 165,
      reservedMinutes: 0,
    });

    // Scenario 7: Activity log records timesheet.submitted and approval_request.approved
    const expectedLabel = `Timesheet ${project.name} tuần ${w1}`;
    const activities = await eventually(
      () => request('GET', `/projects/${project.id}/activities?limit=20`, 'memberA'),
      (page: any) =>
        page.items.some(
          (entry: any) =>
            entry.type === 'timesheet' &&
            entry.action === 'submitted' &&
            entry.target?.id === submitted.id,
        ) &&
        page.items.some(
          (entry: any) =>
            entry.type === 'approval_request' &&
            entry.action === 'approved' &&
            entry.target?.id === submitted.id,
        ),
      'timesheet submitted and approved activities recorded',
    );
    const submitAct = activities.items.find(
      (entry: any) =>
        entry.type === 'timesheet' &&
        entry.action === 'submitted' &&
        entry.target?.id === submitted.id,
    );
    expect(submitAct).toMatchObject({
      actor: { id: users.memberA.id },
      target: { type: 'timesheet', id: submitted.id, label: expectedLabel },
      scope: { projectId: project.id, label: project.name },
    });
    const approveAct = activities.items.find(
      (entry: any) =>
        entry.type === 'approval_request' &&
        entry.action === 'approved' &&
        entry.target?.id === submitted.id,
    );
    expect(approveAct).toMatchObject({
      actor: { id: users.senior.id },
      target: { type: 'timesheet', id: submitted.id, label: expectedLabel },
      scope: { projectId: project.id, label: project.name },
    });
  });

  it('Scenario 4: two SMs concurrently approve two timesheets of same project -> exactly one succeeds, budget never exceeded', async () => {
    const { request, rawRequest, users } = stack;
    const wA = addDays(baseWeek, -7);
    const wB = addDays(baseWeek, -14);

    const project = await request(
      'POST',
      '/projects',
      'senior',
      {
        key: 'BT4',
        name: 'Concurrent Budget Race',
        managerId: users.memberA.id,
        budgetHours: 2,
      },
      201,
    );
    await request(
      'POST',
      `/projects/${project.id}/members`,
      'memberA',
      { userId: users.memberB.id },
      201,
    );
    const task = await request(
      'POST',
      `/projects/${project.id}/tasks`,
      'memberA',
      { title: 'Race Task', assigneeId: users.memberB.id },
      201,
    );

    // 90 min each -> each fits 120 min alone, 180 > 120 together
    await request(
      'POST',
      '/me/time-entries',
      'memberB',
      { projectId: project.id, taskId: task.id, workDate: wA, durationMinutes: 90 },
      201,
    );
    await request(
      'POST',
      '/me/time-entries',
      'memberB',
      { projectId: project.id, taskId: task.id, workDate: wB, durationMinutes: 90 },
      201,
    );

    const sheetA = await request(
      'POST',
      `/projects/${project.id}/timesheets/${wA}/submit`,
      'memberA',
    );
    const sheetB = await request(
      'POST',
      `/projects/${project.id}/timesheets/${wB}/submit`,
      'memberA',
    );

    const reqA = await eventually(
      async () =>
        (
          await request('GET', '/approvals?subjectType=timesheet', 'senior')
        ).items.find((item: any) => item.subject?.id === sheetA.id),
      Boolean,
      'sheetA approval request in senior inbox',
    );
    const reqB = await eventually(
      async () =>
        (
          await request('GET', '/approvals?subjectType=timesheet', 'senior2')
        ).items.find((item: any) => item.subject?.id === sheetB.id),
      Boolean,
      'sheetB approval request in senior2 inbox',
    );

    const [resA, resB] = await Promise.all([
      rawRequest('POST', `/approvals/${reqA.id}/approve`, 'senior', { note: 'SM1' }),
      rawRequest('POST', `/approvals/${reqB.id}/approve`, 'senior2', { note: 'SM2' }),
    ]);

    const outcomes = [
      { res: resA, sheetId: sheetA.id },
      { res: resB, sheetId: sheetB.id },
    ];
    const winners = outcomes.filter((o) => o.res.statusCode === 200);
    const losers = outcomes.filter((o) => o.res.statusCode === 409);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0].res.body.status).toBe('approved');
    expect(losers[0].res.body).toMatchObject({
      code: 'APPROVAL_PRECHECK_REJECTED',
      details: {
        reason: 'BUDGET_EXCEEDED',
        details: {
          projectId: project.id,
          budgetMinutes: 120,
          requestedMinutes: 90,
        },
      },
    });

    await eventually(
      () => request('GET', `/timesheets/${winners[0].sheetId}`, 'senior'),
      (sheet: any) => sheet.status === 'approved',
      'winning timesheet becomes approved',
    );
    expect(
      await request('GET', `/timesheets/${losers[0].sheetId}`, 'senior'),
    ).toMatchObject({ status: 'submitted' });

    expect(
      await request('GET', `/projects/${project.id}`, 'senior'),
    ).toMatchObject({
      budgetMinutes: 120,
      consumedMinutes: 90,
      reservedMinutes: 0,
    });
    const listPage = await request('GET', '/projects?limit=20', 'senior');
    expect(listPage.items.find((item: any) => item.id === project.id)).toMatchObject({
      budgetMinutes: 120,
      consumedMinutes: 90,
      reservedMinutes: 0,
    });
  });

  it('Scenario 5: reject -> member fixes own entry (SM entry protected) -> PM resubmits -> SM approves', async () => {
    const { request, users } = stack;
    const w5 = addDays(baseWeek, -21);

    const project = await request(
      'POST',
      '/projects',
      'senior',
      {
        key: 'BT5',
        name: 'Reject Resubmit Flow',
        managerId: users.memberA.id,
        budgetHours: 4,
      },
      201,
    );
    await request(
      'POST',
      `/projects/${project.id}/members`,
      'memberA',
      { userId: users.memberB.id },
      201,
    );
    const task = await request(
      'POST',
      `/projects/${project.id}/tasks`,
      'memberA',
      { title: 'Fixable Task', assigneeId: users.memberB.id },
      201,
    );

    const memberEntry = await request(
      'POST',
      '/me/time-entries',
      'memberB',
      { projectId: project.id, taskId: task.id, workDate: w5, durationMinutes: 90 },
      201,
    );
    const submitted = await request(
      'POST',
      `/projects/${project.id}/timesheets/${w5}/submit`,
      'memberA',
    );

    const req1 = await eventually(
      async () =>
        (
          await request('GET', '/approvals?subjectType=timesheet', 'senior')
        ).items.find((item: any) => item.subject?.id === submitted.id),
      Boolean,
      'Scenario 5 first approval request',
    );

    // SM adds an entry during review, then rejects
    const smAdded = (
      await request(
        'POST',
        `/timesheets/${submitted.id}/entries`,
        'senior',
        { taskId: task.id, workDate: addDays(w5, 1), durationMinutes: 30 },
        201,
      )
    ).entry;

    await request('POST', `/approvals/${req1.id}/reject`, 'senior', {
      note: 'Adjust member entry',
    });

    const rejected = await eventually(
      () => request('GET', `/timesheets/${submitted.id}`, 'senior'),
      (sheet: any) => sheet.status === 'rejected',
      'Scenario 5 timesheet rejected',
    );
    expect(rejected.reviewNote).toBe('Adjust member entry');

    // Member edits own entry; PM cannot edit member entry; nobody can edit SM entry on member routes
    const fixed = await request(
      'PATCH',
      `/time-entries/${memberEntry.id}`,
      'memberB',
      { durationMinutes: 60 },
    );
    expect(fixed.durationMinutes).toBe(60);

    await request(
      'PATCH',
      `/time-entries/${memberEntry.id}`,
      'memberA',
      { durationMinutes: 45 },
      404,
      'TIME_ENTRY_NOT_FOUND',
    );
    await request(
      'PATCH',
      `/time-entries/${smAdded.id}`,
      'memberB',
      { durationMinutes: 45 },
      404,
      'TIME_ENTRY_NOT_FOUND',
    );
    await request(
      'PATCH',
      `/time-entries/${smAdded.id}`,
      'senior',
      { durationMinutes: 45 },
      403,
      'ENTRY_REVIEWED_BY_SM',
    );
    await request(
      'DELETE',
      `/time-entries/${smAdded.id}`,
      'senior',
      undefined,
      403,
      'ENTRY_REVIEWED_BY_SM',
    );

    // PM resubmits -> SM approves
    const resubmitted = await request(
      'POST',
      `/projects/${project.id}/timesheets/${w5}/submit`,
      'memberA',
    );
    expect(resubmitted).toMatchObject({
      id: submitted.id,
      status: 'submitted',
      totalMinutes: 90,
    });
    expect(resubmitted.version).toBeGreaterThan(rejected.version);

    const req2 = await eventually(
      async () =>
        (
          await request('GET', '/approvals?subjectType=timesheet', 'senior')
        ).items.find(
          (item: any) =>
            item.subject?.id === submitted.id && item.id !== req1.id,
        ),
      Boolean,
      'Scenario 5 second approval request',
    );
    await request('POST', `/approvals/${req2.id}/approve`, 'senior', {
      note: 'Approved after fix',
    });

    await eventually(
      () => request('GET', `/timesheets/${submitted.id}`, 'senior'),
      (sheet: any) => sheet.status === 'approved',
      'Scenario 5 timesheet approved',
    );
    expect(
      await request('GET', `/projects/${project.id}`, 'senior'),
    ).toMatchObject({
      budgetMinutes: 240,
      consumedMinutes: 90,
      reservedMinutes: 0,
    });
  });

  it('Scenario 6: project without budget -> approve always allowed', async () => {
    const { request, users } = stack;
    const w6 = addDays(baseWeek, -28);

    const project = await request(
      'POST',
      '/projects',
      'senior',
      {
        key: 'BT6',
        name: 'Unlimited Budget Project',
        managerId: users.memberA.id,
      },
      201,
    );
    expect(project.budgetMinutes).toBeNull();

    await request(
      'POST',
      `/projects/${project.id}/members`,
      'memberA',
      { userId: users.memberB.id },
      201,
    );
    const task = await request(
      'POST',
      `/projects/${project.id}/tasks`,
      'memberA',
      { title: 'Unlimited Task', assigneeId: users.memberB.id },
      201,
    );

    await request(
      'POST',
      '/me/time-entries',
      'memberB',
      { projectId: project.id, taskId: task.id, workDate: w6, durationMinutes: 600 },
      201,
    );
    const submitted = await request(
      'POST',
      `/projects/${project.id}/timesheets/${w6}/submit`,
      'memberA',
    );

    const impact = await request(
      'GET',
      `/timesheets/${submitted.id}/budget-impact`,
      'senior',
    );
    expect(impact).toEqual({
      timesheetId: submitted.id,
      projectId: project.id,
      budgetMinutes: null,
      consumedMinutes: 0,
      reservedMinutes: 0,
      requestedMinutes: 600,
      remainingMinutes: null,
      shortfallMinutes: 0,
      exceedsBudget: false,
    });

    const req = await eventually(
      async () =>
        (
          await request('GET', '/approvals?subjectType=timesheet', 'senior')
        ).items.find((item: any) => item.subject?.id === submitted.id),
      Boolean,
      'Scenario 6 unlimited project approval request',
    );
    await request('POST', `/approvals/${req.id}/approve`, 'senior', {
      note: 'Unlimited approved',
    });

    await eventually(
      () => request('GET', `/timesheets/${submitted.id}`, 'senior'),
      (sheet: any) => sheet.status === 'approved',
      'Scenario 6 timesheet approved',
    );

    expect(
      await request('GET', `/projects/${project.id}`, 'senior'),
    ).toMatchObject({
      budgetMinutes: null,
      consumedMinutes: 600,
      reservedMinutes: 0,
    });
    const listPage = await request('GET', '/projects?limit=20', 'senior');
    expect(listPage.items.find((item: any) => item.id === project.id)).toMatchObject({
      budgetMinutes: null,
      consumedMinutes: 600,
      reservedMinutes: 0,
    });
  });

  it('Scenario 8: SM can add members and change PM, but an SM can never join as member or PM (409 SENIOR_MANAGER_NOT_ALLOWED)', async () => {
    const { request, users } = stack;

    await request(
      'POST',
      '/projects',
      'senior',
      {
        key: 'SMNO1',
        name: 'Blocked SM PM',
        managerId: users.senior2.id,
      },
      409,
      'SENIOR_MANAGER_NOT_ALLOWED',
    );

    const project = await request(
      'POST',
      '/projects',
      'senior',
      {
        key: 'SMOK1',
        name: 'SM Guards',
        managerId: users.memberA.id,
      },
      201,
    );
    await request(
      'POST',
      `/projects/${project.id}/members`,
      'senior',
      { userId: users.memberB.id },
      201,
    );
    const changed = await request(
      'PUT',
      `/projects/${project.id}/manager`,
      'senior',
      { userId: users.memberC.id },
      200,
    );
    expect(changed.managerId).toBe(users.memberC.id);

    await request(
      'POST',
      `/projects/${project.id}/members`,
      'senior',
      { userId: users.senior2.id },
      409,
      'SENIOR_MANAGER_NOT_ALLOWED',
    );
    await request(
      'PUT',
      `/projects/${project.id}/manager`,
      'senior',
      { userId: users.senior.id },
      409,
      'SENIOR_MANAGER_NOT_ALLOWED',
    );

    // SM-adjusted entries cannot be edited or deleted by member/PM after rejection (403 ENTRY_REVIEWED_BY_SM)
    const w8 = addDays(baseWeek, -35);
    const t8 = await request(
      'POST',
      `/projects/${project.id}/tasks`,
      'memberC',
      { title: 'SM Touched Entry Task', assigneeId: users.memberB.id },
      201,
    );
    const eMember = await request(
      'POST',
      '/me/time-entries',
      'memberB',
      { projectId: project.id, taskId: t8.id, workDate: w8, durationMinutes: 60 },
      201,
    );
    const ePm = await request(
      'POST',
      '/me/time-entries',
      'memberC',
      { projectId: project.id, taskId: t8.id, workDate: addDays(w8, 1), durationMinutes: 45 },
      201,
    );
    const s8 = await request(
      'POST',
      `/projects/${project.id}/timesheets/${w8}/submit`,
      'memberC',
    );
    const req8 = await eventually(
      async () =>
        (
          await request('GET', '/approvals?subjectType=timesheet', 'senior')
        ).items.find((item: any) => item.subject?.id === s8.id),
      Boolean,
      'Scenario 8 approval request',
    );
    await request('PATCH', `/timesheets/${s8.id}/entries/${eMember.id}`, 'senior', {
      durationMinutes: 90,
    });
    await request('PATCH', `/timesheets/${s8.id}/entries/${ePm.id}`, 'senior', {
      durationMinutes: 60,
    });
    await request('POST', `/approvals/${req8.id}/reject`, 'senior', {
      note: 'Adjusted by SM',
    });
    await eventually(
      () => request('GET', `/timesheets/${s8.id}`, 'senior'),
      (sheet: any) => sheet.status === 'rejected',
      'Scenario 8 rejected',
    );
    for (const [actorKey, entryId] of [
      ['memberB', eMember.id],
      ['memberC', ePm.id],
    ] as const) {
      await request(
        'PATCH',
        `/time-entries/${entryId}`,
        actorKey,
        { durationMinutes: 15 },
        403,
        'ENTRY_REVIEWED_BY_SM',
      );
      await request(
        'DELETE',
        `/time-entries/${entryId}`,
        actorKey,
        undefined,
        403,
        'ENTRY_REVIEWED_BY_SM',
      );
    }
    await request('POST', `/projects/${project.id}/timesheets/${w8}/submit`, 'memberC');
    const smEditNextRound = await request(
      'PATCH',
      `/timesheets/${s8.id}/entries/${eMember.id}`,
      'senior',
      { durationMinutes: 75 },
    );
    expect(smEditNextRound.entry.durationMinutes).toBe(75);
  });
});
