'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_BASE_REF = 'origin/main';

function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

function parseCliArgs(argv) {
  let csv = false;
  let baseRef = DEFAULT_BASE_REF;
  let baseExplicit = false;
  let rootDir = path.resolve(__dirname, '..');
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--csv') {
      csv = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--base') {
      const value = argv[i + 1];
      if (!value) throw new Error('--base requires a value');
      baseRef = value;
      baseExplicit = true;
      i += 1;
    } else if (arg.startsWith('--base=')) {
      const value = arg.slice('--base='.length);
      if (!value) throw new Error('--base requires a value');
      baseRef = value;
      baseExplicit = true;
    } else if (arg === '--root') {
      const value = argv[i + 1];
      if (!value) throw new Error('--root requires a value');
      rootDir = path.resolve(value);
      i += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) throw new Error('--root requires a value');
      rootDir = path.resolve(value);
    } else {
      throw new Error(`Unknown argument "${arg}"`);
    }
  }

  return { csv, baseRef, baseExplicit, rootDir, help };
}

function runGit(repoDir, args, allowFailure = false) {
  try {
    return execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (allowFailure) return null;
    const stderr =
      error && error.stderr ? String(error.stderr).trim() : String(error);
    throw new Error(`git -C ${repoDir} ${args.join(' ')} failed: ${stderr}`);
  }
}

function runGitZ(repoDir, args) {
  const out = runGit(repoDir, args, false);
  if (!out) return [];
  return out
    .split('\0')
    .filter((entry) => entry.length > 0)
    .map(toPosix);
}

function hasCommit(repoDir, ref) {
  const out = runGit(
    repoDir,
    ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
    true,
  );
  return out !== null && out.trim().length > 0;
}

function resolveCompareBase(repoDir, baseRef, baseExplicit) {
  if (hasCommit(repoDir, baseRef)) {
    const mergeBase = runGit(repoDir, ['merge-base', baseRef, 'HEAD'], true);
    if (mergeBase && mergeBase.trim().length > 0) {
      return mergeBase.trim();
    }
    return baseRef;
  }
  if (baseExplicit) {
    throw new Error(`Base ref "${baseRef}" not found in ${repoDir}`);
  }
  if (hasCommit(repoDir, 'HEAD')) {
    return 'HEAD';
  }
  return null;
}

function listSubmodulePaths(repoDir, prefix = '') {
  const gitmodulesPath = path.join(repoDir, '.gitmodules');
  if (!fs.existsSync(gitmodulesPath)) {
    return [];
  }

  const raw = runGit(
    repoDir,
    ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'],
    true,
  );
  if (!raw) {
    return [];
  }

  const results = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sepIdx = trimmed.search(/\s/);
    if (sepIdx === -1) continue;
    const subPath = toPosix(trimmed.slice(sepIdx + 1).trim()).replace(
      /\/+$/,
      '',
    );
    if (!subPath) continue;
    const relPath = prefix ? `${prefix}/${subPath}` : subPath;
    const absDir = path.join(repoDir, subPath);
    results.push({ relPath, absDir });

    if (fs.existsSync(path.join(absDir, '.git'))) {
      results.push(...listSubmodulePaths(absDir, relPath));
    }
  }

  return results;
}

function collectRepoChangedFiles(repoDir, baseRef, baseExplicit) {
  const changed = new Set();
  const compareBase = resolveCompareBase(repoDir, baseRef, baseExplicit);

  if (compareBase) {
    for (const file of runGitZ(repoDir, [
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      compareBase,
    ])) {
      changed.add(file);
    }
    for (const file of runGitZ(repoDir, [
      'diff',
      '--name-only',
      '--no-renames',
      '--cached',
      '-z',
      compareBase,
    ])) {
      changed.add(file);
    }
  } else {
    for (const file of runGitZ(repoDir, [
      'diff',
      '--name-only',
      '--no-renames',
      '--cached',
      '-z',
    ])) {
      changed.add(file);
    }
  }

  for (const file of runGitZ(repoDir, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ])) {
    changed.add(file);
  }

  return [...changed].sort();
}

function collectWorkspaceChangedFiles(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? path.resolve(__dirname, '..'));
  const baseRef = options.baseRef ?? DEFAULT_BASE_REF;
  const baseExplicit = Boolean(options.baseExplicit);

  const submodules = listSubmodulePaths(rootDir);
  const submoduleSet = new Set(submodules.map((sub) => sub.relPath));
  const submodulesWithFiles = new Set();
  const subRepoFiles = [];

  for (const sub of submodules) {
    if (!fs.existsSync(path.join(sub.absDir, '.git'))) {
      continue;
    }
    const files = collectRepoChangedFiles(sub.absDir, baseRef, baseExplicit);
    if (files.length > 0) {
      submodulesWithFiles.add(sub.relPath);
      for (const file of files) {
        subRepoFiles.push(`${sub.relPath}/${file}`);
      }
    }
  }

  const allFiles = new Set();
  for (const file of collectRepoChangedFiles(rootDir, baseRef, baseExplicit)) {
    if (submoduleSet.has(file) && submodulesWithFiles.has(file)) {
      continue;
    }
    allFiles.add(file);
  }
  for (const file of subRepoFiles) {
    if (submoduleSet.has(file) && submodulesWithFiles.has(file)) {
      continue;
    }
    allFiles.add(file);
  }

  return [...allFiles].sort();
}

function formatUsage() {
  return [
    'Usage: node scripts/changed-files.cjs [--csv] [--base <ref>] [--root <dir>] [--help]',
    '',
    'Prints workspace-relative paths of changed files (committed vs origin/main,',
    'staged, unstaged, and untracked) across the parent repo and all submodules.',
  ].join('\n');
}

if (require.main === module) {
  try {
    const { csv, baseRef, baseExplicit, rootDir, help } = parseCliArgs(
      process.argv.slice(2),
    );
    if (help) {
      console.log(formatUsage());
    } else {
      const files = collectWorkspaceChangedFiles({
        rootDir,
        baseRef,
        baseExplicit,
      });
      if (files.length > 0) {
        console.log(csv ? files.join(',') : files.join('\n'));
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_BASE_REF,
  collectRepoChangedFiles,
  collectWorkspaceChangedFiles,
  listSubmodulePaths,
  parseCliArgs,
  resolveCompareBase,
};
