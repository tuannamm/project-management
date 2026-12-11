import { isDeepStrictEqual } from 'node:util';
import {
  startDashboardE2EStack,
  until,
  type ActorKey,
  type DashboardE2EStack,
} from './helpers/dashboard-e2e-stack';

jest.setTimeout(240_000);

describe('dashboard type statistics E2E (resource + w-dashboard + gateway)', () => {
  let stack: DashboardE2EStack;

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

  async function expectWidgets(
    expected: Record<string, unknown>,
    description: string,
  ): Promise<void> {
    await until(async () => {
      const { asOf: _asOf, ...widgets } = await call(
        'GET',
        '/dashboard/company?widgets=projectsByType,tasksByType',
        'senior1',
      );
      return isDeepStrictEqual(widgets, expected);
    }, description);
  }

  beforeAll(async () => {
    stack = await startDashboardE2EStack();
  }, 180_000);

  afterAll(async () => {
    if (stack) {
      await stack.close();
    }
  }, 60_000);

  it('follows project retyping, task type immutability, rename, deactivation and empty-read-model reconciliation', async () => {
    // The stack adds its default project and task type to these create bodies.
    const project = await call(
      'POST',
      '/projects',
      'senior1',
      {
        key: 'DBT',
        name: 'Dashboard Types Project',
        managerId: stack.users.pm.id,
      },
      201,
    );
    const task = await call(
      'POST',
      `/projects/${project.id}/tasks`,
      'pm',
      { title: 'Typed task' },
      201,
    );
    const widgets = (
      projectType: { id: string; name: string; color: string },
      taskType: { id: string; name: string; color: string },
    ) => ({
      projectsByType: [
        {
          typeId: projectType.id,
          name: projectType.name,
          color: projectType.color,
          count: 1,
        },
      ],
      tasksByType: [
        {
          typeId: taskType.id,
          name: taskType.name,
          color: taskType.color,
          todo: 1,
          in_progress: 0,
          in_review: 0,
          done: 0,
        },
      ],
    });
    await expectWidgets(
      widgets(project.type, task.type),
      'widgets for the default types',
    );

    const newType = {
      code: 'SECOND',
      name: 'Second',
      color: 'ok',
      icon: 'clock',
    };
    const projectType = await call(
      'POST',
      '/project-types',
      'admin',
      newType,
      201,
    );
    const taskType = await call('POST', '/task-types', 'admin', newType, 201);
    const currentProject = await call('GET', `/projects/${project.id}`, 'pm');
    await call('PATCH', `/projects/${project.id}`, 'pm', {
      typeId: projectType.id,
      version: currentProject.version,
    });
    const afterProjectRetype = widgets(projectType, task.type);
    await expectWidgets(afterProjectRetype, 'widgets after project retyping');
    const currentTask = await call('GET', `/tasks/${task.id}`, 'pm');
    const rejected = await call(
      'PATCH',
      `/tasks/${task.id}`,
      'pm',
      { typeId: taskType.id, version: currentTask.version },
      422,
    );
    expect(rejected.code).toBe('TYPE_IMMUTABLE');
    await expectWidgets(
      afterProjectRetype,
      'unchanged task counts after the rejected task type change',
    );

    await call('PATCH', `/project-types/${projectType.id}`, 'admin', {
      name: 'Renamed',
      version: projectType.version,
    });
    const taskTypes = await call<{ items: { id: string; version: number }[] }>(
      'GET', '/task-types', 'admin',
    );
    const originalTaskType = taskTypes.items.find((item) => item.id === task.type.id)!;
    await call('POST', `/task-types/${originalTaskType.id}/deactivate`, 'admin', {
      version: originalTaskType.version,
    });
    const final = widgets({ ...projectType, name: 'Renamed' }, task.type);
    await expectWidgets(final, 'widgets after rename and deactivation');

    await stack.restartDashboardWithEmptyReadModel();
    await expectWidgets(final, 'widgets rebuilt by reconciliation');
  });
});
