import assert from 'node:assert/strict';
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

describe('project submission across gateway, resource, approval and activity', () => {
  let stack: Awaited<ReturnType<typeof startResourceStack>>;
  beforeAll(async () => {
    stack = await startResourceStack({ withActivityLog: true, suite: 'project-submit-e2e' });
    for (const actor of ['senior', 'memberA', 'memberB']) await stack.request('GET', '/me', actor);
  });
  afterAll(async () => { if (stack) await stack.close(); });

  async function readyProject(key: string) {
    const { request, users } = stack;
    const project = await request('POST', '/projects', 'senior', {
      key, name: `Project ${key}`, managerId: users.memberA.id, budgetHours: 2,
    }, 201);
    const notReady = await stack.rawRequest('POST', `/projects/${project.id}/submit`, 'memberA');
    expect(notReady.statusCode).toBe(409);
    expect(notReady.body).toMatchObject({ code: 'PROJECT_NOT_READY' });
    expect(notReady.body.details).toBeDefined();
    await request('POST', `/projects/${project.id}/members`, 'memberA', { userId: users.memberB.id }, 201);
    const task = await request('POST', `/projects/${project.id}/tasks`, 'memberA', {
      title: 'Finish work', assigneeId: users.memberB.id,
    }, 201);
    const date = new Date();
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7) - 7);
    const week = date.toISOString().slice(0, 10);
    const entry = await request('POST', '/me/time-entries', 'memberB', {
      projectId: project.id, taskId: task.id, workDate: week, durationMinutes: 60,
    }, 201);
    const sheet = await request('POST', `/projects/${project.id}/timesheets/${week}/submit`, 'memberA');
    const sheetRequest = await approval('timesheet', sheet.id, 'senior');
    await request('POST', `/approvals/${sheetRequest.id}/approve`, 'senior', { note: 'Approved' });
    await eventually(() => request('GET', `/timesheets/${sheet.id}`, 'senior'), (value: any) => value.status === 'approved');
    await request('POST', `/tasks/${task.id}/status`, 'memberB', { status: 'in_progress' });
    await request('POST', `/tasks/${task.id}/status`, 'memberB', { status: 'in_review' });
    const taskRequest = await approval('task', task.id, 'memberA');
    await request('POST', `/approvals/${taskRequest.id}/approve`, 'memberA', { note: 'Approved' });
    await eventually(() => request('GET', `/tasks/${task.id}`, 'memberA'), (value: any) => value.status === 'done');
    return { project, task, entry, week };
  }

  async function approval(type: string, id: string, actor: string, previous?: string) {
    return eventually(async () => (await stack.request('GET', `/approvals?subjectType=${type}`, actor)).items
      .find((item: any) => item.subject?.id === id && item.id !== previous), Boolean);
  }

  it('locks writes, checks settlement budget, and completes after approval', async () => {
    const { project, task, entry, week } = await readyProject('PSA');
    const { request, rawRequest, users } = stack;
    await request('POST', `/projects/${project.id}/submit`, 'memberA');
    for (const [url, actor, body] of [
      [`/projects/${project.id}/tasks`, 'memberA', { title: 'Locked' }],
      ['/me/time-entries', 'memberB', { projectId: project.id, taskId: task.id, workDate: week, durationMinutes: 15 }],
      [`/projects/${project.id}/members`, 'memberA', { userId: users.memberC.id }],
    ] as const) {
      const result = await rawRequest('POST', url, actor, body);
      expect(result.body.code).toBe('PROJECT_LOCKED');
    }
    const pending = await approval('project', project.id, 'senior');
    const beforeReview = await request('GET', `/projects/${project.id}/review`, 'senior');
    const entryVersion = beforeReview.entries.items.find((item: any) => item.id === entry.id).version;
    const changed = await request('PATCH', `/projects/${project.id}/review/entries/${entry.id}`, 'senior', { durationMinutes: 180, reviewRound: 1, version: entryVersion });
    const blocked = await request('POST', `/approvals/${pending.id}/approve`, 'senior', { note: 'Approve' }, 409, 'APPROVAL_PRECHECK_REJECTED');
    expect(blocked.details.reason).toBe('BUDGET_EXCEEDED');
    await request('PATCH', `/projects/${project.id}/review/entries/${entry.id}`, 'senior', { durationMinutes: 90, reviewRound: 1, version: changed.entry.version });
    await request('POST', `/approvals/${pending.id}/approve`, 'senior', { note: 'Approve' });
    const completed = await eventually(() => request('GET', `/projects/${project.id}`, 'memberA'), (value: any) => value.status === 'completed');
    expect(completed.consumedMinutes).toBe(90);
    const review = await request('GET', `/projects/${project.id}/review`, 'senior');
    expect(review.entries.items.find((item: any) => item.id === entry.id)).toMatchObject({ durationMinutes: 90, approval: { approvedMinutes: 90 } });
    await eventually(() => request('GET', `/projects/${project.id}/activities`, 'memberA'),
      (value: any) => value.items.some((item: any) => item.type === 'project' && item.action === 'review_approved'));
  });

  it('returns to active on rejection and approves the next review round', async () => {
    const { project } = await readyProject('PSB');
    const { request } = stack;
    await request('POST', `/projects/${project.id}/submit`, 'memberA');
    const first = await approval('project', project.id, 'senior');
    await request('POST', `/approvals/${first.id}/reject`, 'senior', { note: 'Please revise' });
    const rejected = await eventually(() => request('GET', `/projects/${project.id}`, 'memberA'), (value: any) => value.status === 'active');
    expect(rejected.decision.note).toBe('Please revise');
    const resubmitted = await request('POST', `/projects/${project.id}/submit`, 'memberA');
    expect(resubmitted.reviewRound).toBe(2);
    const second = await approval('project', project.id, 'senior', first.id);
    await request('POST', `/approvals/${second.id}/approve`, 'senior', { note: 'Approved' });
    await eventually(() => request('GET', `/projects/${project.id}`, 'memberA'), (value: any) => value.status === 'completed');
  });
});
