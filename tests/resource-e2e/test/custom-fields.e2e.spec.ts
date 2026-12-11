import { startResourceStack } from './helpers/resource-stack';

jest.setTimeout(180_000);

it('pins task custom fields to immutable schemas through the gateway', async () => {
  const stack = await startResourceStack({ withApproval: false, suite: 'custom-fields-e2e' });
  try {
    const { request, users } = stack;
    const type = await request('POST', '/task-types', 'admin', {
      code: 'CUSTOM', name: 'Custom', color: 'ok', icon: 'info',
    }, 201);
    const route = `/task-types/${type.id}`;
    const field = {
      key: 'severity', label: 'Severity', type: 'select', required: true,
      options: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
    };
    await request('POST', `${route}/fields`, 'memberA', { ...field, version: 1 }, 403);
    const v2 = await request('POST', `${route}/fields`, 'admin', { ...field, version: 1 }, 201);
    expect(v2).toMatchObject({ schemaVersion: 2, version: 2 });
    const project = await request('POST', '/projects', 'senior', {
      key: 'CFS', name: 'Custom fields', managerId: users.memberA.id,
    }, 201);
    const create = { title: 'Old task', typeId: type.id, schemaVersion: 2, customFields: { severity: 'low' } };
    const old = await request('POST', `/projects/${project.id}/tasks`, 'memberA', create, 201);
    expect(old).toMatchObject({ schemaVersion: 2, customFields: { severity: 'low' }, fields: [expect.objectContaining({ label: 'Severity' })] });

    await request('PATCH', `${route}/fields/severity`, 'admin', {
      version: 2, label: 'Priority', options: [{ value: 'low', label: 'Low', active: false }, { value: 'high', label: 'High' }],
    });
    const v4 = await request('POST', `${route}/fields`, 'admin', {
      version: 3, key: 'environment', label: 'Environment', type: 'text', required: true,
    }, 201);
    expect(v4.schemaVersion).toBe(4);
    const listed = await request('GET', '/task-types', 'memberA');
    expect(listed.items.find((item) => item.id === type.id)).toMatchObject({ schemaVersion: 4, fields: v4.fields });
    const historical = await request('GET', `${route}/schemas/2`, 'memberA');
    expect(historical).toMatchObject({ typeId: type.id, version: 2, fields: [expect.objectContaining({ label: 'Severity' })] });
    const detail = await request('GET', `/tasks/${old.id}`, 'memberA');
    expect(detail.fields).toEqual(historical.fields);
    const edited = await request('PATCH', `/tasks/${old.id}`, 'memberA', {
      version: old.version, customFields: { severity: 'high' },
    });
    const restored = await request('PATCH', `/tasks/${old.id}`, 'memberA', {
      version: edited.version, customFields: { severity: 'low' },
    });
    expect(restored).toMatchObject({ schemaVersion: 2, customFields: { severity: 'low' }, fields: historical.fields });
    await request('PATCH', `/tasks/${old.id}`, 'memberA', { customFields: { environment: 'prod' } }, 422, 'CUSTOM_FIELD_INVALID');
    await request('PATCH', `/tasks/${old.id}`, 'memberA', { customFields: { severity: null } }, 422, 'CUSTOM_FIELD_REQUIRED');
    await request('POST', `/projects/${project.id}/tasks`, 'memberA', create, 409, 'SCHEMA_VERSION_CONFLICT');
    await request('POST', `/projects/${project.id}/tasks`, 'memberA', {
      title: 'Missing', typeId: type.id, customFields: { severity: 'high' },
    }, 422, 'CUSTOM_FIELD_REQUIRED');
    const fresh = await request('POST', `/projects/${project.id}/tasks`, 'memberA', {
      title: 'New task', typeId: type.id, customFields: { severity: 'high', environment: 'prod' },
    }, 201);
    expect(fresh).toMatchObject({ schemaVersion: 4, fields: v4.fields });
    const other = await request('POST', '/task-types', 'admin', {
      code: 'OTHER', name: 'Other', color: 'ok', icon: 'info',
    }, 201);
    await request('PATCH', `/tasks/${old.id}`, 'memberA', { typeId: other.id }, 422, 'TYPE_IMMUTABLE');
    const reordered = await request('POST', `${route}/fields/reorder`, 'admin', {
      version: 4, keys: ['environment', 'severity'],
    });
    expect(reordered).toMatchObject({ schemaVersion: 5, version: 5 });
    expect(reordered.fields.map((item) => item.key)).toEqual(['environment', 'severity']);
  } finally {
    await stack.close();
  }
});
