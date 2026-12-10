import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startResourceStack } from './helpers/resource-stack';

jest.setTimeout(180_000);

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  let value: T | undefined;
  while (Date.now() < deadline) {
    value = await read();
    if (accept(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`Timed out; last value: ${JSON.stringify(value)}`);
}

function addDays(date: string, amount: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + amount);
  return value.toISOString().slice(0, 10);
}

// Monday of the previous week in the service timezone, so no work date is in the future.
function lastWeek(): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  return addDays(today, -((weekday + 6) % 7) - 7);
}

describe('project submission edge cases across gateway, resource, approval and activity', () => {
  let stack: Awaited<ReturnType<typeof startResourceStack>>;
  const week = lastWeek();
  const emptyWeek = addDays(week, -14);

  beforeAll(async () => {
    stack = await startResourceStack({ withActivityLog: true, suite: 'project-submit-gaps-e2e' });
    for (const actor of ['senior', 'memberA', 'memberB', 'memberC']) await stack.request('GET', '/me', actor);
  });
  afterAll(async () => { if (stack) await stack.close(); });

  const getProject = (id: string) => stack.request('GET', `/projects/${id}`, 'senior');
  const projectWhen = (id: string, status: string) =>
    eventually(() => getProject(id), (value: any) => value.status === status);
  const getReview = (id: string) => stack.request('GET', `/projects/${id}/review?limit=100`, 'senior');

  async function approval(type: string, id: string, actor: string, previous?: string) {
    return eventually(async () => (await stack.request('GET', `/approvals?subjectType=${type}`, actor)).items
      .find((item: any) => item.subject?.id === id && item.id !== previous), Boolean);
  }

  async function activities(projectId: string, expected: Array<[string, string]>) {
    await eventually(
      () => stack.request('GET', `/projects/${projectId}/activities?limit=100`, 'senior'),
      (value: any) => expected.every(([type, action]) =>
        value.items.some((item: any) => item.type === type && item.action === action)),
    );
  }

  /** Project with one task and a submitted (not yet decided) week holding one entry per duration. */
  async function submittedWeek(key: string, durations: number[], pm = 'memberA') {
    const { request, users } = stack;
    const project = await request('POST', '/projects', 'senior', {
      key, name: `Project ${key}`, managerId: users[pm].id, budgetHours: 10,
    }, 201);
    await request('POST', `/projects/${project.id}/members`, pm, { userId: users.memberB.id }, 201);
    const task = await request('POST', `/projects/${project.id}/tasks`, pm, {
      title: 'Finish work', assigneeId: users.memberB.id,
    }, 201);
    const entries: any[] = [];
    for (const [offset, durationMinutes] of durations.entries()) {
      entries.push(await request('POST', '/me/time-entries', 'memberB', {
        projectId: project.id, taskId: task.id, workDate: addDays(week, offset), durationMinutes,
      }, 201));
    }
    const sheet = await request('POST', `/projects/${project.id}/timesheets/${week}/submit`, pm);
    const sheetRequest = await approval('timesheet', sheet.id, 'senior');
    return { project, task, entries, sheet, sheetRequest };
  }

  /** Same project with the week approved and the task done, so it can be submitted. */
  async function readyProject(key: string, durations: number[] = [60], pm = 'memberA') {
    const { request } = stack;
    const built = await submittedWeek(key, durations, pm);
    await request('POST', `/approvals/${built.sheetRequest.id}/approve`, 'senior', { note: 'Approved' });
    await eventually(() => request('GET', `/timesheets/${built.sheet.id}`, 'senior'),
      (value: any) => value.status === 'approved');
    await request('POST', `/tasks/${built.task.id}/status`, 'memberB', { status: 'in_progress' });
    await request('POST', `/tasks/${built.task.id}/status`, 'memberB', { status: 'in_review' });
    const taskRequest = await approval('task', built.task.id, pm);
    await request('POST', `/approvals/${taskRequest.id}/approve`, pm, { note: 'Approved' });
    await eventually(() => request('GET', `/tasks/${built.task.id}`, pm), (value: any) => value.status === 'done');
    return built;
  }

  it.each([
    { decision: 'approve', status: 'approved', key: 'GAPAA', consumed: 60 },
    { decision: 'reject', status: 'rejected', key: 'GAPAR', consumed: 0 },
  ])('applies a timesheet $decision after the project was archived', async ({ decision, status, key, consumed }) => {
    const { request } = stack;
    const { project, entries, sheet, sheetRequest } = await submittedWeek(key, [60]);
    await request('POST', `/projects/${project.id}/archive`, 'senior');

    await request('POST', `/approvals/${sheetRequest.id}/${decision}`, 'senior', { note: 'Decided after archive' });

    const decided = await eventually(() => request('GET', `/timesheets/${sheet.id}`, 'senior'),
      (value: any) => value.status === status);
    const row = decided.entries.find((item: any) => item.id === entries[0].id);
    if (status === 'approved') expect(row.approval).toMatchObject({ approvedMinutes: 60 });
    else expect(row.approval).toBeNull();
    expect(await getProject(project.id)).toMatchObject({
      status: 'archived', consumedMinutes: consumed, reservedMinutes: 0,
    });
    await activities(project.id, [['approval_request', status]]);
  });

  it('keeps SM review edits through rejection, resubmits as round 2 and settles them on approval', async () => {
    const { request } = stack;
    const { project, task, entries } = await readyProject('GAPRV', [60, 30]);
    expect((await getProject(project.id)).consumedMinutes).toBe(90);
    await request('POST', `/projects/${project.id}/submit`, 'memberA');
    const first = await approval('project', project.id, 'senior');

    const opened = await getReview(project.id);
    const added = await request('POST', `/projects/${project.id}/review/entries`, 'senior', {
      reviewRound: 1, version: opened.project.version, taskId: task.id,
      workDate: emptyWeek, durationMinutes: 45,
    }, 201);
    const removed = opened.entries.items.find((item: any) => item.id === entries[1].id);
    const afterDelete = await request('DELETE',
      `/projects/${project.id}/review/entries/${removed.id}?version=${removed.version}&reviewRound=1`, 'senior');
    expect(afterDelete.budget.pendingSettlementDelta).toBe(15);

    await request('POST', `/approvals/${first.id}/reject`, 'senior', { note: 'Please revise' });
    const rejected = await projectWhen(project.id, 'active');
    expect(rejected).toMatchObject({
      consumedMinutes: 90, reservedMinutes: 0, decision: { decision: 'rejected', note: 'Please revise' },
    });
    const kept = await getReview(project.id);
    expect(kept.entries.items.find((item: any) => item.id === added.entry.id))
      .toMatchObject({ durationMinutes: 45, workDate: emptyWeek, addedBySm: true });
    expect(kept.entries.items.find((item: any) => item.id === removed.id).deletedAt).toBeTruthy();

    const resubmitted = await request('POST', `/projects/${project.id}/submit`, 'memberA');
    expect(resubmitted).toMatchObject({ status: 'submitted', reviewRound: 2 });
    const second = await approval('project', project.id, 'senior', first.id);
    expect((await getReview(project.id)).budget.pendingSettlementDelta).toBe(15);
    await request('POST', `/approvals/${second.id}/approve`, 'senior', { note: 'Approved' });

    expect(await projectWhen(project.id, 'completed')).toMatchObject({ consumedMinutes: 105, reservedMinutes: 0 });
    const settled = await getReview(project.id);
    expect(settled.entries.items.find((item: any) => item.id === added.entry.id))
      .toMatchObject({ approval: { approvedMinutes: 45 } });
    expect(settled.totals.totalMinutes).toBe(105);
    expect(settled.budget.pendingSettlementDelta).toBe(0);
    await activities(project.id, [
      ['project', 'submitted'], ['project', 'review_entry_changed'],
      ['project', 'review_rejected'], ['project', 'review_approved'],
    ]);
  });

  it('creates one entry when an SM review add is retried with the same idempotency key', async () => {
    const { request } = stack;
    const { project, task } = await readyProject('GAPID');
    await request('POST', `/projects/${project.id}/submit`, 'memberA');
    const opened = await getReview(project.id);
    const body = {
      reviewRound: 1, version: opened.project.version, taskId: task.id,
      workDate: emptyWeek, durationMinutes: 45,
    };
    const headers = { 'idempotency-key': randomUUID() };
    const url = `/projects/${project.id}/review/entries`;

    const created = await request('POST', url, 'senior', body, 201, undefined, headers);
    const retried = await request('POST', url, 'senior', body, 201, undefined, headers);

    expect(retried.entry.id).toBe(created.entry.id);
    const review = await getReview(project.id);
    expect(review.entries.items.filter((item: any) => item.addedBySm)).toHaveLength(1);
    expect(review.budget.pendingSettlementDelta).toBe(45);
  });

  it('refuses to delete a completed project and restores it to completed', async () => {
    const { request } = stack;
    const { project } = await readyProject('GAPDL');
    await request('POST', `/projects/${project.id}/submit`, 'memberA');
    const pending = await approval('project', project.id, 'senior');
    await request('POST', `/approvals/${pending.id}/approve`, 'senior', { note: 'Approved' });
    await projectWhen(project.id, 'completed');

    await request('DELETE', `/projects/${project.id}`, 'admin', undefined, 409, 'PROJECT_COMPLETED');
    await request('POST', `/projects/${project.id}/archive`, 'senior');
    await request('DELETE', `/projects/${project.id}`, 'admin', undefined, 409, 'PROJECT_COMPLETED');
    await request('POST', `/projects/${project.id}/restore`, 'senior');

    expect((await getProject(project.id)).status).toBe('completed');
  });

  it('refuses submission by a PM who also holds approvals:decide', async () => {
    const { request, users } = stack;
    // memberC becomes PM as a plain member and is promoted afterwards.
    const { project } = await readyProject('GAPSM', [60], 'memberC');
    await request('PUT', `/users/${users.memberC.id}/role`, 'admin', { roleKey: 'senior-manager' });
    try {
      await request('POST', `/projects/${project.id}/submit`, 'memberC', undefined, 409, 'SENIOR_MANAGER_NOT_ALLOWED');
      expect(await getProject(project.id)).toMatchObject({ status: 'active', reviewRound: 0 });
    } finally {
      await request('PUT', `/users/${users.memberC.id}/role`, 'admin', { roleKey: 'member' });
    }
  });
});
