import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../..');
const SCRIPT_PATH = resolve(REPO_ROOT, 'scripts/changed-files.cjs');
const WORKFLOW_PATH = resolve(REPO_ROOT, '.github/workflows/ci.yml');

function extractPlanScript(): string {
  const lines = readFileSync(WORKFLOW_PATH, 'utf8').split(/\r?\n/);
  const idIdx = lines.findIndex((line) => /^\s+id:\s*plan\s*$/.test(line));
  if (idIdx === -1) throw new Error('Could not find id: plan in ci.yml');
  const runIdx = lines.findIndex(
    (line, idx) => idx > idIdx && /^\s+run:\s*\|\s*$/.test(line),
  );
  if (runIdx === -1) throw new Error('Could not find plan run block in ci.yml');
  const runIndent = lines[runIdx].search(/\S/);
  const block: string[] = [];
  let minIndent = Infinity;
  for (let i = runIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      block.push('');
      continue;
    }
    const indent = line.search(/\S/);
    if (indent <= runIndent) break;
    minIndent = Math.min(minIndent, indent);
    block.push(line);
  }
  const script = block
    .map((line) => (line === '' ? '' : line.slice(minIndent)))
    .join('\n');
  if (!script.includes('GITHUB_OUTPUT') || !script.includes('PUSH_BEFORE')) {
    throw new Error('Extracted plan script is missing expected variables');
  }
  return script;
}

function parseGithubOutput(outputPath: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const line of readFileSync(outputPath, 'utf8').split(/\r?\n/)) {
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    parsed[line.slice(0, eqIdx)] = line.slice(eqIdx + 1);
  }
  return parsed;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function configureGitIdentity(repoDir: string): void {
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
}

describe('changed-files script and Nx affected coverage', () => {
  it('detects staged, unstaged, untracked, and committed changes inside submodules and parent while ignoring gitignored files', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bt6p-changed-files-'));
    try {
      const subBare = join(tmp, 'sub.git');
      const subWork = join(tmp, 'sub-init');
      const parentBare = join(tmp, 'parent.git');
      const parentWork = join(tmp, 'workspace');

      execFileSync('git', ['init', '--bare', '-b', 'main', subBare], {
        stdio: 'ignore',
      });
      execFileSync('git', ['init', '-b', 'main', subWork], { stdio: 'ignore' });
      configureGitIdentity(subWork);
      writeFileSync(join(subWork, '.gitignore'), '*.log\n');
      writeFileSync(join(subWork, 'tracked.txt'), 'v1\n');
      git(subWork, ['add', '.gitignore', 'tracked.txt']);
      git(subWork, ['commit', '-m', 'init sub']);
      git(subWork, ['remote', 'add', 'origin', subBare]);
      git(subWork, ['push', '-u', 'origin', 'main']);

      execFileSync('git', ['init', '--bare', '-b', 'main', parentBare], {
        stdio: 'ignore',
      });
      execFileSync('git', ['init', '-b', 'main', parentWork], {
        stdio: 'ignore',
      });
      configureGitIdentity(parentWork);
      writeFileSync(join(parentWork, 'parent-edit.txt'), 'p1\n');
      git(parentWork, ['add', 'parent-edit.txt']);
      git(parentWork, ['commit', '-m', 'init parent']);
      execFileSync(
        'git',
        [
          '-C',
          parentWork,
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          subBare,
          'apps/sub-a',
        ],
        { stdio: 'ignore' },
      );
      git(parentWork, ['commit', '-m', 'add sub-a']);
      git(parentWork, ['remote', 'add', 'origin', parentBare]);
      git(parentWork, ['push', '-u', 'origin', 'main']);

      // Clean workspace reports no changed files.
      expect(
        execFileSync('node', [SCRIPT_PATH, '--root', parentWork], {
          encoding: 'utf8',
        }).trim(),
      ).toBe('');
      expect(
        execFileSync('node', [SCRIPT_PATH, '--csv', '--root', parentWork], {
          encoding: 'utf8',
        }).trim(),
      ).toBe('');

      // Make changes only inside the submodule: unstaged edit, staged new, untracked, and gitignored.
      const subDir = join(parentWork, 'apps/sub-a');
      configureGitIdentity(subDir);
      writeFileSync(join(subDir, 'tracked.txt'), 'v2\n');
      writeFileSync(join(subDir, 'staged.txt'), 'staged\n');
      git(subDir, ['add', 'staged.txt']);
      writeFileSync(join(subDir, 'untracked.txt'), 'untracked\n');
      writeFileSync(join(subDir, 'ignored.log'), 'ignore me\n');

      const subOnlyOut = execFileSync(
        'node',
        [SCRIPT_PATH, '--root', parentWork],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(subOnlyOut).toEqual([
        'apps/sub-a/staged.txt',
        'apps/sub-a/tracked.txt',
        'apps/sub-a/untracked.txt',
      ]);

      const subOnlyCsv = execFileSync(
        'node',
        [SCRIPT_PATH, '--csv', '--root', parentWork],
        { encoding: 'utf8' },
      ).trim();
      expect(subOnlyCsv).toBe(
        'apps/sub-a/staged.txt,apps/sub-a/tracked.txt,apps/sub-a/untracked.txt',
      );

      // Add a commit ahead of origin/main in the submodule + parent edits/untracked files.
      mkdirSync(join(subDir, 'nested'), { recursive: true });
      writeFileSync(join(subDir, 'nested/committed.txt'), 'committed\n');
      git(subDir, ['add', 'nested/committed.txt']);
      git(subDir, ['commit', '-m', 'sub local commit']);

      writeFileSync(join(parentWork, 'parent-edit.txt'), 'p2\n');
      writeFileSync(join(parentWork, 'parent-new.txt'), 'new\n');

      const combinedOut = execFileSync(
        'node',
        [SCRIPT_PATH, '--root', parentWork],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(combinedOut).toEqual([
        'apps/sub-a/nested/committed.txt',
        'apps/sub-a/staged.txt',
        'apps/sub-a/tracked.txt',
        'apps/sub-a/untracked.txt',
        'parent-edit.txt',
        'parent-new.txt',
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('selects w-resource-management and all E2E projects depending on it when only apps/w-resource-management changes', () => {
    const raw = execFileSync(
      'npx',
      [
        'nx',
        'show',
        'projects',
        '--affected',
        '--files=apps/w-resource-management/src/main.ts',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const out = JSON.parse(raw.trim()) as string[];

    expect(Array.isArray(out)).toBe(true);
    expect(out).toEqual(
      expect.arrayContaining([
        'w-resource-management',
        'activity-log-e2e',
        'approval-e2e',
        'notification-e2e',
        'resource-e2e',
      ]),
    );
    expect(out).not.toContain('identity-e2e');
  });

  it('diffs pure commit ranges with --base and --head, expanding modified and added gitlinks and ignoring working-tree edits', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'g2-1b-range-'));
    try {
      const multiBare = join(tmp, 'multi.git');
      const multiWork = join(tmp, 'multi-init');
      const addedBare = join(tmp, 'added.git');
      const addedWork = join(tmp, 'added-init');
      const parentBare = join(tmp, 'parent.git');
      const parentWork = join(tmp, 'workspace');

      const initBareAndWork = (bare: string, work: string) => {
        execFileSync('git', ['init', '--bare', '-b', 'main', bare], {
          stdio: 'ignore',
        });
        execFileSync('git', ['init', '-b', 'main', work], { stdio: 'ignore' });
        configureGitIdentity(work);
      };

      initBareAndWork(multiBare, multiWork);
      mkdirSync(join(multiWork, 'libs/a'), { recursive: true });
      mkdirSync(join(multiWork, 'libs/b'), { recursive: true });
      writeFileSync(join(multiWork, 'libs/a/index.ts'), 'export const a = 1;\n');
      writeFileSync(join(multiWork, 'libs/b/index.ts'), 'export const b = 1;\n');
      git(multiWork, ['add', '.']);
      git(multiWork, ['commit', '-m', 'init multi']);
      git(multiWork, ['remote', 'add', 'origin', multiBare]);
      git(multiWork, ['push', '-u', 'origin', 'main']);

      initBareAndWork(addedBare, addedWork);
      writeFileSync(join(addedWork, 'src.ts'), 'export const added = 1;\n');
      writeFileSync(join(addedWork, 'pkg.json'), '{}\n');
      git(addedWork, ['add', '.']);
      git(addedWork, ['commit', '-m', 'init added']);
      git(addedWork, ['remote', 'add', 'origin', addedBare]);
      git(addedWork, ['push', '-u', 'origin', 'main']);

      initBareAndWork(parentBare, parentWork);
      writeFileSync(join(parentWork, 'README.md'), 'init\n');
      git(parentWork, ['add', 'README.md']);
      git(parentWork, ['commit', '-m', 'init parent']);
      execFileSync(
        'git',
        [
          '-C',
          parentWork,
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          multiBare,
          'apps/multi',
        ],
        { stdio: 'ignore' },
      );
      git(parentWork, ['commit', '-m', 'add multi']);
      const baseSha = git(parentWork, ['rev-parse', 'HEAD']);

      // Parent-only commit; also leave dirty working-tree files that --head must ignore.
      writeFileSync(join(parentWork, 'README.md'), 'updated\n');
      git(parentWork, ['add', 'README.md']);
      git(parentWork, ['commit', '-m', 'parent docs']);
      const parentOnlySha = git(parentWork, ['rev-parse', 'HEAD']);
      writeFileSync(join(parentWork, 'dirty.txt'), 'ignore in range mode\n');
      writeFileSync(join(parentWork, 'apps/multi/libs/b/dirty.ts'), 'ignore\n');

      const parentOnlyOut = execFileSync(
        'node',
        [
          SCRIPT_PATH,
          '--root',
          parentWork,
          '--base',
          baseSha,
          '--head',
          parentOnlySha,
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(parentOnlyOut).toEqual(['README.md']);

      // Clean up temporary dirty files before recording submodule commits.
      rmSync(join(parentWork, 'dirty.txt'));
      rmSync(join(parentWork, 'apps/multi/libs/b/dirty.ts'));

      // Bump only libs/a inside the multi-project submodule.
      const multiSubDir = join(parentWork, 'apps/multi');
      configureGitIdentity(multiSubDir);
      writeFileSync(
        join(multiSubDir, 'libs/a/index.ts'),
        'export const a = 2;\n',
      );
      git(multiSubDir, ['add', 'libs/a/index.ts']);
      git(multiSubDir, ['commit', '-m', 'update lib a']);
      git(parentWork, ['add', 'apps/multi']);
      git(parentWork, ['commit', '-m', 'bump multi']);
      const bumpSha = git(parentWork, ['rev-parse', 'HEAD']);

      const bumpOut = execFileSync(
        'node',
        [
          SCRIPT_PATH,
          '--root',
          parentWork,
          '--base',
          parentOnlySha,
          '--head',
          bumpSha,
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(bumpOut).toEqual(['apps/multi/libs/a/index.ts']);

      // Add a new submodule and expand its tracked files.
      execFileSync(
        'git',
        [
          '-C',
          parentWork,
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          addedBare,
          'apps/added',
        ],
        { stdio: 'ignore' },
      );
      git(parentWork, ['commit', '-m', 'add apps/added']);
      const addedSha = git(parentWork, ['rev-parse', 'HEAD']);

      const addedOut = execFileSync(
        'node',
        [
          SCRIPT_PATH,
          '--root',
          parentWork,
          '--base',
          bumpSha,
          '--head',
          addedSha,
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(addedOut).toEqual([
        '.gitmodules',
        'apps/added/pkg.json',
        'apps/added/src.ts',
      ]);

      // Delete the added submodule and emit its path.
      git(parentWork, ['rm', '-f', 'apps/added']);
      git(parentWork, ['commit', '-m', 'remove apps/added']);
      const removedSha = git(parentWork, ['rev-parse', 'HEAD']);

      const removedOut = execFileSync(
        'node',
        [
          SCRIPT_PATH,
          '--root',
          parentWork,
          '--base',
          addedSha,
          '--head',
          removedSha,
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(removedOut).toEqual(['.gitmodules', 'apps/added']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles diverged PR branches, synthetic PR merge commits, and explicit parent --base without --head', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'g2-1b-pr-'));
    try {
      const subBare = join(tmp, 'sub.git');
      const subWork = join(tmp, 'sub-init');
      const parentBare = join(tmp, 'parent.git');
      const parentWork = join(tmp, 'workspace');

      execFileSync('git', ['init', '--bare', '-b', 'main', subBare], {
        stdio: 'ignore',
      });
      execFileSync('git', ['init', '-b', 'main', subWork], { stdio: 'ignore' });
      configureGitIdentity(subWork);
      mkdirSync(join(subWork, 'libs/x'), { recursive: true });
      mkdirSync(join(subWork, 'libs/y'), { recursive: true });
      writeFileSync(join(subWork, 'libs/x/index.ts'), 'export const x = 1;\n');
      writeFileSync(join(subWork, 'libs/y/index.ts'), 'export const y = 1;\n');
      git(subWork, ['add', '.']);
      git(subWork, ['commit', '-m', 'init sub']);
      git(subWork, ['remote', 'add', 'origin', subBare]);
      git(subWork, ['push', '-u', 'origin', 'main']);

      execFileSync('git', ['init', '--bare', '-b', 'main', parentBare], {
        stdio: 'ignore',
      });
      execFileSync('git', ['init', '-b', 'main', parentWork], {
        stdio: 'ignore',
      });
      configureGitIdentity(parentWork);
      writeFileSync(join(parentWork, 'parent.txt'), 'v1\n');
      git(parentWork, ['add', 'parent.txt']);
      git(parentWork, ['commit', '-m', 'init parent']);
      execFileSync(
        'git',
        [
          '-C',
          parentWork,
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          subBare,
          'apps/sub',
        ],
        { stdio: 'ignore' },
      );
      git(parentWork, ['commit', '-m', 'add sub']);
      git(parentWork, ['remote', 'add', 'origin', parentBare]);
      git(parentWork, ['push', '-u', 'origin', 'main']);
      const forkSha = git(parentWork, ['rev-parse', 'HEAD']);

      // Branch PR changes parent + submodule libs/x.
      git(parentWork, ['checkout', '-b', 'pr-branch']);
      const subDir = join(parentWork, 'apps/sub');
      configureGitIdentity(subDir);
      writeFileSync(join(subDir, 'libs/x/index.ts'), 'export const x = 2;\n');
      git(subDir, ['add', 'libs/x/index.ts']);
      git(subDir, ['commit', '-m', 'pr change x']);
      writeFileSync(join(parentWork, 'pr-file.txt'), 'from pr\n');
      git(parentWork, ['add', 'apps/sub', 'pr-file.txt']);
      git(parentWork, ['commit', '-m', 'pr commit']);

      // Advance main with an unrelated commit.
      git(parentWork, ['checkout', 'main']);
      writeFileSync(join(parentWork, 'main-only.txt'), 'concurrent main\n');
      git(parentWork, ['add', 'main-only.txt']);
      git(parentWork, ['commit', '-m', 'main advance']);

      // Diverged PR branch against main uses merge-base and excludes main-only.txt.
      const divergedOut = execFileSync(
        'node',
        [
          SCRIPT_PATH,
          '--root',
          parentWork,
          '--base',
          'main',
          '--head',
          'pr-branch',
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(divergedOut).toEqual(['apps/sub/libs/x/index.ts', 'pr-file.txt']);

      // Synthetic 2-parent merge commit (mirroring GitHub Actions refs/pull/<n>/merge).
      git(parentWork, ['checkout', '-b', 'pr-merge', 'main']);
      execFileSync(
        'git',
        [
          '-C',
          parentWork,
          '-c',
          'protocol.file.allow=always',
          'merge',
          '--no-ff',
          '-m',
          'Merge pr-branch into main',
          'pr-branch',
        ],
        { stdio: 'ignore' },
      );
      const mergeOut = execFileSync(
        'node',
        [
          SCRIPT_PATH,
          '--root',
          parentWork,
          '--base',
          'HEAD^1',
          '--head',
          'HEAD',
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(mergeOut).toEqual(['apps/sub/libs/x/index.ts', 'pr-file.txt']);

      // Explicit parent-only --base without --head must not throw in submodules
      // and must detect both committed gitlink bumps and uncommitted submodule edits.
      execFileSync(
        'git',
        [
          '-C',
          parentWork,
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'update',
          '--init',
        ],
        { stdio: 'ignore' },
      );
      writeFileSync(join(subDir, 'libs/y/index.ts'), 'export const y = 2;\n');
      const explicitBaseOut = execFileSync(
        'node',
        [SCRIPT_PATH, '--root', parentWork, '--base', forkSha],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(explicitBaseOut).toEqual([
        'apps/sub/libs/x/index.ts',
        'apps/sub/libs/y/index.ts',
        'main-only.txt',
        'pr-file.txt',
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('diffs exact before and after trees for rewritten pushes in parent and submodule while preserving merge-base for PRs', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'g2-1b-force-push-'));
    try {
      const subBare = join(tmp, 'sub.git');
      const subWork = join(tmp, 'sub-init');
      const parentWork = join(tmp, 'workspace');

      execFileSync('git', ['init', '--bare', '-b', 'main', subBare], {
        stdio: 'ignore',
      });
      execFileSync('git', ['init', '-b', 'main', subWork], { stdio: 'ignore' });
      configureGitIdentity(subWork);
      mkdirSync(join(subWork, 'libs/shared'), { recursive: true });
      writeFileSync(
        join(subWork, 'libs/shared/index.ts'),
        'export const shared = 1;\n',
      );
      git(subWork, ['add', '.']);
      git(subWork, ['commit', '-m', 'S0 shared']);
      git(subWork, ['remote', 'add', 'origin', subBare]);
      git(subWork, ['push', '-u', 'origin', 'main']);

      execFileSync('git', ['init', '-b', 'main', parentWork], {
        stdio: 'ignore',
      });
      configureGitIdentity(parentWork);
      writeFileSync(join(parentWork, 'README.md'), 'init\n');
      git(parentWork, ['add', 'README.md']);
      git(parentWork, ['commit', '-m', 'init parent']);
      execFileSync(
        'git',
        [
          '-C',
          parentWork,
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          subBare,
          'apps/sub',
        ],
        { stdio: 'ignore' },
      );
      git(parentWork, ['commit', '-m', 'M0 add sub']);
      const m0 = git(parentWork, ['rev-parse', 'HEAD']);
      const subDir = join(parentWork, 'apps/sub');
      configureGitIdentity(subDir);
      const s0 = git(subDir, ['rev-parse', 'HEAD']);

      // Old tip (M1 / S1): adds parent-removed.ts and submodule libs/removed/index.ts.
      git(parentWork, ['checkout', '-b', 'old-tip', m0]);
      git(subDir, ['checkout', '-b', 'old-tip', s0]);
      mkdirSync(join(subDir, 'libs/removed'), { recursive: true });
      writeFileSync(
        join(subDir, 'libs/removed/index.ts'),
        'export const removed = 1;\n',
      );
      git(subDir, ['add', 'libs/removed/index.ts']);
      git(subDir, ['commit', '-m', 'S1 removed lib']);
      writeFileSync(join(parentWork, 'parent-removed.ts'), 'export {};\n');
      git(parentWork, ['add', 'apps/sub', 'parent-removed.ts']);
      git(parentWork, ['commit', '-m', 'M1 old tip']);
      const m1 = git(parentWork, ['rev-parse', 'HEAD']);

      // Rewritten tip (M2 / S2) branched from M0 / S0 so M1 is not an ancestor of M2.
      git(parentWork, ['checkout', '-b', 'new-tip', m0]);
      git(subDir, ['checkout', '-b', 'new-tip', s0]);
      mkdirSync(join(subDir, 'libs/kept'), { recursive: true });
      writeFileSync(
        join(subDir, 'libs/kept/index.ts'),
        'export const kept = 1;\n',
      );
      git(subDir, ['add', 'libs/kept/index.ts']);
      git(subDir, ['commit', '-m', 'S2 kept lib']);
      writeFileSync(join(parentWork, 'parent-kept.ts'), 'export {};\n');
      git(parentWork, ['add', 'apps/sub', 'parent-kept.ts']);
      git(parentWork, ['commit', '-m', 'M2 rewritten tip']);
      const m2 = git(parentWork, ['rev-parse', 'HEAD']);

      // Exact push diff includes files removed relative to M1 in both parent and submodule.
      const exactOut = execFileSync(
        'node',
        [
          SCRIPT_PATH,
          '--root',
          parentWork,
          '--base',
          m1,
          '--head',
          m2,
          '--exact-base',
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(exactOut).toEqual([
        'apps/sub/libs/kept/index.ts',
        'apps/sub/libs/removed/index.ts',
        'parent-kept.ts',
        'parent-removed.ts',
      ]);

      // Backward force-push (M1 -> M0) still reports removed files.
      const backwardOut = execFileSync(
        'node',
        [
          SCRIPT_PATH,
          '--root',
          parentWork,
          '--base',
          m1,
          '--head',
          m0,
          '--exact-base',
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(backwardOut).toEqual([
        'apps/sub/libs/removed/index.ts',
        'parent-removed.ts',
      ]);

      // Without --exact-base (PR merge-base semantics), removed files on M1 are excluded.
      const prMergeBaseOut = execFileSync(
        'node',
        [SCRIPT_PATH, '--root', parentWork, '--base', m1, '--head', m2],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      expect(prMergeBaseOut).toEqual([
        'apps/sub/libs/kept/index.ts',
        'parent-kept.ts',
      ]);

      // Unavailable base SHA with --exact-base must fail loudly instead of returning empty.
      expect(() =>
        execFileSync(
          'node',
          [
            SCRIPT_PATH,
            '--root',
            parentWork,
            '--base',
            'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
            '--head',
            m2,
            '--exact-base',
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      ).toThrow();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CI plan step falls back to run_all on missing/zero push before SHA, uses --exact-base on push, and keeps merge-base on PR', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'g2-1b-ci-plan-'));
    try {
      const planScript = extractPlanScript();
      const subBare = join(tmp, 'sub.git');
      const subWork = join(tmp, 'sub-init');
      const parentWork = join(tmp, 'workspace');
      const stubBin = join(tmp, 'bin');
      const recordedFiles = join(tmp, 'recorded-files.txt');
      const outputFile = join(tmp, 'github-output.txt');

      mkdirSync(stubBin, { recursive: true });
      const npxStub = join(stubBin, 'npx');
      writeFileSync(
        npxStub,
        [
          '#!/usr/bin/env bash',
          'for arg in "$@"; do',
          '  if [[ "$arg" == --files=* ]]; then',
          `    printf '%s\\n' "\${arg#--files=}" > "${recordedFiles}"`,
          '  fi',
          'done',
          'echo "stub-project"',
          '',
        ].join('\n'),
      );
      chmodSync(npxStub, 0o755);

      execFileSync('git', ['init', '--bare', '-b', 'main', subBare], {
        stdio: 'ignore',
      });
      execFileSync('git', ['init', '-b', 'main', subWork], { stdio: 'ignore' });
      configureGitIdentity(subWork);
      mkdirSync(join(subWork, 'libs/shared'), { recursive: true });
      writeFileSync(
        join(subWork, 'libs/shared/index.ts'),
        'export const shared = 1;\n',
      );
      git(subWork, ['add', '.']);
      git(subWork, ['commit', '-m', 'S0']);
      git(subWork, ['remote', 'add', 'origin', subBare]);
      git(subWork, ['push', '-u', 'origin', 'main']);

      execFileSync('git', ['init', '-b', 'main', parentWork], {
        stdio: 'ignore',
      });
      configureGitIdentity(parentWork);
      writeFileSync(join(parentWork, 'README.md'), 'init\n');
      git(parentWork, ['add', 'README.md']);
      git(parentWork, ['commit', '-m', 'init']);
      execFileSync(
        'git',
        [
          '-C',
          parentWork,
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          subBare,
          'apps/sub',
        ],
        { stdio: 'ignore' },
      );
      git(parentWork, ['commit', '-m', 'M0']);
      const m0 = git(parentWork, ['rev-parse', 'HEAD']);
      const subDir = join(parentWork, 'apps/sub');
      configureGitIdentity(subDir);
      const s0 = git(subDir, ['rev-parse', 'HEAD']);

      git(parentWork, ['checkout', '-b', 'old-tip', m0]);
      git(subDir, ['checkout', '-b', 'old-tip', s0]);
      mkdirSync(join(subDir, 'libs/removed'), { recursive: true });
      writeFileSync(
        join(subDir, 'libs/removed/index.ts'),
        'export const removed = 1;\n',
      );
      git(subDir, ['add', 'libs/removed/index.ts']);
      git(subDir, ['commit', '-m', 'S1']);
      writeFileSync(join(parentWork, 'parent-removed.ts'), 'export {};\n');
      git(parentWork, ['add', 'apps/sub', 'parent-removed.ts']);
      git(parentWork, ['commit', '-m', 'M1']);
      const m1 = git(parentWork, ['rev-parse', 'HEAD']);

      git(parentWork, ['checkout', '-b', 'new-tip', m0]);
      git(subDir, ['checkout', '-b', 'new-tip', s0]);
      mkdirSync(join(subDir, 'libs/kept'), { recursive: true });
      writeFileSync(
        join(subDir, 'libs/kept/index.ts'),
        'export const kept = 1;\n',
      );
      git(subDir, ['add', 'libs/kept/index.ts']);
      git(subDir, ['commit', '-m', 'S2']);
      writeFileSync(join(parentWork, 'parent-kept.ts'), 'export {};\n');
      git(parentWork, ['add', 'apps/sub', 'parent-kept.ts']);
      git(parentWork, ['commit', '-m', 'M2']);

      mkdirSync(join(parentWork, 'scripts'), { recursive: true });
      copyFileSync(SCRIPT_PATH, join(parentWork, 'scripts/changed-files.cjs'));

      const runPlan = (envOverrides: Record<string, string>) => {
        writeFileSync(outputFile, '');
        writeFileSync(recordedFiles, '');
        execFileSync('bash', ['-c', planScript], {
          cwd: parentWork,
          env: {
            ...process.env,
            PATH: `${stubBin}:${process.env.PATH ?? ''}`,
            GITHUB_OUTPUT: outputFile,
            PR_BASE_SHA: '',
            PUSH_BEFORE: '',
            ...envOverrides,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return {
          outputs: parseGithubOutput(outputFile),
          files: readFileSync(recordedFiles, 'utf8').trim(),
        };
      };

      // Force-push where before SHA is missing falls back to running everything.
      const missingBefore = runPlan({
        EVENT_NAME: 'push',
        PUSH_BEFORE: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      });
      expect(missingBefore.outputs).toMatchObject({
        run_all: 'true',
        exact_base: 'true',
        has_checks: 'true',
        has_integration: 'true',
        has_e2e: 'true',
      });

      // All-zero before SHA also falls back to running everything.
      const zeroBefore = runPlan({
        EVENT_NAME: 'push',
        PUSH_BEFORE: '0000000000000000000000000000000000000000',
      });
      expect(zeroBefore.outputs).toMatchObject({
        run_all: 'true',
        exact_base: 'true',
        has_checks: 'true',
        has_integration: 'true',
        has_e2e: 'true',
      });

      // Reachable rewritten push uses --exact-base and includes removed files.
      const rewrittenPush = runPlan({
        EVENT_NAME: 'push',
        PUSH_BEFORE: m1,
      });
      expect(rewrittenPush.outputs).toMatchObject({
        run_all: 'false',
        exact_base: 'true',
        has_checks: 'true',
        has_integration: 'true',
        has_e2e: 'true',
      });
      expect(rewrittenPush.files.split(',')).toEqual([
        'apps/sub/libs/kept/index.ts',
        'apps/sub/libs/removed/index.ts',
        'parent-kept.ts',
        'parent-removed.ts',
      ]);

      // Diverged PR keeps merge-base semantics and excludes removed files from M1.
      const divergedPr = runPlan({
        EVENT_NAME: 'pull_request',
        PR_BASE_SHA: m1,
      });
      expect(divergedPr.outputs).toMatchObject({
        run_all: 'false',
        exact_base: 'false',
        has_checks: 'true',
        has_integration: 'true',
        has_e2e: 'true',
      });
      expect(divergedPr.files.split(',')).toEqual([
        'apps/sub/libs/kept/index.ts',
        'parent-kept.ts',
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
