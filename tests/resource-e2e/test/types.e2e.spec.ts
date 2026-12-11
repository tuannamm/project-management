import { startResourceStack } from './helpers/resource-stack';

jest.setTimeout(180_000);

it('serves the type catalogs through the gateway and classifies projects and tasks', async () => {
  const stack = await startResourceStack();
  try {
    const { request, users } = stack;
    const body = { code: 'CLIENT', name: 'Client work', color: 'ok', icon: 'users' };

    await request('POST', '/project-types', 'senior', body, 403);
    const client = await request('POST', '/project-types', 'admin', body, 201);
    await request('POST', '/project-types', 'admin', body, 409, 'TYPE_CODE_TAKEN');
    const listed = await request('GET', '/project-types', 'memberA');
    expect(listed.items.map((type) => type.code)).toEqual(['CLIENT', 'E2E_DEFAULT']);

    const project = await request('POST', '/projects', 'senior', {
      key: 'TYP', name: 'Typed', managerId: users.memberA.id, typeId: client.id,
    }, 201);
    expect(project.type).toMatchObject({ id: client.id, code: 'CLIENT', active: true });
    const filtered = await request('GET', `/projects?typeId=${client.id}`, 'senior');
    expect(filtered.items.map((row) => [row.id, row.type.code])).toEqual([[project.id, 'CLIENT']]);

    const task = await request('POST', `/projects/${project.id}/tasks`, 'memberA', {
      title: 'Typed task', assigneeId: users.memberA.id,
    }, 201);
    const mine = await request('GET', `/me/tasks?typeId=${task.type.id}`, 'memberA');
    expect(mine.items.map((row) => row.id)).toEqual([task.id]);

    const described = await request('PATCH', `/project-types/${client.id}`, 'admin', {
      description: 'External', version: 1,
    });
    const renamed = await request('PATCH', `/project-types/${client.id}`, 'admin', {
      name: 'Customer', description: null, version: described.version,
    });
    expect(renamed.description).toBeNull();
    const blank = await request('POST', '/task-types', 'admin', { ...body, description: '  ' }, 201);
    expect(blank.description).toBeNull();
    await request('POST', '/task-types', 'admin', { ...body, code: 'NULLED', description: null }, 201);
    await request('POST', `/project-types/${client.id}/deactivate`, 'admin', { version: renamed.version });
    // The list row follows through the service's own type events.
    const deadline = Date.now() + 20_000;
    let row;
    do {
      await new Promise((resolve) => setTimeout(resolve, 200));
      row = (await request('GET', `/projects?typeId=${client.id}`, 'senior')).items[0];
    } while ((row.type.name !== 'Customer' || row.type.active) && Date.now() < deadline);
    expect(row.type).toMatchObject({ name: 'Customer', active: false });

    // Keeping the inactive type is fine; choosing it again elsewhere is not.
    await request('PATCH', `/projects/${project.id}`, 'memberA', { name: 'Still typed', typeId: client.id });
    await request('POST', '/projects', 'senior', {
      key: 'TYQ', name: 'Refused', managerId: users.memberA.id, typeId: client.id,
    }, 422, 'TYPE_INACTIVE');
    await request('PATCH', `/projects/${project.id}`, 'memberA', { typeId: null }, 400);
  } finally {
    await stack.close();
  }
});
