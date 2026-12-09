import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { createConnection, type Connection } from 'mongoose';
import { startResourceStack } from './helpers/resource-stack';

const execFileAsync = promisify(execFile);

const REBUILD_CLI_PATH = path.resolve(
  __dirname,
  '../../../apps/w-resource-management/dist/rebuild-list-views.js',
);

async function eventually<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  description = 'condition',
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | undefined;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      lastValue = await read();
      lastError = undefined;
      if (accept(lastValue)) return lastValue;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(
    `Timed out waiting for ${description}; last value: ${JSON.stringify(lastValue)}${
      lastError instanceof Error ? `; last error: ${lastError.message}` : ''
    }`,
  );
}

function assertNoInternalListFields(item: Record<string, unknown>): void {
  expect(item).not.toHaveProperty('participantIds');
  expect(item).not.toHaveProperty('sourceVersion');
  expect(item).not.toHaveProperty('_id');
}

describe('RV4 full-stack E2E: project & task list read models through gateway', () => {
  let stack: Awaited<ReturnType<typeof startResourceStack>>;
  let connection: Connection | undefined;

  let project1: any;
  let project2: any;
  let project3: any;
  let task1: any;
  let task2: any;
  let task3: any;
  let task4: any;
  let task5: any;

  beforeAll(async () => {
    stack = await startResourceStack({ suite: 'list-views-e2e' });
    connection = await createConnection(stack.mongoUri).asPromise();

    // Hydrate MongoDB `users` rows via gateway profile PATCH so w-resource-management
    // can resolve user labels synchronously during Scenario 1 writes.
    for (const actor of ['senior', 'memberA', 'memberB', 'memberC'] as const) {
      await stack.request('PATCH', '/me', actor, { locale: 'en' });
    }

    // Drain initial identity profile events before creating read-model rows.
    await eventually(
      () =>
        connection!.collection('event_outbox').countDocuments({
          source: 'w-identity',
          status: { $ne: 'published' },
        }),
      (pending) => pending === 0,
      'initial w-identity outbox events published',
    );
  }, 180_000);

  afterAll(async () => {
    try {
      await connection?.close();
    } catch {
      /* ignore cleanup failure */
    }
    if (stack) {
      await stack.close();
    }
  }, 60_000);

  it('Scenario 1: sync projection populates managerName, assigneeName, projectName, and taskCounts immediately', async () => {
    const { request, users } = stack;

    project1 = await request(
      'POST',
      '/projects',
      'senior',
      {
        key: 'LV1',
        name: 'List Views Alpha',
        managerId: users.memberA.id,
      },
      201,
    );

    await request(
      'POST',
      `/projects/${project1.id}/members`,
      'memberA',
      { userId: users.memberB.id },
      201,
    );

    task1 = await request(
      'POST',
      `/projects/${project1.id}/tasks`,
      'memberA',
      {
        title: 'Alpha Seed Task',
        priority: 'high',
        dueDate: '2026-12-20',
        assigneeId: users.memberB.id,
      },
      201,
    );

    // Create task2 unassigned first, verify unassigned view row immediately, then assign.
    task2 = await request(
      'POST',
      `/projects/${project1.id}/tasks`,
      'memberA',
      {
        title: 'Alpha Reassigned Task',
        priority: 'low',
      },
      201,
    );

    const beforeAssignTasks = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=number&order=asc`,
      'memberB',
    );
    expect(beforeAssignTasks.items).toHaveLength(2);
    expect(beforeAssignTasks.items[1]).toMatchObject({
      id: task2.id,
      assigneeId: null,
      assigneeName: null,
      dueDate: null,
      projectName: 'List Views Alpha',
      approval: null,
    });

    await request('PUT', `/tasks/${task2.id}/assignee`, 'memberA', {
      assigneeId: users.memberB.id,
    });

    // Synchronous read immediately after write (zero polling/sleep).
    const projectsPage = await request('GET', '/projects', 'memberA');
    expect(projectsPage.items).toHaveLength(1);
    const p1Item = projectsPage.items[0];
    assertNoInternalListFields(p1Item);
    expect(p1Item).toMatchObject({
      id: project1.id,
      key: 'LV1',
      name: 'List Views Alpha',
      status: 'active',
      managerId: users.memberA.id,
      managerName: 'memberA Resource',
      memberCount: 2,
      myRole: 'manager',
      taskCounts: {
        todo: 2,
        in_progress: 0,
        in_review: 0,
        done: 0,
      },
    });
    expect(Date.parse(p1Item.lastActivityAt)).not.toBeNaN();

    const projectTasksPage = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=number&order=asc`,
      'memberB',
    );
    expect(projectTasksPage.items).toHaveLength(2);
    for (const item of projectTasksPage.items) {
      assertNoInternalListFields(item);
      expect(item).toMatchObject({
        projectId: project1.id,
        projectKey: 'LV1',
        projectName: 'List Views Alpha',
        assigneeId: users.memberB.id,
        assigneeName: 'memberB Resource',
        approval: null,
      });
    }
    expect(projectTasksPage.items[0].dueDate).toBe('2026-12-20');
    expect(projectTasksPage.items[1].dueDate).toBeNull();

    const myTasksPage = await request(
      'GET',
      '/me/tasks?sort=number&order=asc',
      'memberB',
    );
    expect(myTasksPage.items.map((item: any) => item.id)).toEqual([
      task1.id,
      task2.id,
    ]);
    for (const item of myTasksPage.items) {
      assertNoInternalListFields(item);
      expect(item).toMatchObject({
        projectName: 'List Views Alpha',
        assigneeName: 'memberB Resource',
        approval: null,
      });
    }

    // Rename project synchronously and verify task list rows reflect the new projectName immediately.
    await request('PATCH', `/projects/${project1.id}`, 'memberA', {
      name: 'List Views Alpha Renamed',
    });

    const projectsAfterRename = await request('GET', '/projects', 'memberA');
    expect(projectsAfterRename.items[0].name).toBe('List Views Alpha Renamed');

    const tasksAfterRename = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=number&order=asc`,
      'memberB',
    );
    expect(
      tasksAfterRename.items.every(
        (item: any) => item.projectName === 'List Views Alpha Renamed',
      ),
    ).toBe(true);

    const myTasksAfterRename = await request(
      'GET',
      '/me/tasks?sort=number&order=asc',
      'memberB',
    );
    expect(
      myTasksAfterRename.items.every(
        (item: any) => item.projectName === 'List Views Alpha Renamed',
      ),
    ).toBe(true);
  }, 60_000);

  it('Scenario 2: renaming users in w-identity updates managerName and assigneeName via user.profile_updated', async () => {
    const { request, users } = stack;

    await request(
      'PATCH',
      `/users/${users.memberA.id}`,
      'admin',
      { firstName: 'Alice', lastName: 'Manager' },
      204,
    );
    await request(
      'PATCH',
      `/users/${users.memberB.id}`,
      'admin',
      { firstName: 'Bob', lastName: 'Engineer' },
      204,
    );

    const projectsPage = await eventually(
      () => request('GET', '/projects', 'memberA'),
      (page: any) =>
        page.items.find((item: any) => item.id === project1.id)?.managerName ===
        'Alice Manager',
      'project list managerName updated to Alice Manager',
    );
    expect(projectsPage.items[0].managerName).toBe('Alice Manager');

    const projectTasksPage = await eventually(
      () =>
        request(
          'GET',
          `/projects/${project1.id}/tasks?sort=number&order=asc`,
          'memberA',
        ),
      (page: any) =>
        page.items.length === 2 &&
        page.items.every((item: any) => item.assigneeName === 'Bob Engineer'),
      'project tasks assigneeName updated to Bob Engineer',
    );
    expect(
      projectTasksPage.items.every(
        (item: any) => item.assigneeName === 'Bob Engineer',
      ),
    ).toBe(true);

    const myTasksPage = await eventually(
      () => request('GET', '/me/tasks?sort=number&order=asc', 'memberB'),
      (page: any) =>
        page.items.length === 2 &&
        page.items.every((item: any) => item.assigneeName === 'Bob Engineer'),
      'my tasks assigneeName updated to Bob Engineer',
    );
    expect(
      myTasksPage.items.every(
        (item: any) => item.assigneeName === 'Bob Engineer',
      ),
    ).toBe(true);
  }, 60_000);

  it('Scenario 3: sending a task to review sets approval.pending & approverIds, approving sets pending false, done, and taskCounts', async () => {
    const { request, users } = stack;

    await request('POST', `/tasks/${task1.id}/status`, 'memberB', {
      status: 'in_progress',
    });
    const inProgressProjects = await request('GET', '/projects', 'memberA');
    expect(inProgressProjects.items[0].taskCounts).toEqual({
      todo: 1,
      in_progress: 1,
      in_review: 0,
      done: 0,
    });

    await request('POST', `/tasks/${task1.id}/status`, 'memberB', {
      status: 'in_review',
    });
    const inReviewProjects = await request('GET', '/projects', 'memberA');
    expect(inReviewProjects.items[0].taskCounts).toEqual({
      todo: 1,
      in_progress: 0,
      in_review: 1,
      done: 0,
    });

    const pendingTaskPage = await eventually(
      () =>
        request(
          'GET',
          `/projects/${project1.id}/tasks?sort=number&order=asc`,
          'memberB',
        ),
      (page: any) => {
        const item = page.items.find((entry: any) => entry.id === task1.id);
        return item?.status === 'in_review' && item?.approval?.pending === true;
      },
      'task1 approval pending in project task list',
    );
    const pendingTask1 = pendingTaskPage.items.find(
      (entry: any) => entry.id === task1.id,
    );
    expect(pendingTask1.approval).toEqual({
      pending: true,
      approverIds: [users.memberA.id],
    });

    const pendingMyTasks = await eventually(
      () => request('GET', '/me/tasks?sort=number&order=asc', 'memberB'),
      (page: any) =>
        page.items.find((entry: any) => entry.id === task1.id)?.approval
          ?.pending === true,
      'task1 approval pending in /me/tasks',
    );
    expect(
      pendingMyTasks.items.find((entry: any) => entry.id === task1.id).approval,
    ).toEqual({
      pending: true,
      approverIds: [users.memberA.id],
    });

    const approvalRequest = await eventually(
      async () =>
        (
          await request('GET', '/approvals?subjectType=task', 'memberA')
        ).items.find((item: any) => item.subject?.id === task1.id),
      Boolean,
      'task1 approval request in manager inbox',
    );

    await request(
      'POST',
      `/approvals/${approvalRequest.id}/approve`,
      'memberA',
      { note: 'Approved in RV4 E2E' },
    );

    const approvedTaskPage = await eventually(
      () =>
        request(
          'GET',
          `/projects/${project1.id}/tasks?sort=number&order=asc`,
          'memberB',
        ),
      (page: any) => {
        const item = page.items.find((entry: any) => entry.id === task1.id);
        return item?.status === 'done' && item?.approval?.pending === false;
      },
      'task1 done and approval pending false in project task list',
    );
    expect(
      approvedTaskPage.items.find((entry: any) => entry.id === task1.id),
    ).toMatchObject({
      status: 'done',
      approval: {
        pending: false,
        approverIds: [],
      },
    });
    expect(
      approvedTaskPage.items.find((entry: any) => entry.id === task1.id)
        ?.approval,
    ).not.toHaveProperty('requestId');

    const approvedMyTasks = await eventually(
      () => request('GET', '/me/tasks?sort=number&order=asc', 'memberB'),
      (page: any) => {
        const item = page.items.find((entry: any) => entry.id === task1.id);
        return item?.status === 'done' && item?.approval?.pending === false;
      },
      'task1 done and approval pending false in /me/tasks',
    );
    expect(
      approvedMyTasks.items.find((entry: any) => entry.id === task1.id)
        .approval,
    ).toEqual({
      pending: false,
      approverIds: [],
    });

    const doneProjects = await eventually(
      () => request('GET', '/projects', 'memberA'),
      (page: any) =>
        page.items.find((entry: any) => entry.id === project1.id)?.taskCounts
          ?.done === 1,
      'project1 taskCounts.done === 1',
    );
    expect(doneProjects.items[0].taskCounts).toEqual({
      todo: 1,
      in_progress: 0,
      in_review: 0,
      done: 1,
    });

    // Move task2 into in_review and wait for its pending approval so rebuild tests both pending and settled approvals.
    await request('POST', `/tasks/${task2.id}/status`, 'memberB', {
      status: 'in_progress',
    });
    await request('POST', `/tasks/${task2.id}/status`, 'memberB', {
      status: 'in_review',
    });
    await eventually(
      () =>
        request(
          'GET',
          `/projects/${project1.id}/tasks?sort=number&order=asc`,
          'memberB',
        ),
      (page: any) => {
        const item = page.items.find((entry: any) => entry.id === task2.id);
        return item?.status === 'in_review' && item?.approval?.pending === true;
      },
      'task2 approval pending in project task list',
    );

    // Switching project manager while task2 is pending synchronously updates approverIds.
    await request('PUT', `/projects/${project1.id}/manager`, 'senior', {
      userId: users.memberB.id,
    });
    const afterManagerSwitch = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=number&order=asc`,
      'memberB',
    );
    expect(
      afterManagerSwitch.items.find((entry: any) => entry.id === task2.id)
        ?.approval,
    ).toEqual({
      pending: true,
      approverIds: [users.memberB.id],
    });
    expect(
      afterManagerSwitch.items.find((entry: any) => entry.id === task1.id)
        ?.approval,
    ).toEqual({
      pending: false,
      approverIds: [],
    });

    // Switch back to memberA so Scenarios 4-6 continue cleanly with Alice Manager as PM.
    await request('PUT', `/projects/${project1.id}/manager`, 'senior', {
      userId: users.memberA.id,
    });
    const afterManagerRestore = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=number&order=asc`,
      'memberB',
    );
    expect(
      afterManagerRestore.items.find((entry: any) => entry.id === task2.id)
        ?.approval,
    ).toEqual({
      pending: true,
      approverIds: [users.memberA.id],
    });
  }, 60_000);

  it('Scenario 4: visibility hides non-member projects/tasks while projects:read-all sees all', async () => {
    const { request, users } = stack;

    project2 = await request(
      'POST',
      '/projects',
      'senior',
      {
        key: 'LV2',
        name: 'List Views Beta',
        managerId: users.memberC.id,
      },
      201,
    );

    task3 = await request(
      'POST',
      `/projects/${project2.id}/tasks`,
      'memberC',
      {
        title: 'Beta Secret Task',
        priority: 'medium',
        assigneeId: users.memberC.id,
      },
      201,
    );

    // memberC is NOT a participant in project1.
    const memberCProjects = await request(
      'GET',
      '/projects?limit=50',
      'memberC',
    );
    expect(memberCProjects.items.map((item: any) => item.id)).toEqual([
      project2.id,
    ]);
    expect(memberCProjects.items[0].myRole).toBe('manager');

    await request(
      'GET',
      `/projects/${project1.id}/tasks`,
      'memberC',
      undefined,
      404,
      'PROJECT_NOT_FOUND',
    );

    const memberCMyTasks = await request(
      'GET',
      '/me/tasks?limit=50',
      'memberC',
    );
    expect(memberCMyTasks.items.map((item: any) => item.id)).toEqual([
      task3.id,
    ]);

    // memberA and memberB are NOT participants in project2.
    const memberAProjects = await request(
      'GET',
      '/projects?limit=50',
      'memberA',
    );
    expect(memberAProjects.items.map((item: any) => item.id)).toEqual([
      project1.id,
    ]);
    await request(
      'GET',
      `/projects/${project2.id}/tasks`,
      'memberB',
      undefined,
      404,
      'PROJECT_NOT_FOUND',
    );

    // senior has projects:read-all and sees both projects + tasks with myRole: null.
    const seniorProjects = await request(
      'GET',
      '/projects?sort=key&order=asc&limit=50',
      'senior',
    );
    expect(seniorProjects.items.map((item: any) => item.id)).toEqual([
      project1.id,
      project2.id,
    ]);
    expect(
      seniorProjects.items.every((item: any) => item.myRole === null),
    ).toBe(true);
    expect(seniorProjects.items[0].managerName).toBe('Alice Manager');
    expect(seniorProjects.items[1].managerName).toBe('memberC Resource');

    const seniorP1Tasks = await request(
      'GET',
      `/projects/${project1.id}/tasks?limit=50`,
      'senior',
    );
    const seniorP2Tasks = await request(
      'GET',
      `/projects/${project2.id}/tasks?limit=50`,
      'senior',
    );
    expect(seniorP1Tasks.items.map((item: any) => item.projectId)).toEqual([
      project1.id,
      project1.id,
    ]);
    expect(seniorP2Tasks.items.map((item: any) => item.id)).toEqual([task3.id]);
  }, 60_000);

  it('Scenario 5: pagination, sort, and filters (status, assigneeId, projectId, keyset cursor) behave on views', async () => {
    const { request, users } = stack;

    project3 = await request(
      'POST',
      '/projects',
      'senior',
      {
        key: 'LV3',
        name: 'List Views Gamma',
        managerId: users.memberA.id,
      },
      201,
    );
    await request('POST', `/projects/${project3.id}/archive`, 'senior');

    task4 = await request(
      'POST',
      `/projects/${project1.id}/tasks`,
      'memberA',
      {
        title: 'Urgent Filter Target',
        priority: 'urgent',
        assigneeId: users.memberA.id,
      },
      201,
    );
    task5 = await request(
      'POST',
      `/projects/${project1.id}/tasks`,
      'memberA',
      {
        title: 'Progress Filter Target',
        priority: 'medium',
        assigneeId: users.memberB.id,
      },
      201,
    );
    await request('POST', `/tasks/${task5.id}/status`, 'memberB', {
      status: 'in_progress',
    });

    // Project filters & sorts
    const activeProjects = await request(
      'GET',
      '/projects?status=active&sort=key&order=asc&limit=50',
      'senior',
    );
    expect(activeProjects.items.map((item: any) => item.key)).toEqual([
      'LV1',
      'LV2',
    ]);

    const archivedProjects = await request(
      'GET',
      '/projects?status=archived&sort=key&order=asc&limit=50',
      'senior',
    );
    expect(archivedProjects.items.map((item: any) => item.key)).toEqual([
      'LV3',
    ]);

    const searchedProjects = await request(
      'GET',
      '/projects?search=Beta&limit=50',
      'senior',
    );
    expect(searchedProjects.items.map((item: any) => item.key)).toEqual([
      'LV2',
    ]);

    const namedDescProjects = await request(
      'GET',
      '/projects?sort=name&order=desc&limit=50',
      'senior',
    );
    expect(namedDescProjects.items.map((item: any) => item.key)).toEqual([
      'LV3',
      'LV2',
      'LV1',
    ]);

    // Project keyset cursor forward / backward / anchor / mismatch
    const pPage1 = await request(
      'GET',
      '/projects?sort=key&order=asc&limit=1',
      'senior',
    );
    expect(pPage1.items.map((item: any) => item.key)).toEqual(['LV1']);
    expect(pPage1.pageInfo.hasNext).toBe(true);
    expect(pPage1.pageInfo.hasPrev).toBe(false);

    const pPage2 = await request(
      'GET',
      `/projects?sort=key&order=asc&limit=1&cursor=${encodeURIComponent(pPage1.pageInfo.nextCursor)}`,
      'senior',
    );
    expect(pPage2.items.map((item: any) => item.key)).toEqual(['LV2']);
    expect(pPage2.pageInfo.hasNext).toBe(true);
    expect(pPage2.pageInfo.hasPrev).toBe(true);

    const pPage3 = await request(
      'GET',
      `/projects?sort=key&order=asc&limit=1&cursor=${encodeURIComponent(pPage2.pageInfo.nextCursor)}`,
      'senior',
    );
    expect(pPage3.items.map((item: any) => item.key)).toEqual(['LV3']);
    expect(pPage3.pageInfo.hasNext).toBe(false);
    expect(pPage3.pageInfo.hasPrev).toBe(true);

    const pBackTo2 = await request(
      'GET',
      `/projects?sort=key&order=asc&limit=1&cursor=${encodeURIComponent(pPage3.pageInfo.prevCursor)}`,
      'senior',
    );
    expect(pBackTo2.items.map((item: any) => item.key)).toEqual(['LV2']);

    const pAnchored = await request(
      'GET',
      `/projects?sort=key&order=desc&limit=1&anchor=${project2.id}`,
      'senior',
    );
    expect(pAnchored.items.map((item: any) => item.id)).toEqual([project2.id]);

    await request(
      'GET',
      `/projects?sort=name&order=asc&limit=1&cursor=${encodeURIComponent(pPage1.pageInfo.nextCursor)}`,
      'senior',
      undefined,
      400,
      'VALIDATION_ERROR',
    );

    // Task filters (projectId isolation, status, assigneeId, priority, search) & sorts
    const p1AllTasks = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=number&order=asc&limit=50`,
      'senior',
    );
    expect(p1AllTasks.items.map((item: any) => item.id)).toEqual([
      task1.id,
      task2.id,
      task4.id,
      task5.id,
    ]);

    const p2OnlyTasks = await request(
      'GET',
      `/projects/${project2.id}/tasks?limit=50`,
      'senior',
    );
    expect(p2OnlyTasks.items.map((item: any) => item.id)).toEqual([task3.id]);

    expect(
      (
        await request(
          'GET',
          `/projects/${project1.id}/tasks?status=done`,
          'memberA',
        )
      ).items.map((item: any) => item.id),
    ).toEqual([task1.id]);

    expect(
      (
        await request(
          'GET',
          `/projects/${project1.id}/tasks?status=in_review`,
          'memberA',
        )
      ).items.map((item: any) => item.id),
    ).toEqual([task2.id]);

    expect(
      (
        await request(
          'GET',
          `/projects/${project1.id}/tasks?status=todo`,
          'memberA',
        )
      ).items.map((item: any) => item.id),
    ).toEqual([task4.id]);

    expect(
      (
        await request(
          'GET',
          `/projects/${project1.id}/tasks?status=in_progress`,
          'memberA',
        )
      ).items.map((item: any) => item.id),
    ).toEqual([task5.id]);

    expect(
      (
        await request(
          'GET',
          `/projects/${project1.id}/tasks?assigneeId=${users.memberA.id}`,
          'memberA',
        )
      ).items.map((item: any) => item.id),
    ).toEqual([task4.id]);

    expect(
      (
        await request(
          'GET',
          `/projects/${project1.id}/tasks?assigneeId=${users.memberB.id}&sort=number&order=asc`,
          'memberA',
        )
      ).items.map((item: any) => item.id),
    ).toEqual([task1.id, task2.id, task5.id]);

    expect(
      (
        await request(
          'GET',
          `/projects/${project1.id}/tasks?priority=urgent`,
          'memberA',
        )
      ).items.map((item: any) => item.id),
    ).toEqual([task4.id]);

    expect(
      (
        await request(
          'GET',
          `/projects/${project1.id}/tasks?search=Urgent`,
          'memberA',
        )
      ).items.map((item: any) => item.id),
    ).toEqual([task4.id]);

    // Task keyset pagination & sort=createdAt
    const tPage1 = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=number&order=asc&limit=2`,
      'memberA',
    );
    expect(tPage1.items.map((item: any) => item.number)).toEqual([1, 2]);
    expect(tPage1.pageInfo.hasNext).toBe(true);

    const tPage2 = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=number&order=asc&limit=2&cursor=${encodeURIComponent(tPage1.pageInfo.nextCursor)}`,
      'memberA',
    );
    expect(tPage2.items.map((item: any) => item.number)).toEqual([3, 4]);
    expect(tPage2.pageInfo.hasNext).toBe(false);
    expect(tPage2.pageInfo.hasPrev).toBe(true);

    const tBack1 = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=number&order=asc&limit=2&cursor=${encodeURIComponent(tPage2.pageInfo.prevCursor)}`,
      'memberA',
    );
    expect(tBack1.items.map((item: any) => item.number)).toEqual([1, 2]);

    await request(
      'GET',
      `/projects/${project1.id}/tasks?status=done&sort=number&order=asc&limit=2&cursor=${encodeURIComponent(tPage1.pageInfo.nextCursor)}`,
      'memberA',
      undefined,
      400,
      'VALIDATION_ERROR',
    );

    const tCreatedAsc = await request(
      'GET',
      `/projects/${project1.id}/tasks?sort=createdAt&order=asc&limit=50`,
      'memberA',
    );
    const createdTimestamps = tCreatedAsc.items.map((item: any) =>
      Date.parse(item.createdAt),
    );
    for (let i = 1; i < createdTimestamps.length; i += 1) {
      expect(createdTimestamps[i]).toBeGreaterThanOrEqual(
        createdTimestamps[i - 1],
      );
    }

    // /me/tasks status filter + keyset pagination
    expect(
      (await request('GET', '/me/tasks?status=in_review', 'memberB')).items.map(
        (item: any) => item.id,
      ),
    ).toEqual([task2.id]);

    const myPage1 = await request(
      'GET',
      '/me/tasks?sort=createdAt&order=asc&limit=2',
      'memberB',
    );
    expect(myPage1.items).toHaveLength(2);
    expect(myPage1.pageInfo.hasNext).toBe(true);

    const myPage2 = await request(
      'GET',
      `/me/tasks?sort=createdAt&order=asc&limit=2&cursor=${encodeURIComponent(myPage1.pageInfo.nextCursor)}`,
      'memberB',
    );
    expect(myPage2.items).toHaveLength(1);
    expect(myPage2.pageInfo.hasNext).toBe(false);
    expect(myPage2.pageInfo.hasPrev).toBe(true);

    const myBack1 = await request(
      'GET',
      `/me/tasks?sort=createdAt&order=asc&limit=2&cursor=${encodeURIComponent(myPage2.pageInfo.prevCursor)}`,
      'memberB',
    );
    expect(myBack1.items.map((item: any) => item.id)).toEqual(
      myPage1.items.map((item: any) => item.id),
    );
  }, 60_000);

  it('Scenario 6: wiping view collections and running rebuild CLI restores identical list responses', async () => {
    const { request } = stack;

    const queries = [
      ['senior', '/projects?sort=key&order=asc&limit=50'],
      ['memberA', '/projects?sort=key&order=asc&limit=50'],
      ['memberC', '/projects?sort=key&order=asc&limit=50'],
      [
        'senior',
        `/projects/${project1.id}/tasks?sort=number&order=asc&limit=50`,
      ],
      [
        'senior',
        `/projects/${project2.id}/tasks?sort=number&order=asc&limit=50`,
      ],
      ['memberB', '/me/tasks?sort=createdAt&order=asc&limit=50'],
      ['memberA', '/me/tasks?sort=createdAt&order=asc&limit=50'],
    ] as const;

    const beforeSnapshots = await Promise.all(
      queries.map(([actor, url]) => request('GET', url, actor)),
    );

    await connection!.collection('project_list_view').deleteMany({});
    await connection!.collection('task_list_view').deleteMany({});

    expect((await request('GET', '/projects', 'senior')).items).toEqual([]);
    expect((await request('GET', '/me/tasks', 'memberB')).items).toEqual([]);

    const { stdout } = await execFileAsync(
      process.execPath,
      [REBUILD_CLI_PATH],
      {
        env: {
          ...process.env,
          MONGODB_URI: stack.mongoUri,
          USERS_COLLECTION: 'users',
          USERS_ID_FIELD: 'keycloakUserId',
          APPROVAL_COLLECTION: 'approval_requests',
        },
        timeout: 30_000,
      },
    );
    expect(stdout).toContain(
      'Rebuilt project_list_view (3) and task_list_view (5).',
    );

    const afterSnapshots = await Promise.all(
      queries.map(([actor, url]) => request('GET', url, actor)),
    );

    for (let i = 0; i < queries.length; i += 1) {
      expect(afterSnapshots[i]).toEqual(beforeSnapshots[i]);
    }
  }, 60_000);
});
