import {
  startNotificationE2EStack,
  until,
  type ActorKey,
} from './helpers/notification-e2e-stack';

jest.setTimeout(180_000);

it('delivers comment notifications, records activity, and preserves comment permissions and tombstones', async () => {
  const stack = await startNotificationE2EStack(true);
  try {
    const call = async (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      url: string,
      actor: ActorKey,
      body?: unknown,
      status = 200,
    ) => {
      const response = await stack.httpRequest(method, url, actor, body);
      expect(response.statusCode).toBe(status);
      return response.body;
    };
    const project = await call(
      'POST',
      '/projects',
      'senior1',
      { key: 'CME', name: 'Comments E2E', managerId: stack.users.pm.id },
      201,
    );
    for (const user of ['member', 'member2'] as const)
      await call(
        'POST',
        `/projects/${project.id}/members`,
        'pm',
        { userId: stack.users[user].id },
        201,
      );
    const task = await call(
      'POST',
      `/projects/${project.id}/tasks`,
      'pm',
      { title: 'Comment on this task', assigneeId: stack.users.member.id },
      201,
    );
    const first = await call(
      'POST',
      `/tasks/${task.id}/comments`,
      'member2',
      { body: ' First\ncomment ' },
      201,
    );
    expect(first).toMatchObject({
      body: 'First\ncomment',
      canEdit: true,
      canDelete: true,
      version: 1,
    });
    for (const recipient of ['pm', 'member'] as const) {
      const notification = await until(
        async () =>
          stack.notificationsCol.findOne({
            userId: stack.users[recipient].id,
            template: 'task.comment_added',
            'link.id': task.id,
          }),
        `comment notification for ${recipient}`,
      );
      expect(notification.content.en.body).toContain('First\ncomment');
      expect(notification.content.vi.body).toContain('First\ncomment');
    }
    expect(
      await stack.notificationsCol.countDocuments({
        userId: stack.users.member2.id,
        template: 'task.comment_added',
        'link.id': task.id,
      }),
    ).toBe(0);
    await call(
      'POST',
      `/tasks/${task.id}/comments`,
      'pm',
      { body: 'Reply' },
      201,
    );
    await until(
      async () =>
        stack.notificationsCol.findOne({
          userId: stack.users.member2.id,
          template: 'task.comment_added',
          'link.id': task.id,
        }),
      'previous commenter notification',
    );
    const list = await call('GET', `/tasks/${task.id}/comments?limit=1`, 'pm');
    expect(list.items[0]).toMatchObject({
      id: first.id,
      canEdit: false,
      canDelete: true,
    });
    const page2 = await call(
      'GET',
      `/tasks/${task.id}/comments?limit=1&cursor=${encodeURIComponent(list.pageInfo.nextCursor)}`,
      'pm',
    );
    expect(page2.items).toHaveLength(1);
    await call(
      'PATCH',
      `/tasks/${task.id}/comments/${first.id}`,
      'pm',
      { body: 'Forbidden', version: 1 },
      403,
    );
    const edited = await call(
      'PATCH',
      `/tasks/${task.id}/comments/${first.id}`,
      'member2',
      { body: 'Edited', version: 1 },
    );
    expect(edited.editedAt).toBeTruthy();
    await call(
      'PATCH',
      `/tasks/${task.id}/comments/${first.id}`,
      'member2',
      { body: 'Stale', version: 1 },
      409,
    );
    const deleted = await call(
      'DELETE',
      `/tasks/${task.id}/comments/${first.id}`,
      'pm',
      { version: 2 },
    );
    expect(deleted).toMatchObject({
      deleted: true,
      body: null,
      version: 3,
      canEdit: false,
      canDelete: false,
    });
    await until(async () => {
      const result = await call(
        'GET',
        `/projects/${project.id}/activities`,
        'pm',
      );
      return result.items.find(
        (item: any) =>
          item.action === 'comment_added' && item.target?.id === task.id,
      );
    }, 'comment activity entry');
    expect(
      await stack.notificationsCol.countDocuments({
        template: 'task.comment_added',
        'link.id': task.id,
      }),
    ).toBe(4);
  } finally {
    await stack.close();
  }
});
