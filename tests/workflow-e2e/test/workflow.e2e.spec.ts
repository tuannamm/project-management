import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import {
  startWorkflowStack,
  until,
  type Actor,
  type Method,
  type WorkflowStack,
} from './helpers/workflow-e2e-stack';

jest.setTimeout(90_000);
let stack: WorkflowStack;
const terminalIds = {
  completed: [] as string[],
  compensated: [] as string[],
  compensation_incomplete: [] as string[],
};

beforeAll(async () => {
  stack = await startWorkflowStack();
}, 180_000);
afterAll(async () => {
  if (stack) {
    writeFileSync('/tmp/workflow-e2e-services.log', stack.diagnostics());
    writeFileSync(
      '/tmp/workflow-e2e-state.json',
      JSON.stringify(
        {
          workflows: await stack.db
            .collection('workflow_instances')
            .find({})
            .toArray(),
          users: await stack.db.collection('users').find({}).toArray(),
        },
        null,
        2,
      ),
    );
  }
  await stack?.close();
}, 60_000);

async function call(
  method: Method,
  url: string,
  actor: Actor = 'admin',
  body?: unknown,
  status = 200,
) {
  const response = await stack.http(method, url, actor, body);
  assert.equal(
    response.statusCode,
    status,
    `${method} ${url}: ${JSON.stringify(response.body)}`,
  );
  return response.body;
}
async function project(key: string, manager: Actor, members: Actor[]) {
  const result = await call(
    'POST',
    '/projects',
    'senior',
    { key, name: `Workflow ${key}`, managerId: stack.users[manager].id },
    201,
  );
  for (const member of members)
    await call(
      'POST',
      `/projects/${result.id}/members`,
      manager,
      { userId: stack.users[member].id },
      201,
    );
  return result;
}
async function task(
  projectId: string,
  manager: Actor,
  assignee: Actor,
  review = false,
) {
  const result = await call(
    'POST',
    `/projects/${projectId}/tasks`,
    manager,
    { title: `Offboarding ${assignee}`, assigneeId: stack.users[assignee].id },
    201,
  );
  if (review) {
    await call('POST', `/tasks/${result.id}/status`, assignee, {
      status: 'in_progress',
    });
    await call('POST', `/tasks/${result.id}/status`, assignee, {
      status: 'in_review',
    });
  }
  return result;
}
async function approval(taskId: string) {
  return until(async () => {
    const result = await call('GET', '/approvals/all?subjectType=task');
    return result.items.find(
      (item: any) => item.subject.id === taskId && item.status === 'pending',
    );
  }, `pending approval for ${taskId}`);
}
async function start(actor: Actor, newManagers: Record<string, string> = {}) {
  const result = await call(
    'POST',
    '/workflows/offboarding',
    'admin',
    { userId: stack.users[actor].id, newManagers },
    200,
  );
  expect(result.id).toEqual(expect.any(String));
  return result.id as string;
}
async function terminal(
  id: string,
  status: 'completed' | 'compensated' | 'compensation_incomplete',
) {
  const view = await until(async () => {
    const result = await call('GET', `/workflows/${id}`);
    return (
      ['completed', 'compensated', 'compensation_incomplete'].includes(
        result.status,
      ) && result
    );
  }, `${id} terminal workflow`);
  expect(view).toMatchObject({ id, status, startedBy: stack.users.admin.id });
  expect(view.finishedAt).toBeTruthy();
  expect(
    await stack.db.collection('workflow_active').findOne({ instanceId: id }),
  ).toBeNull();
  terminalIds[status].push(id);
  return view;
}
async function notification(
  id: string,
  status: 'completed' | 'compensated' | 'compensation_incomplete',
  actor: Actor = 'admin',
) {
  const item = await until(
    () =>
      stack.db.collection('notifications').findOne({
        userId: stack.users[actor].id,
        template: `workflow.${status}`,
        'link.id': id,
      }),
    `${status} notification for ${actor}`,
  );
  expect(item.link).toMatchObject({ type: 'workflow', id });
}
async function reassigned(taskId: string, assignee: Actor) {
  const result = await call('GET', `/tasks/${taskId}`);
  expect(result.assigneeId).toBe(stack.users[assignee].id);
}

it('0. forwards the admin permission through workflow gateway routes and removes retry/resolve', async () => {
  const response = await stack.http('POST', '/workflows/offboarding', 'admin', {
    userId: stack.users.gateway.id,
    newManagers: {},
  });
  expect(response).toMatchObject({
    statusCode: 200,
    body: { id: expect.any(String) },
  });
  const id = response.body.id as string;
  expect(await stack.http('GET', `/workflows/${id}`)).toMatchObject({
    statusCode: 200,
    body: { id },
  });
  expect(await stack.http('GET', '/workflows')).toMatchObject({
    statusCode: 200,
    body: { items: expect.any(Array) },
  });
  expect(await stack.http('POST', `/workflows/${id}/retry`, 'admin', {})).toMatchObject({
    statusCode: 404,
  });
  expect(
    await stack.http('POST', `/workflows/${id}/resolve`, 'admin', { reason: 'removed' }),
  ).toMatchObject({
    statusCode: 404,
  });
  await terminal(id, 'completed');
});

it('1. offboards a normal member in the new step order with withdraw_requests last', async () => {
  const first = await project('WFN1', 'pm', ['normal']);
  const second = await project('WFN2', 'replacement1', ['normal']);
  const tasks = [
    await task(first.id, 'pm', 'normal', true),
    await task(second.id, 'replacement1', 'normal', true),
  ];
  const requests = await Promise.all(tasks.map((item) => approval(item.id)));
  expect(
    await stack.db
      .collection('user_roles')
      .findOne({ userId: stack.users.normal.id }),
  ).toBeTruthy();
  const id = await start('normal');
  const view = await terminal(id, 'completed');
  expect(view.steps.map((step: any) => step.key)).toEqual([
    'disable_login',
    'reassign_tasks',
    'revoke_role',
    'withdraw_requests',
  ]);
  expect((await stack.directoryUser('normal')).enabled).toBe(false);
  await reassigned(tasks[0].id, 'pm');
  await reassigned(tasks[1].id, 'replacement1');
  for (const request of requests)
    expect((await call('GET', `/approvals/${request.id}`)).status).toBe(
      'withdrawn',
    );
  expect(
    await stack.db
      .collection('user_roles')
      .findOne({ userId: stack.users.normal.id }),
  ).toBeNull();
  await notification(id, 'completed');
});

it('2. changes both project managers, choreographs approval participants, and reassigns tasks', async () => {
  const projects = [
    await project('WFP1', 'departingPm', ['replacement1', 'requester']),
    await project('WFP2', 'departingPm', ['replacement2', 'requester']),
  ];
  const ownTasks = [];
  const requests: { id: string }[] = [];
  for (const item of projects) {
    ownTasks.push(await task(item.id, 'departingPm', 'departingPm'));
    requests.push(
      await approval(
        (await task(item.id, 'departingPm', 'requester', true)).id,
      ),
    );
  }
  const id = await start('departingPm', {
    [projects[0].id]: stack.users.replacement1.id,
    [projects[1].id]: stack.users.replacement2.id,
  });
  await terminal(id, 'completed');
  for (const [index, replacement] of (
    ['replacement1', 'replacement2'] as const
  ).entries()) {
    expect(
      (await call('GET', `/projects/${projects[index].id}`)).managerId,
    ).toBe(stack.users[replacement].id);
    await reassigned(ownTasks[index].id, replacement);
    await until(
      async () => {
        const view = await call('GET', `/approvals/${requests[index].id}`);
        return (
          view.steps[0].approverIds.includes(stack.users[replacement].id) &&
          !view.steps[0].approverIds.includes(stack.users.departingPm.id)
        );
      },
      `approval participants follow manager ${index + 1}`,
    );
    await notification(id, 'completed', replacement);
  }
  expect((await stack.directoryUser('departingPm')).enabled).toBe(false);
  await notification(id, 'completed');
});

it('3. compensates a guarded manager change failure at step 2 and notifies the initiating admin', async () => {
  const item = await project('WFC', 'compensation', [
    'replacement1',
    'replacement2',
  ]);
  const id = await start('compensation', {
    [item.id]: stack.users.replacement1.id,
  });
  await stack.stop('w-manage-workflow');
  try {
    const persisted = await stack.db
      .collection('workflow_instances')
      .findOne({ _id: id } as any);
    expect(
      persisted?.state.steps.find((step: any) =>
        step.key.startsWith('change_managers:'),
      ).status,
    ).toBe('pending');
    await call('PUT', `/projects/${item.id}/manager`, 'senior', {
      userId: stack.users.replacement2.id,
    });
  } finally {
    await stack.start('w-manage-workflow');
  }
  const view = await terminal(id, 'compensated');
  expect(
    view.steps.find((step: any) => step.key === 'disable_login').status,
  ).toBe('compensated');
  expect(
    view.steps.find((step: any) => step.key.startsWith('change_managers:'))
      .error.code,
  ).toBe('MANAGER_CHANGED');
  expect((await stack.directoryUser('compensation')).enabled).toBe(true);
  expect((await call('GET', `/projects/${item.id}`)).managerId).toBe(
    stack.users.replacement2.id,
  );
  await notification(id, 'compensated');
});

it('4a. rejects a missing new project manager with status 422 before persisting a workflow', async () => {
  await project('WFV', 'validation', ['replacement1']);
  expect(
    await stack.http('POST', '/workflows/offboarding', 'admin', {
      userId: stack.users.validation.id,
      newManagers: {},
    }),
  ).toMatchObject({ statusCode: 422 });
  expect(
    await stack.db
      .collection('workflow_instances')
      .countDocuments({ 'state.context.userId': stack.users.validation.id }),
  ).toBe(0);
  expect((await stack.directoryUser('validation')).enabled).toBe(true);
});

it('4b. rejects a second active offboarding with status 409', async () => {
  const results = await Promise.all([
    stack.http('POST', '/workflows/offboarding', 'admin', {
      userId: stack.users.duplicate.id,
      newManagers: {},
    }),
    stack.http('POST', '/workflows/offboarding', 'admin', {
      userId: stack.users.duplicate.id,
      newManagers: {},
    }),
  ]);
  expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
  const accepted = results.find((result) => result.statusCode === 200)!;
  await terminal(accepted.body.id, 'completed');
});

it('5. resumes a durable in-flight workflow after stopping and restarting the worker', async () => {
  const item = await project('WFR', 'pm', ['restart']);
  const assigned = await task(item.id, 'pm', 'restart');
  const id = await start('restart');
  await stack.stop('w-resource-management');
  try {
    await until(
      async () => !(await stack.directoryUser('restart')).enabled,
      'first real step disables login',
    );
    await until(async () => {
      const view = await stack.db
        .collection('workflow_instances')
        .findOne({ _id: id } as any);
      return (
        view?.state.steps.find((step: any) => step.key === 'disable_login')
          .status === 'succeeded'
      );
    }, 'disable result persisted before restart');
    await stack.stop('w-manage-workflow');
    const persisted = await stack.db
      .collection('workflow_instances')
      .findOne({ _id: id } as any);
    expect(persisted?.status).toBe('running');
    expect(
      persisted?.state.steps.find((step: any) => step.key === 'disable_login')
        .status,
    ).toBe('succeeded');
    await stack.start('w-resource-management');
  } finally {
    await stack.start('w-resource-management');
    await stack.start('w-manage-workflow');
  }
  await terminal(id, 'completed');
  await reassigned(assigned.id, 'pm');
  expect((await stack.directoryUser('restart')).enabled).toBe(false);
  await notification(id, 'completed');
});

it('6. rejects a disabled user and the last administrator before issuing commands', async () => {
  await call('PATCH', `/users/${stack.users.disabledStart.id}/status`, 'admin', { enabled: false }, 204);
  const disabled = await stack.http('POST', '/workflows/offboarding', 'admin', {
    userId: stack.users.disabledStart.id,
    newManagers: {},
  });
  expect(disabled).toMatchObject({ statusCode: 422, body: { code: 'USER_INACTIVE' } });
  const lastAdmin = await stack.http('POST', '/workflows/offboarding', 'admin', {
    userId: stack.users.admin.id,
    newManagers: {},
  });
  expect(lastAdmin).toMatchObject({ statusCode: 422, body: { code: 'LAST_ADMIN' } });
  expect(
    await stack.db.collection('workflow_instances').countDocuments({
      'state.context.userId': { $in: [stack.users.disabledStart.id, stack.users.admin.id] },
    }),
  ).toBe(0);
  expect((await stack.directoryUser('admin')).enabled).toBe(true);
});

it('7. completes as compensated with no enable_user when step 1 (disable_login) fails', async () => {
  stack.holdCommand('identity.disable_user');
  const id = await start('stepFailDisable');
  try {
    const cmd = await stack.heldCommand(
      'identity.disable_user',
      (entry) => entry.data.userId === stack.users.stepFailDisable.id,
    );
    expect(cmd.data.operationKey).toBe(`${id}:disable_login`);
    await stack.publishCommandResult(cmd, {
      ok: false,
      error: { code: 'USER_NOT_FOUND', message: 'Simulated failure at step 1' },
    });
  } finally {
    stack.releasePattern('identity.disable_user');
  }
  const view = await terminal(id, 'compensated');
  expect(view.steps.find((step: any) => step.key === 'disable_login').status).toBe('failed');
  expect(
    await stack.db.collection('event_outbox').countDocuments({
      'envelope.correlationId': id,
      'envelope.pattern': 'identity.enable_user',
    }),
  ).toBe(0);
  expect((await stack.directoryUser('stepFailDisable')).enabled).toBe(true);
  await notification(id, 'compensated');
});

it('8. compensates a partial PM change using allowInactiveManager and restores login', async () => {
  const created = [
    await project('WFPA', 'partialPm', ['replacement1', 'replacement2']),
    await project('WFPB', 'partialPm', ['replacement1', 'replacement2']),
  ];
  const ordered = created.sort((a, b) => a.id.localeCompare(b.id));
  stack.holdCommand('resource.change_project_manager');
  const id = await start(
    'partialPm',
    Object.fromEntries(created.map((item) => [item.id, stack.users.replacement1.id])),
  );
  try {
    const first = await stack.heldCommand(
      'resource.change_project_manager',
      (entry) => entry.correlationId === id && entry.data.projectId === ordered[0].id,
    );
    await stack.forwardCommand(first);
    const second = await stack.heldCommand(
      'resource.change_project_manager',
      (entry) => entry.correlationId === id && entry.data.projectId === ordered[1].id,
    );
    await call('PUT', `/projects/${ordered[1].id}/manager`, 'senior', {
      userId: stack.users.replacement2.id,
    });
    await stack.forwardCommand(second);
    const compensation = await stack.heldCommand(
      'resource.change_project_manager',
      (entry) => entry.correlationId === id,
    );
    expect(compensation.data).toMatchObject({
      projectId: ordered[0].id,
      newManagerId: stack.users.partialPm.id,
      expectedCurrentManagerId: stack.users.replacement1.id,
      allowInactiveManager: true,
      operationKey: `${id}:change_managers:${ordered[0].id}:compensate`,
    });
    expect(Date.parse(compensation.data.expiresAt)).toBeGreaterThan(Date.now());
    await stack.forwardCommand(compensation);
  } finally {
    stack.releasePattern('resource.change_project_manager');
  }
  await terminal(id, 'compensated');
  expect((await call('GET', `/projects/${ordered[0].id}`)).managerId).toBe(
    stack.users.partialPm.id,
  );
  expect((await call('GET', `/projects/${ordered[1].id}`)).managerId).toBe(
    stack.users.replacement2.id,
  );
  expect((await stack.directoryUser('partialPm')).enabled).toBe(true);
  await notification(id, 'compensated');
});

it('9. compensates step 3 (reassign_tasks) failure on an inactive target manager back to login', async () => {
  const item = await project('WFTF', 'inactiveTargetPm', ['stepFailTasks']);
  const assigned = await task(item.id, 'inactiveTargetPm', 'stepFailTasks');
  stack.holdCommand('resource.reassign_user_tasks_to_managers');
  const id = await start('stepFailTasks');
  try {
    const cmd = await stack.heldCommand(
      'resource.reassign_user_tasks_to_managers',
      (entry) => entry.correlationId === id,
    );
    await call('PATCH', `/users/${stack.users.inactiveTargetPm.id}/status`, 'admin', { enabled: false }, 204);
    await stack.forwardCommand(cmd);
  } finally {
    stack.releasePattern('resource.reassign_user_tasks_to_managers');
  }
  const view = await terminal(id, 'compensated');
  expect(view.steps.find((step: any) => step.key === 'reassign_tasks').error.code).toBe(
    'MANAGER_INACTIVE',
  );
  await reassigned(assigned.id, 'stepFailTasks');
  expect((await stack.directoryUser('stepFailTasks')).enabled).toBe(true);
  await notification(id, 'compensated');
});

it('10. compensates step 4 failure and marks tasks moved by someone else as compensation_incomplete', async () => {
  const item = await project('WFMT', 'pm', ['movedTasks', 'replacement1']);
  const taskKeep = await task(item.id, 'pm', 'movedTasks');
  const taskMove = await task(item.id, 'pm', 'movedTasks');
  stack.holdCommand('authorization.revoke_user_role');
  const id = await start('movedTasks');
  try {
    const revokeCmd = await stack.heldCommand(
      'authorization.revoke_user_role',
      (entry) => entry.correlationId === id,
    );
    await reassigned(taskKeep.id, 'pm');
    await reassigned(taskMove.id, 'pm');
    await call('PUT', `/tasks/${taskMove.id}/assignee`, 'pm', {
      assigneeId: stack.users.replacement1.id,
    });
    await stack.publishCommandResult(revokeCmd, {
      ok: false,
      error: { code: 'LAST_ADMIN', message: 'Simulated role failure at step 4' },
    });
  } finally {
    stack.releasePattern('authorization.revoke_user_role');
  }
  const view = await terminal(id, 'compensation_incomplete');
  expect(view.unreverted).toEqual([
    { step: 'reassign_tasks', item: taskMove.id, reason: 'ASSIGNEE_CHANGED' },
  ]);
  await reassigned(taskKeep.id, 'movedTasks');
  await reassigned(taskMove.id, 'replacement1');
  expect((await stack.directoryUser('movedTasks')).enabled).toBe(true);
  await notification(id, 'compensation_incomplete');
});

it('11. records an inactive old PM failure during compensation as compensation_incomplete and still re-enables login', async () => {
  const created = [
    await project('WFIA', 'inactiveOldPm', ['replacement1', 'replacement2']),
    await project('WFIB', 'inactiveOldPm', ['replacement1', 'replacement2']),
  ];
  const ordered = created.sort((a, b) => a.id.localeCompare(b.id));
  stack.holdCommand('resource.change_project_manager');
  const id = await start(
    'inactiveOldPm',
    Object.fromEntries(created.map((item) => [item.id, stack.users.replacement1.id])),
  );
  try {
    const first = await stack.heldCommand(
      'resource.change_project_manager',
      (entry) => entry.correlationId === id && entry.data.projectId === ordered[0].id,
    );
    await stack.forwardCommand(first);
    const second = await stack.heldCommand(
      'resource.change_project_manager',
      (entry) => entry.correlationId === id && entry.data.projectId === ordered[1].id,
    );
    await call('PUT', `/projects/${ordered[1].id}/manager`, 'senior', {
      userId: stack.users.replacement2.id,
    });
    await stack.forwardCommand(second);
    const compensation = await stack.heldCommand(
      'resource.change_project_manager',
      (entry) => entry.correlationId === id,
    );
    expect(compensation.data.allowInactiveManager).toBe(true);
    // Simulate a participant PM-revert without allowInactiveManager hitting the disabled old PM.
    await stack.forwardCommand({
      ...compensation,
      data: { ...compensation.data, allowInactiveManager: false },
    });
  } finally {
    stack.releasePattern('resource.change_project_manager');
  }
  const view = await terminal(id, 'compensation_incomplete');
  expect(view.unreverted).toEqual([
    { step: `change_managers:${ordered[0].id}`, item: ordered[0].id, reason: 'MANAGER_INACTIVE' },
  ]);
  expect((await call('GET', `/projects/${ordered[0].id}`)).managerId).toBe(
    stack.users.replacement1.id,
  );
  expect((await stack.directoryUser('inactiveOldPm')).enabled).toBe(true);
  await notification(id, 'compensation_incomplete');
});

it('12. compensates steps 4 down to 1 when step 5 (withdraw_requests) fails after a partial withdrawal', async () => {
  const managed = await project('WFW1', 'stepFailWithdraw', ['replacement1']);
  const memberProj = await project('WFW2', 'pm', ['stepFailWithdraw']);
  const ownTask = await task(managed.id, 'stepFailWithdraw', 'stepFailWithdraw');
  const req1 = await approval((await task(memberProj.id, 'pm', 'stepFailWithdraw', true)).id);
  const req2 = await approval((await task(memberProj.id, 'pm', 'stepFailWithdraw', true)).id);

  stack.holdCommand('approval.withdraw_requests_by_requester');
  const id = await start('stepFailWithdraw', {
    [managed.id]: stack.users.replacement1.id,
  });
  try {
    const withdrawCmd = await stack.heldCommand(
      'approval.withdraw_requests_by_requester',
      (entry) => entry.correlationId === id,
    );
    expect((await stack.directoryUser('stepFailWithdraw')).enabled).toBe(false);
    expect(
      await stack.db.collection('user_roles').findOne({ userId: stack.users.stepFailWithdraw.id }),
    ).toBeNull();
    await call('POST', `/approvals/${req1.id}/withdraw`, 'stepFailWithdraw');
    await stack.publishCommandResult(withdrawCmd, {
      ok: false,
      withdrawnRequestIds: [req1.id],
      error: { code: 'PARTIAL_WITHDRAWAL', message: 'Failed on remaining request' },
    });
  } finally {
    stack.releasePattern('approval.withdraw_requests_by_requester');
  }

  const view = await terminal(id, 'compensated');
  expect(view.withdrawnRequestIds).toEqual([req1.id]);
  expect((await stack.directoryUser('stepFailWithdraw')).enabled).toBe(true);
  expect((await call('GET', `/projects/${managed.id}`)).managerId).toBe(
    stack.users.stepFailWithdraw.id,
  );
  await reassigned(ownTask.id, 'stepFailWithdraw');
  expect(
    await stack.db.collection('user_roles').findOne({ userId: stack.users.stepFailWithdraw.id }),
  ).toMatchObject({ roleKey: 'member' });
  expect((await call('GET', `/approvals/${req1.id}`)).status).toBe('withdrawn');
  expect((await call('GET', `/approvals/${req2.id}`)).status).toBe('pending');
  const event = await stack.db
    .collection('event_outbox')
    .findOne({ 'envelope.correlationId': id, 'envelope.action': 'compensated' });
  expect(event!.envelope.data).toMatchObject({
    withdrawnRequestIds: [req1.id],
    withdrawnCount: 1,
    unrevertedCount: 0,
  });
  await notification(id, 'compensated');
});

it('13. recovers a lost result by repeating the operationKey and replaying the original receipt', async () => {
  stack.holdCommand('identity.disable_user');
  const id = await start('lostResult');
  const first = await stack.heldCommand(
    'identity.disable_user',
    (entry) => entry.correlationId === id,
  );
  await stack.stop('w-manage-workflow');
  let retry: any;
  try {
    await stack.forwardCommand(first);
    const lost = await stack.participantResult(first.causationId);
    expect(lost.data).toMatchObject({ ok: true, alreadyDone: false });
    expect((await stack.directoryUser('lostResult')).enabled).toBe(false);
    await stack.dropQueuedResult(lost.id);
    await stack.db
      .collection('workflow_instances')
      .updateOne({ _id: id } as any, { $set: { 'state.steps.0.deadline': 0, 'state.steps.0.backoffMs': 0 } });
    await stack.start('w-manage-workflow');
    await stack.sweep();
    retry = await stack.heldCommand(
      'identity.disable_user',
      (entry) => entry.correlationId === id,
    );
    expect(retry.causationId).not.toBe(first.causationId);
    expect(retry.data.operationKey).toBe(first.data.operationKey);
    expect(Date.parse(retry.data.expiresAt)).toBeGreaterThan(Date.now());
    await stack.publishResult(lost);
    await until(
      () => stack.db.collection('event_inbox').findOne({ eventId: lost.id }),
      'late result consumed',
    );
    const record = await stack.db.collection('workflow_instances').findOne({ _id: id } as any);
    expect(record!.state.steps[0].attemptId).toBe(retry.causationId);
    expect(record!.status).toBe('running');
  } finally {
    await stack.start('w-manage-workflow');
    stack.releasePattern('identity.disable_user');
  }
  await stack.forwardCommand(retry);
  const replayed = await stack.participantResult(retry.causationId);
  expect(replayed.data).toMatchObject({
    ok: true,
    alreadyDone: false,
    previousStatus: 'active',
  });
  await terminal(id, 'completed');
  expect(
    await stack.db.collection('event_outbox').countDocuments({
      'envelope.correlationId': id,
      'envelope.pattern': 'identity.enable_user',
    }),
  ).toBe(0);
});

it('14. fences an expired command permanently at the real participant and replays EXPIRED on retry', async () => {
  stack.holdCommand('identity.disable_user');
  const id = await start('expiredCommand');
  try {
    const first = await stack.heldCommand(
      'identity.disable_user',
      (entry) => entry.correlationId === id,
    );
    first.data.expiresAt = new Date(Date.now() - 1000).toISOString();
    await stack.forwardCommand(first);
    const rejected = await stack.participantResult(first.causationId);
    expect(rejected.data).toMatchObject({ ok: false, error: { code: 'EXPIRED' } });
    expect((await stack.directoryUser('expiredCommand')).enabled).toBe(true);
    await terminal(id, 'compensated');
    expect(
      await stack.db.collection('event_outbox').countDocuments({
        'envelope.correlationId': id,
        'envelope.pattern': 'identity.enable_user',
      }),
    ).toBe(0);

    const replayId = crypto.randomUUID();
    await stack.forwardCommand({
      ...first,
      id: replayId,
      causationId: replayId,
      data: {
        ...first.data,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    expect((await stack.participantResult(replayId)).data).toMatchObject({
      ok: false,
      error: { code: 'EXPIRED' },
    });
    expect((await stack.directoryUser('expiredCommand')).enabled).toBe(true);
  } finally {
    stack.releasePattern('identity.disable_user');
  }
});

it('15a. reconciles an in-flight task reassignment that crossed expiresAt via replayed receipt and compensates', async () => {
  const item = await project('WFIE', 'pm', ['inflightExpiry']);
  const assigned = await task(item.id, 'pm', 'inflightExpiry');
  stack.holdCommand('resource.reassign_user_tasks_to_managers');
  const id = await start('inflightExpiry');
  let probe: any;
  try {
    const first = await stack.heldCommand(
      'resource.reassign_user_tasks_to_managers',
      (entry) => entry.correlationId === id,
    );
    await stack.stop('w-manage-workflow');
    await stack.forwardCommand(first);
    const executed = await stack.participantResult(first.causationId);
    expect(executed.data).toMatchObject({ ok: true, reassignedCount: 1 });
    await reassigned(assigned.id, 'pm');
    await stack.dropQueuedResult(executed.id);
    await stack.db
      .collection('workflow_instances')
      .updateOne(
        { _id: id } as any,
        { $set: { 'state.steps.1.deadline': 0, 'state.steps.1.maxAttempts': 1 } },
      );
    await stack.start('w-manage-workflow');
    await stack.sweep();
    probe = await stack.heldCommand(
      'resource.reassign_user_tasks_to_managers',
      (entry) => entry.correlationId === id,
    );
    expect(probe.data.operationKey).toBe(first.data.operationKey);
    expect(Date.parse(probe.data.expiresAt)).toBeLessThan(Date.now());
  } finally {
    await stack.start('w-manage-workflow');
    stack.releasePattern('resource.reassign_user_tasks_to_managers');
  }
  await stack.forwardCommand(probe);
  await terminal(id, 'compensated');
  await reassigned(assigned.id, 'inflightExpiry');
  expect((await stack.directoryUser('inflightExpiry')).enabled).toBe(true);
});

it('15b. handles an uncertain timeout with no receipt via expired reconciliation and fences delayed attempt', async () => {
  const item = await project('WFUT', 'pm', ['uncertainTimeout']);
  await task(item.id, 'pm', 'uncertainTimeout');
  stack.holdCommand('authorization.revoke_user_role');
  const id = await start('uncertainTimeout');
  const delayed = await stack.heldCommand(
    'authorization.revoke_user_role',
    (entry) => entry.correlationId === id,
  );
  try {
    await stack.db
      .collection('workflow_instances')
      .updateOne(
        { _id: id } as any,
        { $set: { 'state.steps.2.deadline': 0, 'state.steps.2.maxAttempts': 1 } },
      );
    await stack.sweep();
    const probe = await stack.heldCommand(
      'authorization.revoke_user_role',
      (entry) => entry.correlationId === id,
    );
    expect(probe.data.operationKey).toBe(delayed.data.operationKey);
    expect(Date.parse(probe.data.expiresAt)).toBeLessThan(Date.now());
    await stack.forwardCommand(probe);
    expect((await stack.participantResult(probe.causationId)).data).toMatchObject({
      ok: false,
      error: { code: 'EXPIRED' },
    });
  } finally {
    stack.releasePattern('authorization.revoke_user_role');
  }
  await terminal(id, 'compensated');
  expect((await stack.directoryUser('uncertainTimeout')).enabled).toBe(true);
  expect(
    await stack.db.collection('user_roles').findOne({ userId: stack.users.uncertainTimeout.id }),
  ).toMatchObject({ roleKey: 'member' });
  expect(
    await stack.db.collection('event_outbox').countDocuments({
      'envelope.correlationId': id,
      'envelope.pattern': 'authorization.restore_user_role',
    }),
  ).toBe(0);
  await stack.forwardCommand(delayed);
  expect((await stack.participantResult(delayed.causationId)).data.error.code).toBe(
    'EXPIRED',
  );
  expect(
    await stack.db.collection('user_roles').findOne({ userId: stack.users.uncertainTimeout.id }),
  ).toMatchObject({ roleKey: 'member' });
});

it('15c. cancels an uncertain disable_login, keeps reservation until confirmed, and fences redrive with CANCELLED', async () => {
  stack.holdCommand('identity.disable_user');
  stack.holdCommand('identity.enable_user');
  const id = await start('cancelRedrive');
  const first = await stack.heldCommand(
    'identity.disable_user',
    (entry) => entry.correlationId === id,
  );
  try {
    await stack.db
      .collection('workflow_instances')
      .updateOne(
        { _id: id } as any,
        {
          $set: {
            'state.steps.0.deadline': 0,
            'state.steps.0.maxAttempts': 1,
            'state.steps.0.backoffMs': 0,
          },
        },
      );
    await stack.sweep();
    const cancelCmd = await stack.heldCommand(
      'identity.enable_user',
      (entry) => entry.correlationId === id,
    );
    expect(cancelCmd.data.operationKey).toBe(`${id}:disable_login:compensate`);
    expect(cancelCmd.data.cancelsOperationKey).toBe(first.data.operationKey);

    expect(
      await stack.db.collection('workflow_active').findOne({ instanceId: id }),
    ).not.toBeNull();
    expect((await call('GET', `/workflows/${id}`)).status).toBe('compensating');
    expect(
      await stack.http('POST', '/workflows/offboarding', 'admin', {
        userId: stack.users.cancelRedrive.id,
        newManagers: {},
      }),
    ).toMatchObject({ statusCode: 409, body: { code: 'WORKFLOW_ACTIVE' } });

    await stack.forwardCommand(cancelCmd);
    expect((await stack.participantResult(cancelCmd.causationId)).data).toMatchObject({ ok: true });
  } finally {
    stack.releasePattern('identity.enable_user');
    stack.releasePattern('identity.disable_user');
  }
  await terminal(id, 'compensated');
  await notification(id, 'compensated');
  expect(
    await stack.db.collection('workflow_active').findOne({ instanceId: id }),
  ).toBeNull();
  expect((await stack.directoryUser('cancelRedrive')).enabled).toBe(true);
  expect(
    await stack.db
      .collection('operation_receipts')
      .findOne({ _id: first.data.operationKey as any }),
  ).toMatchObject({ state: 'cancelled' });

  const redriveId = crypto.randomUUID();
  await stack.forwardCommand({
    ...first,
    id: redriveId,
    causationId: redriveId,
    data: {
      ...first.data,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });
  expect((await stack.participantResult(redriveId)).data).toMatchObject({
    ok: false,
    error: { code: 'CANCELLED' },
  });
  expect((await stack.directoryUser('cancelRedrive')).enabled).toBe(true);
});

it('15d. retries BUSY_RETRY cancellation until live lease expires, keeps reservation, and fences redrive with CANCELLED', async () => {
  stack.holdCommand('identity.disable_user');
  stack.holdCommand('identity.enable_user');
  const id = await start('cancelBusyRetry');
  const first = await stack.heldCommand(
    'identity.disable_user',
    (entry) => entry.correlationId === id,
  );
  try {
    await stack.db.collection('operation_receipts').insertOne({
      _id: first.data.operationKey as any,
      operationKey: first.data.operationKey,
      command: 'identity.disable_user',
      state: 'pending',
      previousStatus: 'active',
      leaseOwner: 'in-flight-worker',
      leaseUntil: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    });
    await stack.db
      .collection('workflow_instances')
      .updateOne(
        { _id: id } as any,
        {
          $set: {
            'state.steps.0.deadline': 0,
            'state.steps.0.maxAttempts': 1,
            'state.steps.0.backoffMs': 100,
          },
        },
      );
    await stack.sweep();
    const cancel1 = await stack.heldCommand(
      'identity.enable_user',
      (entry) => entry.correlationId === id,
    );
    expect(cancel1.data.cancelsOperationKey).toBe(first.data.operationKey);

    await stack.forwardCommand(cancel1);
    expect((await stack.participantResult(cancel1.causationId)).data).toMatchObject({
      ok: false,
      error: { code: 'BUSY_RETRY' },
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    await stack.sweep();
    const cancel2 = await stack.heldCommand(
      'identity.enable_user',
      (entry) => entry.correlationId === id && entry.causationId !== cancel1.causationId,
    );
    expect(cancel2.data.operationKey).toBe(cancel1.data.operationKey);
    expect(cancel2.data.cancelsOperationKey).toBe(first.data.operationKey);

    expect(
      await stack.db.collection('workflow_active').findOne({ instanceId: id }),
    ).not.toBeNull();
    expect((await call('GET', `/workflows/${id}`)).status).toBe('compensating');
    expect(
      await stack.http('POST', '/workflows/offboarding', 'admin', {
        userId: stack.users.cancelBusyRetry.id,
        newManagers: {},
      }),
    ).toMatchObject({ statusCode: 409, body: { code: 'WORKFLOW_ACTIVE' } });

    await stack.db
      .collection('operation_receipts')
      .updateOne(
        { _id: first.data.operationKey as any },
        { $set: { leaseUntil: new Date(Date.now() - 1_000) } },
      );
    await stack.forwardCommand(cancel2);
    expect((await stack.participantResult(cancel2.causationId)).data).toMatchObject({
      ok: true,
      enabled: false,
      skipped: 'AMBIGUOUS_PENDING',
    });
  } finally {
    stack.releasePattern('identity.enable_user');
    stack.releasePattern('identity.disable_user');
  }
  const view = await terminal(id, 'compensation_incomplete');
  expect(view.unreverted).toEqual([
    {
      step: 'disable_login',
      item: stack.users.cancelBusyRetry.id,
      reason: 'account state ambiguous, check manually',
    },
  ]);
  await notification(id, 'compensation_incomplete');
  expect(
    await stack.db.collection('workflow_active').findOne({ instanceId: id }),
  ).toBeNull();
  expect((await stack.directoryUser('cancelBusyRetry')).enabled).toBe(true);
  expect(
    await stack.db
      .collection('operation_receipts')
      .findOne({ _id: first.data.operationKey as any }),
  ).toMatchObject({ state: 'cancelled' });

  const redriveId = crypto.randomUUID();
  await stack.forwardCommand({
    ...first,
    id: redriveId,
    causationId: redriveId,
    data: {
      ...first.data,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });
  expect((await stack.participantResult(redriveId)).data).toMatchObject({
    ok: false,
    error: { code: 'CANCELLED' },
  });
  expect((await stack.directoryUser('cancelBusyRetry')).enabled).toBe(true);
});

it('16. records started and all terminal workflow events in the real activity service', async () => {
  expect(terminalIds.completed.length).toBeGreaterThan(0);
  expect(terminalIds.compensated.length).toBeGreaterThan(0);
  expect(terminalIds.compensation_incomplete.length).toBeGreaterThan(0);
  for (const status of ['completed', 'compensated', 'compensation_incomplete'] as const) {
    for (const id of terminalIds[status]) {
      for (const action of ['started', status]) {
        const entry = await until(
          () =>
            stack.db
              .collection('activity_logs')
              .findOne({ type: 'workflow', correlationId: id, action }),
          `${action} activity for workflow ${id}`,
        );
        expect(entry.target.type).toBe('user');
        expect(entry.actor.id).toBe(stack.users.admin.id);
      }
    }
  }
});
