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
  let headRef = null;
  let exactBase = false;
  let rootDir = path.resolve(__dirname, '..');
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--csv') {
      csv = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--exact-base') {
      exactBase = true;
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
    } else if (arg === '--head') {
      const value = argv[i + 1];
      if (!value) throw new Error('--head requires a value');
      headRef = value;
      i += 1;
    } else if (arg.startsWith('--head=')) {
      const value = arg.slice('--head='.length);
      if (!value) throw new Error('--head requires a value');
      headRef = value;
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

  return { csv, baseRef, baseExplicit, headRef, exactBase, rootDir, help };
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

function resolveCommit(repoDir, ref) {
  const out = runGit(
    repoDir,
    ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
    true,
  );
  return out !== null && out.trim().length > 0 ? out.trim() : null;
}

function hasCommit(repoDir, ref) {
  return resolveCommit(repoDir, ref) !== null;
}

function getTreeEntrySha(repoDir, commitRef, relPath) {
  const out = runGit(
    repoDir,
    ['rev-parse', '--verify', '--quiet', `${commitRef}:${relPath}`],
    true,
  );
  return out !== null && out.trim().length > 0 ? out.trim() : null;
}

function listTreeFiles(repoDir, commitRef) {
  if (commitRef && hasCommit(repoDir, commitRef)) {
    return runGitZ(repoDir, ['ls-tree', '-r', '--name-only', '-z', commitRef]);
  }
  return runGitZ(repoDir, ['ls-files', '-z']);
}

function parseRawDiffEntries(repoDir, fromCommit, toCommit) {
  const out = runGit(
    repoDir,
    ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', fromCommit, toCommit],
    false,
  );
  if (!out) return [];
  const tokens = out.split('\0');
  const entries = [];
  for (let i = 0; i + 1 < tokens.length && tokens[i].startsWith(':'); i += 2) {
    const [oldMode, newMode, oldSha, newSha, status] = tokens[i]
      .slice(1)
      .split(' ');
    const filePath = toPosix(tokens[i + 1]);
    if (!filePath) continue;
    entries.push({ oldMode, newMode, oldSha, newSha, status, filePath });
  }
  return entries;
}

function collectRangeChangedFiles(repoDir, fromCommit, toCommit, prefix = '') {
  const changed = new Set();

  for (const entry of parseRawDiffEntries(repoDir, fromCommit, toCommit)) {
    const relPath = prefix ? `${prefix}/${entry.filePath}` : entry.filePath;
    const oldIsGitlink = entry.oldMode === '160000';
    const newIsGitlink = entry.newMode === '160000';

    if (!oldIsGitlink && !newIsGitlink) {
      changed.add(relPath);
      continue;
    }

    if (oldIsGitlink && !newIsGitlink) {
      changed.add(relPath);
      continue;
    }

    const subDir = path.join(repoDir, entry.filePath);
    if (!fs.existsSync(path.join(subDir, '.git'))) {
      changed.add(relPath);
      continue;
    }

    if (oldIsGitlink && newIsGitlink) {
      if (hasCommit(subDir, entry.oldSha) && hasCommit(subDir, entry.newSha)) {
        const nested = collectRangeChangedFiles(
          subDir,
          entry.oldSha,
          entry.newSha,
          relPath,
        );
        if (nested.length > 0) {
          for (const file of nested) changed.add(file);
        } else {
          changed.add(relPath);
        }
      } else {
        const treeFiles = listTreeFiles(
          subDir,
          hasCommit(subDir, entry.newSha) ? entry.newSha : null,
        );
        if (treeFiles.length > 0) {
          for (const file of treeFiles) changed.add(`${relPath}/${file}`);
        } else {
          changed.add(relPath);
        }
      }
      continue;
    }

    // Added gitlink (000000 -> 160000).
    const treeFiles = listTreeFiles(
      subDir,
      hasCommit(subDir, entry.newSha) ? entry.newSha : null,
    );
    if (treeFiles.length > 0) {
      for (const file of treeFiles) changed.add(`${relPath}/${file}`);
    } else {
      changed.add(relPath);
    }
  }

  return [...changed].sort();
}

function resolveCompareBase(
  repoDir,
  baseRef,
  baseExplicit,
  headRef = 'HEAD',
  exactBase = false,
) {
  const baseCommit = resolveCommit(repoDir, baseRef);
  if (baseCommit) {
    if (exactBase) {
      return baseCommit;
    }
    const mergeBase = runGit(repoDir, ['merge-base', baseCommit, headRef], true);
    if (mergeBase && mergeBase.trim().length > 0) {
      return mergeBase.trim();
    }
    return baseCommit;
  }
  if (baseExplicit || exactBase) {
    throw new Error(`Base ref "${baseRef}" not found in ${repoDir}`);
  }
  if (hasCommit(repoDir, headRef)) {
    return headRef;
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

function collectRepoChangedFiles(
  repoDir,
  baseRef,
  baseExplicit,
  exactBase = false,
) {
  const changed = new Set();
  const compareBase = resolveCompareBase(
    repoDir,
    baseRef,
    baseExplicit,
    'HEAD',
    exactBase,
  );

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
  const headRef = options.headRef ?? null;
  const exactBase = Boolean(options.exactBase);

  if (headRef) {
    const headCommit = resolveCommit(rootDir, headRef);
    if (!headCommit) {
      throw new Error(`Head ref "${headRef}" not found in ${rootDir}`);
    }
    const compareBase = resolveCompareBase(
      rootDir,
      baseRef,
      baseExplicit,
      headCommit,
      exactBase,
    );
    if (!compareBase) {
      return [];
    }
    return collectRangeChangedFiles(rootDir, compareBase, headCommit);
  }

  const parentBase = resolveCompareBase(
    rootDir,
    baseRef,
    baseExplicit,
    'HEAD',
    exactBase,
  );
  const submodules = listSubmodulePaths(rootDir);
  const submoduleSet = new Set(submodules.map((sub) => sub.relPath));
  const submodulesWithFiles = new Set();
  const subRepoFiles = [];

  for (const sub of submodules) {
    if (!fs.existsSync(path.join(sub.absDir, '.git'))) {
      continue;
    }
    let files;
    if (!baseExplicit || hasCommit(sub.absDir, baseRef)) {
      files = collectRepoChangedFiles(sub.absDir, baseRef, false, exactBase);
    } else {
      const oldSubSha = parentBase
        ? getTreeEntrySha(rootDir, parentBase, sub.relPath)
        : null;
      if (oldSubSha && hasCommit(sub.absDir, oldSubSha)) {
        files = collectRepoChangedFiles(sub.absDir, oldSubSha, false, exactBase);
      } else {
        const union = new Set([
          ...listTreeFiles(sub.absDir, null),
          ...runGitZ(sub.absDir, [
            'ls-files',
            '--others',
            '--exclude-standard',
            '-z',
          ]),
        ]);
        files = [...union].sort();
      }
    }
    if (files.length > 0) {
      submodulesWithFiles.add(sub.relPath);
      for (const file of files) {
        subRepoFiles.push(`${sub.relPath}/${file}`);
      }
    }
  }

  const allFiles = new Set();
  for (const file of collectRepoChangedFiles(
    rootDir,
    baseRef,
    baseExplicit,
    exactBase,
  )) {
    if (submoduleSet.has(file)) {
      if (submodulesWithFiles.has(file)) {
        continue;
      }
      if (parentBase && hasCommit(rootDir, 'HEAD')) {
        const oldSubSha = getTreeEntrySha(rootDir, parentBase, file);
        const newSubSha = getTreeEntrySha(rootDir, 'HEAD', file);
        const subDir = path.join(rootDir, file);
        if (
          oldSubSha &&
          newSubSha &&
          oldSubSha !== newSubSha &&
          fs.existsSync(path.join(subDir, '.git')) &&
          hasCommit(subDir, oldSubSha) &&
          hasCommit(subDir, newSubSha)
        ) {
          const nested = collectRangeChangedFiles(
            subDir,
            oldSubSha,
            newSubSha,
            file,
          );
          if (nested.length > 0) {
            for (const nestedFile of nested) {
              allFiles.add(nestedFile);
            }
            continue;
          }
        }
      }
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
    'Usage: node scripts/changed-files.cjs [--csv] [--base <ref>] [--head <ref>] [--exact-base] [--root <dir>] [--help]',
    '',
    'Prints workspace-relative paths of changed files (committed vs origin/main,',
    'staged, unstaged, and untracked) across the parent repo and all submodules.',
    'When --head is passed, compares only the commit range --base..--head and',
    'expands submodule gitlink changes without reading the working tree.',
    'Pass --exact-base to compare the exact base tree without merge-base (e.g. push events).',
  ].join('\n');
}

if (require.main === module) {
  try {
    const { csv, baseRef, baseExplicit, headRef, exactBase, rootDir, help } =
      parseCliArgs(process.argv.slice(2));
    if (help) {
      console.log(formatUsage());
    } else {
      const files = collectWorkspaceChangedFiles({
        rootDir,
        baseRef,
        baseExplicit,
        headRef,
        exactBase,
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
  collectRangeChangedFiles,
  collectRepoChangedFiles,
  collectWorkspaceChangedFiles,
  listSubmodulePaths,
  parseCliArgs,
  resolveCompareBase,
};
