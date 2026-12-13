import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  RecipientExpander,
  extractRuleExecutionPlan,
  matchRules,
  parseRules,
  parseTemplates,
  renderTemplate,
  type RuleEvaluationEnvelope,
} from 'w-notification';

const RULES_PATH = resolve(
  __dirname,
  '../../../config/w-notification/rules.json',
);
const TEMPLATES_PATH = resolve(
  __dirname,
  '../../../config/w-notification/templates.json',
);

const VIETNAMESE_DIACRITICS_RE =
  /[ăâđêôơưàáạảãấầậẩẫằắặẳẵèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗơờớợởỡùúụủũừứựửữỳýỵỷỹĐ]/u;

function readJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

interface SampleCase {
  readonly event: string;
  readonly envelope: RuleEvaluationEnvelope;
  readonly expectedUserIds: readonly string[];
  readonly expectedPermissions: readonly string[];
}

describe('project sample notification config', () => {
  const localized = readJson(TEMPLATES_PATH) as Record<string, unknown>;
  const templates = parseTemplates(localized.vi);
  const rules = parseRules(readJson(RULES_PATH), templates);

  it('parses the real rules.json and templates.json without errors', () => {
    expect(templates.size).toBe(10);
    expect(parseTemplates(localized.en).size).toBe(10);
    expect(
      parseRules(readJson(RULES_PATH), parseTemplates(localized.en)),
    ).toHaveLength(10);
    expect(rules).toHaveLength(10);
    expect(rules.map((rule) => rule.event).sort()).toEqual([
      'approval_request.approved',
      'approval_request.created',
      'approval_request.rejected',
      'project.manager_changed',
      'project.member_added',
      'project.review_approved',
      'project.review_rejected',
      'project.submitted',
      'task.assigned',
      'task.due_soon',
    ]);
  });

  it('every rule references an existing template and only maps parameters that template declares', () => {
    for (const rule of rules) {
      const template = templates.get(rule.template);
      expect(template).toBeDefined();
      if (!template) {
        continue;
      }
      for (const requiredParam of template.requiredParams) {
        expect(Object.hasOwn(rule.params, requiredParam)).toBe(true);
      }
      for (const paramKey of Object.keys(rule.params)) {
        expect(template.requiredParams.has(paramKey)).toBe(true);
      }
    }
  });

  it.each([
    'SETTLEMENT_FAILED',
    'SELF_APPROVAL_NOT_ALLOWED',
    'APPROVAL_REJECTED',
    'APPROVAL_EXPIRED',
  ])(
    'renders configured reasons for %s in both locales and keeps human reasons',
    (code) => {
      const params = { projectName: 'Project', reason: 'Lý do gốc' };
      const vi = renderTemplate(templates, 'project.review_rejected', params, {
        data: { reasonCode: code },
      });
      const en = renderTemplate(
        parseTemplates(localized.en),
        'project.review_rejected',
        params,
        { data: { reasonCode: code } },
      );
      expect(vi.body).not.toContain(params.reason);
      expect(en.body).not.toContain(params.reason);
      expect(en.body).not.toMatch(VIETNAMESE_DIACRITICS_RE);
      for (const locale of ['vi', 'en'])
        expect(
          renderTemplate(
            parseTemplates(localized[locale]),
            'project.review_rejected',
            params,
            { data: { reasonCode: null } },
          ).body,
        ).toContain(params.reason);
    },
  );

  describe('sample event envelopes', () => {
    const SAMPLE_CASES: readonly SampleCase[] = [
      {
        event: 'approval_request.created',
        envelope: {
          type: 'approval_request',
          action: 'created',
          version: 1,
          actor: { type: 'user', id: 'u-requester-1' },
          data: {
            approvers: ['u-approver-1', 'u-approver-2'],
            subject: { label: 'Ngân sách quý 3' },
            requestId: 'req-101',
          },
        },
        expectedUserIds: ['u-approver-1', 'u-approver-2'],
        expectedPermissions: [],
      },
      {
        event: 'approval_request.approved',
        envelope: {
          type: 'approval_request',
          action: 'approved',
          version: 1,
          actor: { type: 'user', id: 'u-approver-1' },
          data: {
            auto: false,
            requestedBy: { type: 'user', id: 'u-requester-1' },
            subject: { label: 'Ngân sách quý 3' },
            requestId: 'req-101',
          },
        },
        expectedUserIds: ['u-requester-1'],
        expectedPermissions: [],
      },
      {
        event: 'approval_request.rejected',
        envelope: {
          type: 'approval_request',
          action: 'rejected',
          version: 1,
          actor: { type: 'user', id: 'u-approver-1' },
          data: {
            requestedBy: { type: 'user', id: 'u-requester-1' },
            subject: { label: 'Ngân sách quý 3' },
            note: 'Vượt ngân sách cho phép',
            requestId: 'req-101',
          },
        },
        expectedUserIds: ['u-requester-1'],
        expectedPermissions: [],
      },
      {
        event: 'task.assigned',
        envelope: {
          type: 'task',
          action: 'assigned',
          version: 1,
          actor: { type: 'user', id: 'u-lead-1' },
          data: {
            assigneeId: 'u-dev-1',
            taskTitle: 'Sửa lỗi đăng nhập',
            projectName: 'Dự án Alpha',
            taskId: 'task-77',
          },
        },
        expectedUserIds: ['u-dev-1'],
        expectedPermissions: [],
      },
      {
        event: 'task.due_soon',
        envelope: {
          type: 'task',
          action: 'due_soon',
          version: 1,
          actor: { type: 'system', id: 'w-resource-management' },
          data: {
            taskId: 'task-12',
            taskKey: 'PRJ-12',
            title: 'Hoàn thiện API',
            projectId: 'proj-9',
            projectName: 'Dự án Alpha',
            dueDate: '2026-12-15',
            daysLeft: 2,
            assigneeId: 'u-dev-1',
            managerId: 'u-manager-1',
          },
        },
        expectedUserIds: ['u-dev-1', 'u-manager-1'],
        expectedPermissions: [],
      },
      {
        event: 'project.member_added',
        envelope: {
          type: 'project',
          action: 'member_added',
          version: 1,
          actor: { type: 'user', id: 'u-manager-1' },
          data: {
            userId: 'u-new-member',
            projectName: 'Dự án Alpha',
            projectId: 'proj-9',
          },
        },
        expectedUserIds: ['u-new-member'],
        expectedPermissions: [],
      },
      {
        event: 'project.manager_changed',
        envelope: {
          type: 'project',
          action: 'manager_changed',
          version: 1,
          actor: { type: 'user', id: 'u-old-manager' },
          data: {
            managerId: 'u-new-manager',
            projectName: 'Dự án Alpha',
            projectId: 'proj-9',
          },
        },
        expectedUserIds: ['u-new-manager'],
        expectedPermissions: [],
      },
      ...(['submitted', 'review_approved', 'review_rejected'] as const).map(
        (action) => ({
          event: `project.${action}`,
          envelope: {
            type: 'project',
            action,
            version: 1,
            actor: { type: 'user' as const, id: 'u-actor' },
            data: {
              projectId: 'proj-9',
              projectName: 'Dự án Alpha',
              managerId: 'u-manager',
              reason: 'Cần sửa',
            },
          },
          expectedUserIds: action === 'submitted' ? [] : ['u-manager'],
          expectedPermissions:
            action === 'submitted' ? ['approvals:decide'] : [],
        }),
      ),
    ];

    it.each(SAMPLE_CASES)(
      'selects expected recipients and renders non-empty Vietnamese content for $event',
      ({ event, envelope, expectedUserIds, expectedPermissions }) => {
        const matched = matchRules(rules, envelope);
        expect(matched).toHaveLength(1);
        expect(matched[0].event).toBe(event);

        const plan = extractRuleExecutionPlan(matched[0], envelope);
        expect(plan.explicitUserIds).toEqual(expectedUserIds);
        expect(plan.permissions).toEqual(expectedPermissions);

        const rendered = renderTemplate(
          templates,
          matched[0].template,
          plan.params,
        );
        expect(rendered.title.trim().length).toBeGreaterThan(0);
        expect(rendered.body.trim().length).toBeGreaterThan(0);
        expect(rendered.title).toMatch(VIETNAMESE_DIACRITICS_RE);
        expect(rendered.body).toMatch(VIETNAMESE_DIACRITICS_RE);
      },
    );
  });

  it('falls back to the approvals:decide permission when approvers are empty', () => {
    const envelope: RuleEvaluationEnvelope = {
      type: 'approval_request',
      action: 'created',
      version: 1,
      actor: { type: 'user', id: 'u-requester-1' },
      data: {
        approvers: [],
        subject: { label: 'Ngân sách quý 3' },
        requestId: 'req-102',
      },
    };

    const [rule] = matchRules(rules, envelope);
    expect(rule).toBeDefined();

    const plan = extractRuleExecutionPlan(rule, envelope);
    expect(plan.explicitUserIds).toEqual([]);
    expect(plan.permissions).toEqual(['approvals:decide']);
  });

  it('produces no notification when an approval is auto-approved', () => {
    const envelope: RuleEvaluationEnvelope = {
      type: 'approval_request',
      action: 'approved',
      version: 1,
      actor: { type: 'user', id: 'u-approver-1' },
      data: {
        auto: true,
        requestedBy: { type: 'user', id: 'u-requester-1' },
        subject: { label: 'Ngân sách quý 3' },
        requestId: 'req-103',
      },
    };

    expect(matchRules(rules, envelope)).toEqual([]);
  });

  it('renders localized task.due_soon content, skips null recipients, and deduplicates same user', async () => {
    const enTemplates = parseTemplates(localized.en);
    const envelope: RuleEvaluationEnvelope = {
      type: 'task',
      action: 'due_soon',
      version: 1,
      actor: { type: 'system', id: 'w-resource-management' },
      data: {
        taskId: 'task-12',
        taskKey: 'PRJ-12',
        title: 'Hoàn thiện API',
        projectId: 'proj-9',
        projectName: 'Dự án Alpha',
        dueDate: '2026-12-15',
        daysLeft: 2,
        assigneeId: null,
        managerId: 'u-manager-1',
      },
    };
    const [rule] = matchRules(rules, envelope);
    expect(rule).toBeDefined();

    const plan = extractRuleExecutionPlan(rule, envelope);
    expect(plan.explicitUserIds).toEqual(['u-manager-1']);
    expect(plan.link).toEqual({ type: 'task', id: 'task-12' });

    expect(renderTemplate(templates, rule.template, plan.params, envelope, 'vi')).toEqual({
      title: 'Task sắp đến hạn',
      body: 'PRJ-12 “Hoàn thiện API” còn 2 ngày đến hạn (15/12)',
    });
    const enTwoDays = renderTemplate(enTemplates, rule.template, plan.params, envelope, 'en');
    expect(enTwoDays).toEqual({
      title: 'Task due soon',
      body: 'PRJ-12 “Hoàn thiện API” is due in 2 days (Dec 15)',
    });
    const enAscii = renderTemplate(
      enTemplates,
      rule.template,
      { ...plan.params, title: 'Complete API' },
      envelope,
      'en',
    );
    expect(enAscii.title).not.toMatch(VIETNAMESE_DIACRITICS_RE);
    expect(enAscii.body).not.toMatch(VIETNAMESE_DIACRITICS_RE);

    const enOneDay = renderTemplate(
      enTemplates,
      rule.template,
      { ...plan.params, daysLeft: 1 },
      envelope,
      'en',
    );
    expect(enOneDay.body).toBe('PRJ-12 “Hoàn thiện API” is due in 1 day (Dec 15)');

    const samePersonEnvelope: RuleEvaluationEnvelope = {
      ...envelope,
      data: { ...envelope.data, assigneeId: 'u-manager-1', managerId: 'u-manager-1' },
    };
    const samePlan = extractRuleExecutionPlan(rule, samePersonEnvelope);
    const expanded = await new RecipientExpander().expand({
      explicitUserIds: samePlan.explicitUserIds,
      permissions: samePlan.permissions,
      excludeActor: rule.excludeActor,
      actor: samePersonEnvelope.actor,
    });
    expect(expanded).toEqual(['u-manager-1']);
  });

  it('excludes human actors on user-triggered rules and keeps system due-soon recipients', async () => {
    const SYSTEM_EVENTS = new Set(['task.due_soon']);
    for (const rule of rules) {
      expect(rule.excludeActor).toBe(!SYSTEM_EVENTS.has(rule.event));
    }

    const envelope: RuleEvaluationEnvelope = {
      type: 'task',
      action: 'assigned',
      version: 1,
      actor: { type: 'user', id: 'u-dev-1' },
      data: {
        assigneeId: 'u-dev-1',
        taskTitle: 'Sửa lỗi đăng nhập',
        projectName: 'Dự án Alpha',
        taskId: 'task-77',
      },
    };

    const [rule] = matchRules(rules, envelope);
    expect(rule).toBeDefined();
    const plan = extractRuleExecutionPlan(rule, envelope);
    expect(plan.explicitUserIds).toEqual(['u-dev-1']);

    const recipients = await new RecipientExpander().expand({
      explicitUserIds: plan.explicitUserIds,
      permissions: plan.permissions,
      excludeActor: rule.excludeActor,
      actor: envelope.actor,
    });
    expect(recipients).toEqual([]);

    const dueSoonEnvelope: RuleEvaluationEnvelope = {
      type: 'task',
      action: 'due_soon',
      version: 1,
      actor: { type: 'user', id: 'u-manager-1' },
      data: {
        taskId: 'task-12',
        taskKey: 'PRJ-12',
        title: 'Hoàn thiện API',
        projectId: 'proj-9',
        projectName: 'Dự án Alpha',
        dueDate: '2026-12-15',
        daysLeft: 2,
        assigneeId: 'u-manager-1',
        managerId: 'u-manager-1',
      },
    };
    const [dueSoonRule] = matchRules(rules, dueSoonEnvelope);
    expect(dueSoonRule).toBeDefined();
    const dueSoonPlan = extractRuleExecutionPlan(dueSoonRule, dueSoonEnvelope);
    const dueSoonRecipients = await new RecipientExpander().expand({
      explicitUserIds: dueSoonPlan.explicitUserIds,
      permissions: dueSoonPlan.permissions,
      excludeActor: dueSoonRule.excludeActor,
      actor: dueSoonEnvelope.actor,
    });
    expect(dueSoonRecipients).toEqual(['u-manager-1']);
  });
});
