import { startResourceStack } from './helpers/resource-stack';

async function eventually(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('Kanban contract through gateway: version and canChangeStatus', () => {
  let stack: Awaited<ReturnType<typeof startResourceStack>>;
  let project: any;
  let task: any;
  let reported: any;

  beforeAll(async () => {
    stack = await startResourceStack({ suite: 'kanban-list-e2e' });
    const { request, users } = stack;
    project = await request(
      'POST',
      '/projects',
      'senior',
      { key: 'KB1', name: 'Kanban', managerId: users.memberA.id },
      201,
    );
    for (const actor of ['memberB', 'memberC'])
      await request(
        'POST',
        `/projects/${project.id}/members`,
        'memberA',
        { userId: users[actor].id },
        201,
      );
    task = await request(
      'POST',
      `/projects/${project.id}/tasks`,
      'memberA',
      { title: 'Assigned card', assigneeId: users.memberB.id },
      201,
    );
    reported = await request(
      'POST',
      `/projects/${project.id}/tasks`,
      'memberC',
      { title: 'Reported card' },
      201,
    );
  }, 180_000);

  afterAll(async () => {
    await stack?.close();
  }, 60_000);

  const list = async (actor: string, status?: string) =>
    (
      await stack.request(
        'GET',
        `/projects/${project.id}/tasks?sort=number&order=asc${status ? `&status=${status}` : ''}`,
        actor,
      )
    ).items;
  const mine = async (status?: string) =>
    (
      await stack.request(
        'GET',
        `/me/tasks${status ? `?status=${status}` : ''}`,
        'memberB',
      )
    ).items;
  const move = (
    actor: string,
    status: string,
    version: number,
    expected = 200,
    code?: string,
  ) =>
    stack.request(
      'POST',
      `/tasks/${task.id}/status`,
      actor,
      { status, version },
      expected,
      code,
    );
  // The assigned card as the manager, the assignee (both lists) and a non-editor see it.
  const expectCard = async (
    status: string,
    version: number,
    editable: boolean,
  ) => {
    for (const items of [
      await list('memberA', status),
      await list('memberB', status),
      await mine(status),
    ])
      expect(items.find((item: any) => item.id === task.id)).toMatchObject({
        status,
        version,
        canChangeStatus: editable,
      });
    expect(
      (await list('memberC', status)).find((item: any) => item.id === task.id),
    ).toMatchObject({
      version,
      canChangeStatus: false,
    });
  };

  it('grants the flag to manager, assignee and reporter only', async () => {
    await expectCard('todo', task.version, true);
    const flags = async (actor: string) =>
      (await list(actor)).map((item: any) => [
        item.id,
        item.version,
        item.canChangeStatus,
      ]);
    expect(await flags('memberB')).toEqual([
      [task.id, task.version, true],
      [reported.id, reported.version, false],
    ]);
    expect(await flags('memberC')).toEqual([
      [task.id, task.version, false],
      [reported.id, reported.version, true],
    ]);
    await move('memberC', 'in_progress', task.version, 403, 'FORBIDDEN');
  }, 60_000);

  it('moves between status-filtered lists with a new version and rejects a stale one', async () => {
    const moved = await move('memberB', 'in_progress', task.version);
    expect(moved.version).toBeGreaterThan(task.version);
    await expectCard('in_progress', moved.version, true);
    for (const items of [await list('memberB', 'todo'), await mine('todo')])
      expect(items.map((item: any) => item.id)).not.toContain(task.id);

    await move('memberA', 'todo', task.version, 409, 'CONCURRENT_UPDATE');
    await expectCard('in_progress', moved.version, true);
    task = moved;
  }, 60_000);

  it('locks every card while the project is archived', async () => {
    await stack.request('POST', `/projects/${project.id}/archive`, 'senior');
    for (const items of [
      await list('memberA'),
      await list('memberB'),
      await mine(),
    ])
      expect(items.every((item: any) => item.canChangeStatus === false)).toBe(
        true,
      );
    expect(await list('memberB')).toHaveLength(2);
    await stack.request('POST', `/projects/${project.id}/restore`, 'senior');
    await expectCard('in_progress', task.version, true);
  }, 60_000);

  it('locks a card sent to review', async () => {
    const previous = task.version;
    task = await move('memberB', 'in_review', task.version);
    expect(task.version).toBeGreaterThan(previous);
    await expectCard('in_review', task.version, false);
    for (const items of [
      await list('memberB', 'in_progress'),
      await mine('in_progress'),
    ])
      expect(items.map((item: any) => item.id)).not.toContain(task.id);
    await move('memberB', 'in_progress', task.version, 409, 'APPROVAL_PENDING');
    await expectCard('in_review', task.version, false);
  }, 60_000);

  it('locks a card approved to done, at its current version', async () => {
    const { request } = stack;
    let approval: any;
    await eventually(async () => {
      approval = (
        await request('GET', '/approvals?subjectType=task', 'memberA')
      ).items.find((item: any) => item.subject?.id === task.id);
      return Boolean(approval);
    }, 'approval request in the manager inbox');
    await request('POST', `/approvals/${approval.id}/approve`, 'memberA', {});
    let done: any;
    await eventually(async () => {
      done = await request('GET', `/tasks/${task.id}`, 'memberA');
      return done.status === 'done';
    }, 'approved task done');
    expect(done.version).toBeGreaterThan(task.version);
    await expectCard('done', done.version, false);
    for (const items of [
      await list('memberB', 'in_review'),
      await mine('in_review'),
    ])
      expect(items.map((item: any) => item.id)).not.toContain(task.id);
  }, 60_000);
});
