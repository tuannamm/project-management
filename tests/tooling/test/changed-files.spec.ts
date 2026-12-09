import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../..');
const SCRIPT_PATH = resolve(REPO_ROOT, 'scripts/changed-files.cjs');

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
});
