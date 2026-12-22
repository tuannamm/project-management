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
    expect(templates.size).toBe(21);
    expect(parseTemplates(localized.en).size).toBe(21);
    expect(
      parseRules(readJson(RULES_PATH), parseTemplates(localized.en)),
    ).toHaveLength(22);
    expect(rules).toHaveLength(22);
    expect(rules.map((rule) => rule.event).sort()).toEqual([
      'approval_request.approved',
      'approval_request.changes_requested',
      'approval_request.created',
      'approval_request.escalated',
      'approval_request.rejected',
      'approval_request.reminder_due',
      'approval_request.step_advanced',
      'approval_request.withdrawn',
      'export.completed',
      'export.failed',
      'project.manager_changed',
      'project.member_added',
      'project.review_approved',
      'project.review_rejected',
      'project.submitted',
      'task.assigned',
      'task.comment_added',
      'task.due_soon',
      'user.status_drift_detected',
      'workflow.compensated',
      'workflow.compensation_incomplete',
      'workflow.completed',
    ]);
  });

  it.each(['compensated', 'compensation_incomplete'])(
    'renders workflow %s counts for the starting admin in both locales',
    (action) => {
      const envelope: RuleEvaluationEnvelope = {
        type: 'workflow',
        action,
        version: 1,
        actor: { type: 'user', id: 'admin-1' },
        data: {
          instanceId: 'workflow-1',
          startedBy: 'admin-1',
          subject: { type: 'user', id: 'user-1', label: 'Mai' },
          unrevertedCount: 2,
          withdrawnCount: 3,
        },
      };
      for (const locale of ['en', 'vi']) {
        const localeTemplates = parseTemplates(localized[locale]);
        const localeRules = parseRules(readJson(RULES_PATH), localeTemplates);
        const [rule] = matchRules(localeRules, envelope);
        expect(rule).toBeDefined();
        const plan = extractRuleExecutionPlan(rule, envelope);
        expect(plan.explicitUserIds).toEqual(['admin-1']);
        expect(plan.link).toEqual({ type: 'workflow', id: 'workflow-1' });
        const rendered = renderTemplate(
          localeTemplates,
          rule.template,
          plan.params,
        );
        expect(rendered.body).toContain('Mai');
        expect(rendered.body).toContain('3');
        if (action === 'compensation_incomplete')
          expect(rendered.body).toContain('2');
      }
    },
  );

  it('every rule references an existing template and maps required template parameters', () => {
    const extraUiParams: Readonly<Record<string, readonly string[]>> = {
      'export.completed': ['exportId', 'type', 'format'],
      'export.failed': ['exportId'],
    };
    for (const rule of rules) {
      const template = templates.get(rule.template);
      expect(template).toBeDefined();
      if (!template) {
        continue;
      }
      for (const requiredParam of template.requiredParams) {
        expect(Object.hasOwn(rule.params, requiredParam)).toBe(true);
      }
      const allowedExtra = new Set(extraUiParams[rule.event] ?? []);
      for (const paramKey of Object.keys(rule.params)) {
        expect(
          template.requiredParams.has(paramKey) || allowedExtra.has(paramKey),
        ).toBe(true);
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
        event: 'task.comment_added',
        envelope: {
          type: 'task',
          action: 'comment_added',
          version: 1,
          actor: { type: 'user', id: 'comment-author' },
          data: {
            taskId: 'task-comment',
            taskTitle: 'Task',
            projectName: 'Project',
            excerpt: 'Comment',
            recipientIds: ['assignee', 'creator', 'assignee', 'comment-author'],
          },
        },
        expectedUserIds: ['assignee', 'creator', 'assignee', 'comment-author'],
        expectedPermissions: [],
      },
      {
        event: 'approval_request.created',
        envelope: {
          type: 'approval_request',
          action: 'created',
          version: 2,
          actor: { type: 'user', id: 'u-requester-1' },
          data: {
            status: 'pending',
            step: {
              approverIds: ['u-approver-1', 'u-approver-2'],
              approverPermission: 'approvals:decide',
            },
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
          version: 2,
          actor: { type: 'user', id: 'u-approver-1' },
          data: {
            auto: false,
            requesterId: 'u-requester-1',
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
          version: 2,
          actor: { type: 'user', id: 'u-approver-1' },
          data: {
            requesterId: 'u-requester-1',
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
      {
        event: 'export.completed',
        envelope: {
          type: 'export',
          action: 'completed',
          version: 1,
          actor: { type: 'user', id: 'dx-user-1' },
          data: {
            exportId: 'dx-export-1',
            type: 'project-tasks',
            format: 'xlsx',
            rowCount: 15,
            fileName: 'dx-project-tasks-20261214-1200.xlsx',
            requestedBy: 'dx-user-1',
          },
        },
        expectedUserIds: ['dx-user-1'],
        expectedPermissions: [],
      },
      {
        event: 'export.failed',
        envelope: {
          type: 'export',
          action: 'failed',
          version: 1,
          actor: { type: 'user', id: 'dx-user-1' },
          data: {
            exportId: 'dx-export-2',
            type: 'projects',
            format: 'csv',
            errorCode: 'EXPORT_TOO_LARGE',
            requestedBy: 'dx-user-1',
          },
        },
        expectedUserIds: ['dx-user-1'],
        expectedPermissions: [],
      },
      {
        event: 'user.status_drift_detected',
        envelope: {
          type: 'user',
          action: 'status_drift_detected',
          version: 1,
          actor: { type: 'system', id: 'w-job-scheduler' },
          data: {
            userId: 'u-drift-1',
            userLabel: 'Nguyễn Văn A',
            keycloakEnabled: false,
            localStatus: 'active',
            detectedAt: '2026-12-22T04:00:00.000Z',
          },
        },
        expectedUserIds: [],
        expectedPermissions: ['users:reset-password'],
      },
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
      version: 2,
      actor: { type: 'user', id: 'u-requester-1' },
      data: {
        status: 'pending',
        step: { approverIds: [], approverPermission: 'approvals:decide' },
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
      action: 'created',
      version: 2,
      actor: { type: 'user', id: 'u-approver-1' },
      data: {
        status: 'approved',
        step: { approverIds: [] },
        requesterId: 'u-requester-1',
        subject: { label: 'Ngân sách quý 3' },
        requestId: 'req-103',
      },
    };

    expect(matchRules(rules, envelope)).toEqual([]);
  });

  it.each([
    [
      'step_advanced',
      { step: { approverIds: ['pm'], approverPermission: 'approvals:decide' } },
      ['pm'],
      [],
    ],
    [
      'reminder_due',
      { step: { approverIds: [], approverPermission: 'approvals:decide' } },
      [],
      ['approvals:decide'],
    ],
    [
      'withdrawn',
      { approverIds: [], approverPermission: 'approvals:decide' },
      [],
      ['approvals:decide'],
    ],
    [
      'withdrawn',
      { approverIds: ['pm'], approverPermission: 'approvals:decide' },
      ['pm'],
      [],
    ],
    ['escalated', { addedApproverIds: ['manager'] }, ['manager'], []],
    [
      'changes_requested',
      { requesterId: 'requester', note: 'Please revise' },
      ['requester'],
      [],
    ],
  ])(
    'routes approval %s to the event recipients',
    (action, data, users, permissions) => {
      const envelope = {
        type: 'approval_request',
        action,
        version: 1,
        actor: { type: 'user', id: 'actor' },
        data: { ...data, subject: { label: 'Task' }, requestId: 'request' },
      } as RuleEvaluationEnvelope;
      const [rule] = matchRules(rules, envelope);
      const plan = extractRuleExecutionPlan(rule, envelope);
      expect(plan.explicitUserIds).toEqual(users);
      expect(plan.permissions).toEqual(permissions);
    },
  );

  it.each([
    ['created', 2],
    ['step_advanced', 1],
    ['approved', 2],
    ['rejected', 2],
  ])(
    'excludes project approval %s while retaining task and timesheet notifications',
    (action, version) => {
      for (const subjectType of ['project', 'task', 'timesheet']) {
        const envelope = {
          type: 'approval_request',
          action,
          version,
          actor: { type: 'user', id: 'actor' },
          data: {
            subject: { type: subjectType, label: 'Subject' },
            status: 'pending',
            auto: false,
            step: { approverIds: ['approver'] },
            requesterId: 'requester',
            requestId: 'request',
            note: 'Reason',
          },
        } as RuleEvaluationEnvelope;
        expect(matchRules(rules, envelope)).toHaveLength(
          subjectType === 'project' ? 0 : 1,
        );
      }
    },
  );

  it.each(['changes_requested', 'withdrawn'])(
    'retains %s notifications for projects',
    (action) => {
      const envelope = {
        type: 'approval_request',
        action,
        version: 1,
        actor: { type: 'user', id: 'actor' },
        data: {
          subject: { type: 'project', label: 'Project' },
          requesterId: 'requester',
          approverIds: ['approver'],
          requestId: 'request',
          note: 'Reason',
        },
      } as RuleEvaluationEnvelope;
      expect(matchRules(rules, envelope)).toHaveLength(1);
    },
  );

  it('does not notify for auto-approved requests', () => {
    const envelope = {
      type: 'approval_request',
      action: 'approved',
      version: 2,
      actor: { type: 'user', id: 'actor' },
      data: {
        subject: { type: 'task', label: 'Task' },
        requesterId: 'requester',
        auto: true,
        requestId: 'request',
      },
    } as RuleEvaluationEnvelope;
    expect(matchRules(rules, envelope)).toHaveLength(0);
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

    expect(
      renderTemplate(templates, rule.template, plan.params, envelope, 'vi'),
    ).toEqual({
      title: 'Task sắp đến hạn',
      body: 'PRJ-12 “Hoàn thiện API” còn 2 ngày đến hạn (15/12)',
    });
    const enTwoDays = renderTemplate(
      enTemplates,
      rule.template,
      plan.params,
      envelope,
      'en',
    );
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
    expect(enOneDay.body).toBe(
      'PRJ-12 “Hoàn thiện API” is due in 1 day (Dec 15)',
    );

    const samePersonEnvelope: RuleEvaluationEnvelope = {
      ...envelope,
      data: {
        ...envelope.data,
        assigneeId: 'u-manager-1',
        managerId: 'u-manager-1',
      },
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

  it('excludes human actors on user-triggered rules and keeps system due-soon and export requester recipients', async () => {
    const SELF_OR_SYSTEM_EVENTS = new Set([
      'user.status_drift_detected',
      'workflow.completed',
      'workflow.compensated',
      'workflow.compensation_incomplete',
      'task.due_soon',
      'export.completed',
      'export.failed',
    ]);
    for (const rule of rules) {
      expect(rule.excludeActor).toBe(!SELF_OR_SYSTEM_EVENTS.has(rule.event));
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

    const exportCompletedEnvelope: RuleEvaluationEnvelope = {
      type: 'export',
      action: 'completed',
      version: 1,
      actor: { type: 'user', id: 'dx-user-1' },
      data: {
        exportId: 'dx-export-1',
        type: 'projects',
        format: 'csv',
        rowCount: 3,
        fileName: 'dx-projects-20261214-1200.csv',
        requestedBy: 'dx-user-1',
      },
    };
    const [exportRule] = matchRules(rules, exportCompletedEnvelope);
    expect(exportRule).toBeDefined();
    const exportPlan = extractRuleExecutionPlan(
      exportRule,
      exportCompletedEnvelope,
    );
    const exportRecipients = await new RecipientExpander().expand({
      explicitUserIds: exportPlan.explicitUserIds,
      permissions: exportPlan.permissions,
      excludeActor: exportRule.excludeActor,
      actor: exportCompletedEnvelope.actor,
    });
    expect(exportRecipients).toEqual(['dx-user-1']);
  });

  it('carries export metadata params/link and renders localized export.completed and export.failed templates', () => {
    const enTemplates = parseTemplates(localized.en);

    const completedEnvelope: RuleEvaluationEnvelope = {
      type: 'export',
      action: 'completed',
      version: 1,
      actor: { type: 'user', id: 'dx-user-1' },
      data: {
        exportId: 'dx-export-1',
        type: 'project-tasks',
        format: 'xlsx',
        rowCount: 1,
        fileName: 'dx-project-tasks-20261214-1200.xlsx',
        requestedBy: 'dx-user-1',
      },
    };
    const [completedRule] = matchRules(rules, completedEnvelope);
    expect(completedRule).toBeDefined();
    const completedPlan = extractRuleExecutionPlan(
      completedRule,
      completedEnvelope,
    );
    expect(completedPlan.link).toEqual({ type: 'export', id: 'dx-export-1' });
    expect(completedPlan.params).toEqual({
      exportId: 'dx-export-1',
      type: 'project-tasks',
      format: 'xlsx',
      rowCount: 1,
      fileName: 'dx-project-tasks-20261214-1200.xlsx',
    });
    expect(
      renderTemplate(
        templates,
        completedRule.template,
        completedPlan.params,
        completedEnvelope,
        'vi',
      ),
    ).toEqual({
      title: 'Xuất dữ liệu hoàn tất',
      body: 'Tệp dx-project-tasks-20261214-1200.xlsx (1 dòng) đã sẵn sàng để tải xuống',
    });
    const enCompletedOne = renderTemplate(
      enTemplates,
      completedRule.template,
      completedPlan.params,
      completedEnvelope,
      'en',
    );
    expect(enCompletedOne).toEqual({
      title: 'Export ready',
      body: 'File dx-project-tasks-20261214-1200.xlsx (1 row) is ready to download',
    });
    expect(enCompletedOne.title).not.toMatch(VIETNAMESE_DIACRITICS_RE);
    expect(enCompletedOne.body).not.toMatch(VIETNAMESE_DIACRITICS_RE);
    expect(
      renderTemplate(
        enTemplates,
        completedRule.template,
        { ...completedPlan.params, rowCount: 5 },
        completedEnvelope,
        'en',
      ).body,
    ).toBe(
      'File dx-project-tasks-20261214-1200.xlsx (5 rows) is ready to download',
    );

    for (const errorCode of [
      'FORBIDDEN',
      'EXPORT_TOO_LARGE',
      'SOURCE_UNAVAILABLE',
      'EXPORT_FAILED',
    ] as const) {
      const failedEnvelope: RuleEvaluationEnvelope = {
        type: 'export',
        action: 'failed',
        version: 1,
        actor: { type: 'user', id: 'dx-user-1' },
        data: {
          exportId: 'dx-export-2',
          type: 'projects',
          format: 'csv',
          errorCode,
          requestedBy: 'dx-user-1',
        },
      };
      const [failedRule] = matchRules(rules, failedEnvelope);
      expect(failedRule).toBeDefined();
      const failedPlan = extractRuleExecutionPlan(failedRule, failedEnvelope);
      expect(failedPlan.link).toEqual({ type: 'export', id: 'dx-export-2' });
      expect(failedPlan.params).toEqual({
        exportId: 'dx-export-2',
        type: 'projects',
        format: 'csv',
        errorCode,
      });

      const viRendered = renderTemplate(
        templates,
        failedRule.template,
        failedPlan.params,
        failedEnvelope,
        'vi',
      );
      const enRendered = renderTemplate(
        enTemplates,
        failedRule.template,
        failedPlan.params,
        failedEnvelope,
        'en',
      );
      expect(viRendered.body).not.toContain(errorCode);
      expect(enRendered.body).not.toContain(errorCode);
      expect(enRendered.title).not.toMatch(VIETNAMESE_DIACRITICS_RE);
      expect(enRendered.body).not.toMatch(VIETNAMESE_DIACRITICS_RE);
    }
  });

  it.each([
    { localStatus: 'active', keycloakEnabled: false, expectedEn: 'disabled in Keycloak but active locally' },
    { localStatus: 'disabled', keycloakEnabled: true, expectedEn: 'enabled in Keycloak but disabled locally' },
    { localStatus: 'missing', keycloakEnabled: true, expectedEn: 'local status is missing while the account exists in Keycloak' },
  ])(
    'routes user.status_drift_detected to admins and renders $localStatus in both locales',
    ({ localStatus, keycloakEnabled, expectedEn }) => {
      const enTemplates = parseTemplates(localized.en);
      const envelope: RuleEvaluationEnvelope = {
        type: 'user',
        action: 'status_drift_detected',
        version: 1,
        actor: { type: 'system', id: 'w-job-scheduler' },
        data: {
          userId: 'u-drift-1',
          userLabel: 'Alex Tran',
          keycloakEnabled,
          localStatus,
          detectedAt: '2026-12-22T04:00:00.000Z',
        },
      };
      const [rule] = matchRules(rules, envelope);
      expect(rule).toBeDefined();
      const plan = extractRuleExecutionPlan(rule, envelope);
      expect(plan.explicitUserIds).toEqual([]);
      expect(plan.permissions).toEqual(['users:reset-password']);
      expect(plan.link).toEqual({ type: 'user', id: 'u-drift-1' });
      const vi = renderTemplate(templates, rule.template, plan.params, envelope, 'vi');
      const en = renderTemplate(enTemplates, rule.template, plan.params, envelope, 'en');
      expect(vi.title).toMatch(VIETNAMESE_DIACRITICS_RE);
      expect(vi.body).toMatch(VIETNAMESE_DIACRITICS_RE);
      expect(vi.body).toContain('Alex Tran');
      expect(en.title).not.toMatch(VIETNAMESE_DIACRITICS_RE);
      expect(en.body).not.toMatch(VIETNAMESE_DIACRITICS_RE);
      expect(en.body).toContain('Alex Tran');
      expect(en.body).toContain(expectedEn);
    },
  );
});
