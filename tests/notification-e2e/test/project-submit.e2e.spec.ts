import { startNotificationE2EStack, until } from './helpers/notification-e2e-stack';
import { randomUUID } from 'node:crypto';

jest.setTimeout(180_000);

it('delivers project submission and decision notifications to the SM and PM', async () => {
  const stack = await startNotificationE2EStack();
  try {
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, actor: 'senior1' | 'pm' | 'member', body?: unknown, status = 200) => {
      const response = await stack.httpRequest(method, url, actor, body);
      expect(response.statusCode).toBe(status);
      return response.body;
    };
    const project = await call('POST', '/projects', 'senior1', {
      key: 'PSN', name: 'Dự án thông báo', managerId: stack.users.pm.id,
    }, 201);
    await call('POST', `/projects/${project.id}/members`, 'pm', { userId: stack.users.member.id }, 201);
    const task = await call('POST', `/projects/${project.id}/tasks`, 'pm', {
      title: 'Hoàn thành', assigneeId: stack.users.member.id,
    }, 201);
    await call('POST', `/tasks/${task.id}/status`, 'member', { status: 'in_progress' });
    await call('POST', `/tasks/${task.id}/status`, 'member', { status: 'in_review' });
    const taskApproval = await until(async () => (await call('GET', '/approvals?subjectType=task', 'pm')).items
      .find((item: any) => item.subject?.id === task.id), 'task approval');
    await call('POST', `/approvals/${taskApproval.id}/approve`, 'pm', { note: 'Duyệt' });
    await until(async () => (await call('GET', `/tasks/${task.id}`, 'pm')).status === 'done', 'task done');
    await call('POST', `/projects/${project.id}/submit`, 'pm');
    await until(async () => (await call('GET', '/notifications', 'senior1')).items
      .find((item: any) => item.template === 'project.submitted' && item.link?.id === project.id), 'submission notification');
    const first = await until(async () => (await call('GET', '/approvals?subjectType=project', 'senior1')).items
      .find((item: any) => item.subject?.id === project.id), 'project approval');
    await call('POST', `/approvals/${first.id}/reject`, 'senior1', { note: 'Cần sửa' });
    const rejected = await until(async () => (await call('GET', '/notifications', 'pm')).items
      .find((item: any) => item.template === 'project.review_rejected' && item.link?.id === project.id), 'rejection notification');
    expect(rejected.body).toContain('Cần sửa');
    expect(rejected.content.vi.body).toContain('Cần sửa');
    expect(rejected.content.en.body).toContain('Cần sửa');
    for (const reasonCode of ['SETTLEMENT_FAILED', 'SELF_APPROVAL_NOT_ALLOWED', 'APPROVAL_REJECTED', 'APPROVAL_EXPIRED']) {
      const id = randomUUID();
      await stack.publishRawEvent('project.review_rejected', {
        id, type: 'project', action: 'review_rejected', version: 1, source: 'system-test',
        occurredAt: new Date().toISOString(), correlationId: id, actor: { type: 'system', id: 'system-test' },
        data: { projectId: project.id, projectName: 'Example', managerId: stack.users.pm.id, reason: 'Lý do hệ thống', reasonCode },
      });
      const notification = await until(async () => stack.notificationsCol.findOne({ sourceEventId: id }), `notification ${reasonCode}`);
      expect(notification.content.vi.body).not.toContain('Lý do hệ thống');
      expect(notification.content.en.body).not.toContain('Lý do hệ thống');
      expect(notification.content.en.body).not.toMatch(/[ăâđêôơưàáạảãấầậẩẫằắặẳẵèéẹẻẽềếểễìíịỉĩòóọỏõồốộổỗơờớợởỡùúụủũừứựửữỳýỵỷỹ]/iu);
    }
    await until(async () => (await call('GET', `/projects/${project.id}`, 'pm')).status === 'active', 'project active');
    await call('POST', `/projects/${project.id}/submit`, 'pm');
    const second = await until(async () => (await call('GET', '/approvals?subjectType=project', 'senior1')).items
      .find((item: any) => item.subject?.id === project.id && item.id !== first.id), 'second project approval');
    await call('POST', `/approvals/${second.id}/approve`, 'senior1', { note: 'Duyệt' });
    await until(async () => (await call('GET', '/notifications', 'pm')).items
      .find((item: any) => item.template === 'project.review_approved' && item.link?.id === project.id), 'approval notification');
  } finally {
    await stack.close();
  }
});
