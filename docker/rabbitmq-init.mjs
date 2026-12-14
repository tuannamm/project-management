// Local compose only: bind each service queue to pm.events once the SERVICE has declared it
// (declaring it here could clash with its arguments: PRECONDITION_FAILED). Idempotent.
import { readFileSync } from 'node:fs';

const api = process.env.RABBITMQ_API ?? 'http://rabbitmq:15672/api';
const auth = `Basic ${Buffer.from(process.env.RABBITMQ_AUTH ?? 'guest:guest').toString('base64')}`;
const rules = JSON.parse(readFileSync(process.env.NOTIFICATION_RULES ?? '/config/w-notification/rules.json', 'utf8'));
const words = (text) => text.trim().split(/\s+/);

const pending = new Map(
  Object.entries({
    'w-activity-log': ['#'],
    'w-notification': [...new Set(rules.map((rule) => rule.event))],
    'w-resource-management': words(`
      approval_request.created approval_request.approved approval_request.rejected user.profile_updated`),
    'w-dashboard': words(`
      project.created project.updated project.archived project.restored project.deleted
      project.member_added project.member_removed project.manager_changed project.budget_changed
      project.submitted project.review_approved project.review_rejected
      task.created task.status_changed task.assigned task.assignee_changed task.review_requested
      task.completed task.deleted task.type_changed
      time_entry.created time_entry.updated time_entry.deleted
      timesheet.submitted timesheet.approved timesheet.rejected
      approval_request.created approval_request.approved approval_request.rejected
      user.created user.status_changed user.profile_updated
      project_type.created project_type.updated project_type.activated project_type.deactivated
      task_type.created task_type.updated task_type.activated task_type.deactivated`),
    'w-file-management': ['task.deleted'],
  }),
);

const call = (path, init) =>
  fetch(`${api}${path}`, { ...init, headers: { authorization: auth, 'content-type': 'application/json' } });

async function bind(queue, keys) {
  if (!(await call(`/queues/%2F/${queue}`)).ok) return false;
  for (const key of keys) {
    const res = await call(`/bindings/%2F/e/pm.events/q/${queue}`, {
      method: 'POST',
      body: JSON.stringify({ routing_key: key }),
    });
    if (!res.ok) return false; // exchange not declared yet
  }
  return true;
}

while (pending.size) {
  for (const [queue, keys] of pending) {
    if (await bind(queue, keys).catch(() => false)) {
      pending.delete(queue);
      console.log(`bound ${queue}: ${keys.length} key(s)`);
    }
  }
  if (pending.size) await new Promise((resolve) => setTimeout(resolve, 2000));
}
