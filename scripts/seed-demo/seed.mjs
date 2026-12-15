// Run from the repository root: node scripts/seed-demo/seed.mjs
// Local development stack only. Credentials can be overridden with DEMO_ADMIN_PASSWORD.
import { randomBytes, createHash } from 'node:crypto';

const base = 'http://localhost:8081/realms/pm/protocol/openid-connect';
async function authenticate(username, password) {
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const query = new URLSearchParams({ client_id: 'pm-web', redirect_uri: 'http://localhost:3002/callback', response_type: 'code', scope: 'openid', code_challenge: challenge, code_challenge_method: 'S256' });
const login = await fetch(`${base}/auth?${query}`);
const html = await login.text();
const action = html.match(/"loginAction": "([^"]+)"/)?.[1]?.replaceAll('\\/', '/');
if (!action) throw new Error('Keycloak login form missing');
const cookie = login.headers.getSetCookie().map(x => x.split(';')[0]).join('; ');
const submitted = await fetch(action, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username, password }) });
const code = new URL(submitted.headers.get('location')).searchParams.get('code');
if (!code) throw new Error('Keycloak login failed');
const tokenResponse = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: 'pm-web', grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:3002/callback', code_verifier: verifier }) });
const { access_token: token } = await tokenResponse.json();
if (!token) throw new Error(`Keycloak token exchange failed for ${username}`);
return token;
}
const token = await authenticate('admin', process.env.DEMO_ADMIN_PASSWORD || '123');
async function api(path, method = 'GET', body, accessToken = token) {
  const response = await fetch(`http://localhost:3000${path}`, { method, headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
  return data;
}
const names = ['An', 'Bình', 'Chi', 'Dũng', 'Giang', 'Hà', 'Hương', 'Khánh', 'Lan', 'Minh', 'Phương', 'Trang'];
const colors = ['brand', 'ok', 'warn', 'err', 'neutral', 'violet'];
const icons = ['folder', 'check-square', 'clock', 'clipboard', 'stamp', 'activity', 'users', 'calendar', 'send', 'pencil', 'info', 'alert'];
const me = await api('/me');
const users = [];
for (let offset = 0; ; offset += 100) {
  const page = (await api(`/users?offset=${offset}&limit=100`)).items;
  users.push(...page);
  if (page.length < 100) break;
}
const kinds = {};
for (const kind of ['project', 'task']) kinds[kind] = (await api(`/${kind}-types`)).items;
const roles = (await api('/roles')).items;
const projects = [];
let cursor;
do {
  const page = await api(`/projects?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  projects.push(...page.items);
  cursor = page.pageInfo?.nextCursor;
} while (cursor);

// Check all existing identities and reserved keys before the first mutation.
for (const kind of ['project', 'task']) {
  for (let i = 1; i <= 10; i++) {
    const code = `DEMO_${kind === 'project' ? 'P' : 'T'}${i}`;
    const type = kinds[kind].find(x => x.code === code);
    if (type && !type.name.startsWith('[Demo]')) throw new Error(`${kind} type code ${code} belongs to non-demo data`);
  }
}
for (let i = 1; i <= 4; i++) {
  const key = `demo-review-${i}`;
  const role = roles.find(x => x.key === key);
  if (role && !role.name.startsWith('[Demo]')) throw new Error(`Role key ${key} belongs to non-demo data`);
}
for (let i = 1; i <= 10; i++) {
  const key = `DEMO${i}`;
  const project = projects.find(x => x.key === key);
  if (project && !project.name.startsWith('[Demo]')) throw new Error(`Project key ${key} belongs to non-demo data`);
}
const demoPassword = process.env.DEMO_USER_PASSWORD || 'Demo-Local-2026!';
const identityTokenResponse = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'identity-service', client_secret: process.env.DEMO_IDENTITY_SECRET || 'dev-identity-secret' }) });
const identityToken = (await identityTokenResponse.json()).access_token;
if (!identityToken) throw new Error('Identity service token unavailable');
const identityHeaders = { authorization: `Bearer ${identityToken}`, 'content-type': 'application/json' };
const userUrl = user => `http://localhost:8081/admin/realms/pm/users/${user.userId}`;
const demoTokens = new Map();
const { MongoClient } = await import('mongodb');
const ownershipMongo = new MongoClient(process.env.DEMO_MONGODB_URI || 'mongodb://admin:admin123@localhost:27017/project-management?authSource=admin&replicaSet=rs0&directConnection=true');
await ownershipMongo.connect();
try {
const ownership = ownershipMongo.db('project-management').collection('demo_seed_ownership');
const legacyUsers = [];
for (let i = 1; i <= names.length; i++) {
  const username = `uxdemo${i}`;
  const user = users.find(x => x.username === username);
  if (!user) continue;
  if (user.email !== `${username}@example.com`) throw new Error(`Username ${username} belongs to non-demo data`);
  const response = await fetch(userUrl(user), { headers: identityHeaders });
  if (!response.ok) throw new Error(`Cannot inspect demo account ${username}`);
  const detail = await response.json();
  const marker = await ownership.findOne({ _id: user.userId });
  if (marker && (marker.seededBy !== 'ux-demo' || marker.username !== username)) throw new Error(`Username ${username} has a conflicting ownership marker`);
  try {
    demoTokens.set(user.userId, await authenticate(username, demoPassword));
  } catch {
    throw new Error(`Cannot verify ownership of existing account ${username} with DEMO_USER_PASSWORD; no password was changed`);
  }
  if (!marker) legacyUsers.push(user);
}
for (const user of legacyUsers) await ownership.insertOne({ _id: user.userId, seededBy: 'ux-demo', username: user.username });
for (let i = 0; i < names.length; i++) {
  const username = `uxdemo${i + 1}`;
  let user = users.find(x => x.username === username);
  if (!user) {
    user = await api('/users', 'POST', { username, email: `${username}@example.com`, firstName: names[i], lastName: 'Nguyễn' });
    users.push(user);
    const detailResponse = await fetch(userUrl(user), { headers: identityHeaders });
    if (!detailResponse.ok) throw new Error(`Cannot inspect newly created demo account ${username}`);
    const detail = await detailResponse.json();
    await ownership.insertOne({ _id: user.userId, seededBy: 'ux-demo', username });
    const reset = await fetch(`${userUrl(user)}/reset-password`, { method: 'PUT', headers: identityHeaders, body: JSON.stringify({ type: 'password', value: demoPassword, temporary: false }) });
    if (!reset.ok) throw new Error(`Cannot activate new demo account ${username}: ${reset.status}`);
    const updated = await fetch(userUrl(user), { method: 'PUT', headers: identityHeaders, body: JSON.stringify({ ...detail, requiredActions: (detail.requiredActions || []).filter(x => x !== 'UPDATE_PASSWORD') }) });
    if (!updated.ok) throw new Error(`Cannot clear required action for ${username}: ${updated.status}`);
    demoTokens.set(user.userId, await authenticate(username, demoPassword));
    if (i % 4 === 0) await api(`/users/${user.userId}/role`, 'PUT', { roleKey: 'senior-manager' });
  }
}
} finally { await ownershipMongo.close(); }
for (const kind of ['project', 'task']) {
  for (let i = 0; i < 10; i++) {
    const code = `DEMO_${kind === 'project' ? 'P' : 'T'}${i + 1}`;
    if (!kinds[kind].some(x => x.code === code)) kinds[kind].push(await api(`/${kind}-types`, 'POST', { code, name: `[Demo] ${kind === 'project' ? 'Dự án' : 'Công việc'} ${i + 1}`, color: colors[i % colors.length], icon: icons[i] }));
  }
}
for (let i = 1; i <= 4; i++) {
  const key = `demo-review-${i}`;
  if (!roles.some(x => x.key === key)) await api('/roles', 'POST', { key, name: `[Demo] Nhóm đánh giá ${i}`, description: '[Demo] Vai trò mẫu cho giao diện.' });
}
for (let i = 1; i <= 3; i++) {
  let type = kinds.task.find(x => x.code === `DEMO_T${i}`);
  for (const field of [
    { key: 'context', label: 'Bối cảnh', type: 'text' },
    { key: 'score', label: 'Điểm đánh giá', type: 'number' },
    { key: 'target_date', label: 'Ngày mục tiêu', type: 'date' },
    { key: 'category', label: 'Phân loại', type: 'select', options: [{ value: 'internal', label: 'Nội bộ' }, { value: 'client', label: 'Khách hàng' }] },
  ]) {
    if (!type.fields?.some(x => x.key === field.key)) type = await api(`/task-types/${type.id}/fields`, 'POST', { ...field, version: type.version });
  }
  kinds.task[kinds.task.findIndex(x => x.id === type.id)] = type;
}
const demoUsers = users.filter(x => /^uxdemo(?:[1-9]|1[0-2])$/.test(x.username)).sort((a, b) => Number(a.username.slice(6)) - Number(b.username.slice(6)));
const membersOnly = demoUsers.filter(x => !['uxdemo1', 'uxdemo5', 'uxdemo9'].includes(x.username));
for (let i = 0; i < 10; i++) {
  const key = `DEMO${i + 1}`;
  let project = projects.find(x => x.key === key);
  if (project && !project.name.startsWith('[Demo]')) throw new Error(`Project key ${key} belongs to non-demo data`);
  if (!project) {
    project = await api('/projects', 'POST', { key, name: `[Demo] ${['Cổng khách hàng', 'Quản lý kho', 'Báo cáo tài chính', 'Ứng dụng nhân sự', 'Chăm sóc khách hàng', 'Nền tảng đào tạo', 'Theo dõi bán hàng', 'Quản lý hợp đồng', 'Phân tích dữ liệu', 'Tự động hóa'][i]}`, description: '[Demo] Dự án mẫu phục vụ đánh giá giao diện.', typeId: kinds.project.find(x => x.code === `DEMO_P${i + 1}`).id, managerId: me.userId, budgetHours: 500 });
    projects.push(project);
  }
  const members = (await api(`/projects/${project.id}/members`)).items;
  for (const user of membersOnly.slice(i % 4, i % 4 + 3)) if (!members.some(x => x.userId === user.userId)) await api(`/projects/${project.id}/members`, 'POST', { userId: user.userId });
  if (i >= 4) continue;
  const tasks = (await api(`/projects/${project.id}/tasks?limit=100`)).items;
  for (let j = 0; j < 12; j++) {
    const title = `[Demo] ${['Khảo sát yêu cầu', 'Thiết kế giao diện', 'Xây dựng chức năng', 'Kiểm thử tích hợp', 'Cập nhật tài liệu', 'Rà soát bảo mật', 'Chuẩn bị dữ liệu', 'Họp với khách hàng', 'Sửa lỗi hiển thị', 'Đánh giá hiệu năng', 'Triển khai thử nghiệm', 'Nghiệm thu'][j]}`;
    if (tasks.some(x => x.title === title)) continue;
    const due = new Date(); due.setUTCDate(due.getUTCDate() + (j - 5) * 3);
    const task = await api(`/projects/${project.id}/tasks`, 'POST', { title, description: '[Demo] Theo dõi tiến độ và phối hợp với nhóm dự án.', typeId: kinds.task.find(x => x.code === `DEMO_T${j % 10 + 1}`).id, priority: ['low', 'medium', 'high', 'urgent'][j % 4], assigneeId: j < 4 ? me.userId : membersOnly[(i % 4) + (j % 3)].userId, dueDate: due.toISOString().slice(0, 10), estimateMinutes: 120 + j * 30, labels: ['demo'] });
    if (j % 4 === 1) await api(`/tasks/${task.id}/status`, 'POST', { status: 'in_progress', version: task.version });
  }
  for (let j = 0; j < 3; j++) {
    const title = `[Demo] Đánh giá chi tiết ${j + 1}`;
    if (tasks.some(x => x.title === title)) continue;
    const type = kinds.task.find(x => x.code === `DEMO_T${j + 1}`);
    await api(`/projects/${project.id}/tasks`, 'POST', { title, typeId: type.id, schemaVersion: type.schemaVersion, customFields: { context: 'Theo dõi yêu cầu khách hàng', score: 7 + j, target_date: '2026-12-10', category: j % 2 ? 'internal' : 'client' }, priority: 'high', assigneeId: membersOnly[(i % 4) + j].userId, labels: ['demo'] });
  }
}
for (const project of projects.filter(x => /^DEMO[1-4]$/.test(x.key))) {
  const tasks = (await api(`/projects/${project.id}/tasks?limit=100`)).items;
  for (let weekOffset = 0; weekOffset < 3; weekOffset++) {
    const monday = new Date(); monday.setUTCHours(0, 0, 0, 0); monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7) - weekOffset * 7);
    const week = monday.toISOString().slice(0, 10);
    const sheet = await api(`/projects/${project.id}/timesheets/weeks/${week}`);
    for (let day = 0; day < 2; day++) {
      const date = new Date(monday); date.setUTCDate(date.getUTCDate() + day);
      if (date > new Date()) continue;
      const workDate = date.toISOString().slice(0, 10);
      const note = `[Demo] Cập nhật tiến độ ${project.key} ${workDate}`;
      if (!(sheet.entries || []).some(x => x.note === note)) await api('/me/time-entries', 'POST', { projectId: project.id, taskId: tasks[day].id, workDate, durationMinutes: 90 + day * 30, note, billable: true });
    }
  }
}
console.log('Demo users, types, projects, tasks and time entries seeded.');

// Terminal DLQ examples are inserted directly because the UI cannot create them.
const mongo = new MongoClient(process.env.DEMO_MONGODB_URI || 'mongodb://admin:admin123@localhost:27017/project-management?authSource=admin&replicaSet=rs0&directConnection=true');
try {
  await mongo.connect();
  const messages = mongo.db('project-management').collection('dlq_messages');
  for (let i = 1; i <= 12; i++) {
    const id = `demo-ux2-discarded-${i}`;
    const at = new Date(Date.now() - i * 86400000);
    const payload = { pattern: 'demo.example', data: { note: `[Demo] Lỗi xử lý mẫu ${i}` } };
    const headers = { 'x-failure-reason': 'demo', 'x-origin-queue': 'demo-queue' };
    await messages.updateOne({ _id: id }, { $setOnInsert: { dlq: 'demo-queue.dlq', sourceQueue: 'demo-queue', type: 'demo.example', messageId: id, status: 'discarded', deathReason: 'demo', lastError: '[Demo] Dữ liệu mẫu', deathCount: 1, redriveCount: 0, autoRedriveCount: 0, nextAutoRedriveAt: null, parkedAt: at, resolvedAt: at, originalExchange: '', originalRoutingKeys: ['demo-queue'], headers, payload, payloadRaw: Buffer.from(JSON.stringify(payload)).toString('base64'), properties: { contentType: 'application/json', headers, messageId: id }, history: [{ action: 'park', at }, { action: 'discard', actorId: me.userId, at }] } }, { upsert: true });
  }
} finally { await mongo.close(); }

for (const project of projects.filter(x => /^DEMO[1-4]$/.test(x.key))) {
  const tasks = (await api(`/projects/${project.id}/tasks?limit=100`)).items;
  const titles = ['Rà soát bảo mật', 'Cập nhật tài liệu', 'Sửa lỗi hiển thị'];
  for (let i = 0; i < titles.length; i++) {
    const item = tasks.find(x => x.title === `[Demo] ${titles[i]}`);
    let task = await api(`/tasks/${item.id}`);
    const memberToken = demoTokens.get(task.assigneeId);
    let approvals = (await api(`/approvals/all?limit=100&scopeType=project&scopeId=${project.id}`)).items;
    let request = approvals.find(x => x.subject.id === task.id);
    if (!request) {
      if (task.status === 'todo') task = await api(`/tasks/${task.id}/status`, 'POST', { status: 'in_progress', version: task.version }, memberToken);
      if (task.status === 'in_progress') await api(`/tasks/${task.id}/status`, 'POST', { status: 'in_review', version: task.version }, memberToken);
      for (let attempt = 0; attempt < 30 && !request; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 200));
        approvals = (await api(`/approvals/all?limit=100&scopeType=project&scopeId=${project.id}`)).items;
        request = approvals.find(x => x.subject.id === task.id);
      }
      if (!request) throw new Error(`Approval not created for ${task.key}`);
    }
    if (request.status === 'pending' && i !== 0) await api(`/approvals/${request.id}/${i === 1 ? 'approve' : 'reject'}`, 'POST', { note: i === 1 ? '[Demo] Đã kiểm tra kết quả.' : '[Demo] Cần bổ sung thông tin.' });
  }
}

for (const project of projects.filter(x => /^DEMO[1-4]$/.test(x.key))) {
  const projectNumber = Number(project.key.slice(4));
  const tasks = (await api(`/projects/${project.id}/tasks?limit=100`)).items;
  const task = tasks.find(x => x.title === '[Demo] Nghiệm thu');
  const memberToken = demoTokens.get(task.assigneeId);
  for (let offset = 0; offset < 3; offset++) {
    const monday = new Date(); monday.setUTCHours(0, 0, 0, 0); monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7) - offset * 7);
    const week = monday.toISOString().slice(0, 10);
    let sheet = await api(`/projects/${project.id}/timesheets/weeks/${week}`, 'GET', undefined, memberToken);
    const note = `[Demo] Chấm công nhóm ${project.key} ${week}`;
    if (!(sheet.entries || []).some(x => x.note === note)) {
      await api('/me/time-entries', 'POST', { projectId: project.id, taskId: task.id, workDate: week, durationMinutes: 120, note, billable: true }, memberToken);
      sheet = await api(`/projects/${project.id}/timesheets/weeks/${week}`, 'GET', undefined, memberToken);
    }
    if (offset !== 1) continue;
    const existingApprovals = (await api(`/approvals/all?limit=100&scopeType=project&scopeId=${project.id}`)).items;
    if (existingApprovals.some(x => x.subject.id === sheet.id && ['changes_requested', 'withdrawn'].includes(x.status))) continue;
    if (sheet.status === 'draft') sheet = await api(`/projects/${project.id}/timesheets/${week}/submit`, 'POST', { includeApproved: false });
    if (sheet.status !== 'submitted' || projectNumber === 1 || projectNumber === 4) continue;
    let request;
    for (let attempt = 0; attempt < 30 && !request; attempt++) {
      const approvals = (await api(`/approvals/all?limit=100&scopeType=project&scopeId=${project.id}`)).items;
      request = approvals.find(x => x.subject.type === 'timesheet' && x.subject.id === sheet.id && x.status === 'pending');
      if (!request) await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!request) throw new Error(`Timesheet approval not created for ${project.key} ${week}`);
    await api(`/approvals/${request.id}/${projectNumber === 2 ? 'approve' : 'reject'}`, 'POST', { note: projectNumber === 2 ? '[Demo] Chấm công hợp lệ.' : '[Demo] Vui lòng bổ sung nội dung.' }, demoTokens.get(demoUsers.find(x => x.username === 'uxdemo1').userId));
  }
}

for (const project of projects.filter(x => /^DEMO[5-9]$/.test(x.key))) {
  const n = Number(project.key.slice(4));
  const members = (await api(`/projects/${project.id}/members`)).items;
  const assignee = members.find(x => demoTokens.has(x.userId));
  let tasks = (await api(`/projects/${project.id}/tasks?limit=100`)).items;
  let task = tasks.find(x => x.title === '[Demo] Hoàn tất nghiệm thu');
  if (!task) task = await api(`/projects/${project.id}/tasks`, 'POST', { title: '[Demo] Hoàn tất nghiệm thu', typeId: kinds.task.find(x => x.code === 'DEMO_T10').id, assigneeId: assignee.userId, priority: 'high' });
  task = await api(`/tasks/${task.id}`);
  if (task.status === 'todo') task = await api(`/tasks/${task.id}/status`, 'POST', { status: 'in_progress', version: task.version }, demoTokens.get(assignee.userId));
  if (task.status === 'in_progress') await api(`/tasks/${task.id}/status`, 'POST', { status: 'in_review', version: task.version }, demoTokens.get(assignee.userId));
  let requests = (await api(`/approvals/all?limit=100&scopeType=project&scopeId=${project.id}`)).items;
  let approval = requests.find(x => x.subject.id === task.id);
  for (let attempt = 0; attempt < 30 && !approval; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    requests = (await api(`/approvals/all?limit=100&scopeType=project&scopeId=${project.id}`)).items;
    approval = requests.find(x => x.subject.id === task.id);
  }
  if (!approval) throw new Error(`Task approval not created for ${project.key}`);
  if (approval.status === 'pending') await api(`/approvals/${approval.id}/approve`, 'POST', { note: '[Demo] Đã nghiệm thu công việc.' });
  let current;
  for (let attempt = 0; attempt < 30; attempt++) {
    current = await api(`/projects/${project.id}`);
    const readiness = await api(`/projects/${project.id}/submit-readiness`);
    if (readiness.ready || current.status !== 'active') break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  requests = (await api(`/approvals/all?limit=100&scopeType=project&scopeId=${project.id}`)).items;
  let projectApproval = requests.find(x => x.subject.type === 'project');
  if (!projectApproval && current.status === 'active') {
    await api(`/projects/${project.id}/submit`, 'POST', {});
    for (let attempt = 0; attempt < 30 && !projectApproval; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 200));
      requests = (await api(`/approvals/all?limit=100&scopeType=project&scopeId=${project.id}`)).items;
      projectApproval = requests.find(x => x.subject.type === 'project');
    }
  }
  if (!projectApproval) throw new Error(`Project approval not created for ${project.key}`);
  if (projectApproval.status === 'pending' && n >= 8) await api(`/approvals/${projectApproval.id}/${n === 8 ? 'approve' : 'reject'}`, 'POST', { note: n === 8 ? '[Demo] Phê duyệt nghiệm thu.' : '[Demo] Cần bổ sung hồ sơ.' }, demoTokens.get(demoUsers.find(x => x.username === 'uxdemo1').userId));
}
// Terminal v2 examples remain attached to their original subject on repeated runs.
for (const [key, subjectType, action] of [
  ['DEMO1', 'task', 'request-changes'], ['DEMO2', 'task', 'withdraw'],
  ['DEMO4', 'timesheet', 'request-changes'], ['DEMO1', 'timesheet', 'withdraw'],
  ['DEMO5', 'project', 'request-changes'], ['DEMO6', 'project', 'withdraw'],
]) {
  const project = projects.find(x => x.key === key);
  const approvals = (await api(`/approvals/all?limit=100&scopeType=project&scopeId=${project.id}`)).items;
  const desired = action === 'withdraw' ? 'withdrawn' : 'changes_requested';
  if (approvals.some(x => x.subject.type === subjectType && x.status === desired)) continue;
  const request = approvals.find(x => x.subject.type === subjectType && x.status === 'pending');
  if (!request) throw new Error(`Pending ${subjectType} approval missing for ${key}`);
  const requesterToken = request.requestedBy.id === me.userId ? token : demoTokens.get(request.requestedBy.id);
  if (!requesterToken) throw new Error(`Unknown demo requester for ${request.id}`);
  await api(`/approvals/${request.id}/${action}`, 'POST', action === 'withdraw' ? {} : { note: '[Demo] Vui lòng cập nhật nội dung.' }, action === 'withdraw' ? requesterToken : demoTokens.get(demoUsers.find(x => x.username === 'uxdemo1').userId));
}
const archived = projects.find(x => x.key === 'DEMO10');
if ((await api(`/projects/${archived.id}`)).status === 'active') await api(`/projects/${archived.id}/archive`, 'POST', {});

for (const project of projects.filter(x => /^DEMO[1-4]$/.test(x.key))) {
  const task = (await api(`/projects/${project.id}/tasks?limit=100`)).items.find(x => x.title === '[Demo] Đánh giá chi tiết 3');
  const filename = 'demo-review.txt';
  const attachments = (await api(`/tasks/${task.id}/attachments`)).items;
  if (attachments.some(x => x.originalName === filename)) continue;
  const content = '[Demo] Biên bản đánh giá và các bước tiếp theo.\n';
  const file = await api(`/tasks/${task.id}/attachments`, 'POST', { fileName: filename, mimeType: 'text/plain', sizeBytes: Buffer.byteLength(content) });
  const form = new FormData();
  for (const [key, value] of Object.entries(file.upload.fields)) form.append(key, value);
  form.append('file', new Blob([content], { type: 'text/plain' }), filename);
  const upload = await fetch(file.upload.url, { method: 'POST', body: form });
  if (!upload.ok) throw new Error(`Attachment upload failed: ${upload.status}`);
  await api(`/tasks/${task.id}/attachments/${file.fileId}/confirm`, 'POST', {});
}

const exportMongo = new MongoClient(process.env.DEMO_MONGODB_URI || 'mongodb://admin:admin123@localhost:27017/project-management?authSource=admin&replicaSet=rs0&directConnection=true');
try {
  await exportMongo.connect();
  const exports = exportMongo.db('project-management').collection('exports');
  const exportProjects = [...projects.filter(x => /^DEMO(?:[1-9]|10)$/.test(x.key)), ...[1, 2].map(n => ({ id: `00000000-0000-4000-8000-00000000000${n}`, key: `DEMOFAIL${n}` }))];
  for (const project of exportProjects) {
    const match = { type: 'project-tasks', 'params.projectId': project.id, 'requestedBy.sub': me.userId };
    let job = await exports.findOne(match);
    if (!job) {
      const created = await api('/exports', 'POST', { type: 'project-tasks', params: { projectId: project.id }, filters: {}, format: 'csv', locale: 'vi' });
      job = { _id: created.exportId };
    }
    for (let attempt = 0; attempt < 120; attempt++) {
      const status = await api(`/exports/${job._id}`);
      if (['ready', 'failed', 'expired'].includes(status.status)) break;
      if (attempt === 119) throw new Error(`Export ${job._id} did not finish`);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
} finally { await exportMongo.close(); }
