import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import config from './sync.config.mjs';

const repoRoot = new URL('../', import.meta.url);

function git(args, allowedStatuses = [0]) {
  const result = spawnSync('git', args, {
    cwd: fileURLToPath(repoRoot),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.error) throw result.error;
  if (!allowedStatuses.includes(result.status)) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`git ${args.join(' ')} 失败 (${result.status})\n${output}`);
  }

  return result;
}

function mergeInProgress() {
  return git(['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'], [0, 1]).status === 0;
}

function unresolvedPaths() {
  return git(['diff', '--name-only', '--diff-filter=U', '-z']).stdout.split('\0').filter(Boolean);
}

function prepareSync(ref) {
  if (mergeInProgress() || git(['status', '--porcelain=v1', '--untracked-files=all']).stdout) {
    throw new Error('请先结束正在进行的合并，并提交改动或用 git stash 保存后重试。');
  }

  if (!ref) {
    git(['fetch', '--no-tags', config.upstream, config.branch]);
    ref = 'FETCH_HEAD';
  }

  const upstream = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).stdout.trim();
  if (git(['merge-base', '--is-ancestor', upstream, 'HEAD'], [0, 1]).status === 0) {
    console.log('上游提交已合并。');
    return;
  }

  const previousPackage = JSON.parse(git(['show', 'HEAD:package.json']).stdout);
  const upstreamPackage = JSON.parse(git(['show', `${upstream}:package.json`]).stdout);

  try {
    const merge = git(
      [
        '-c',
        'rerere.enabled=false',
        'merge',
        '--no-commit',
        '--no-ff',
        '--no-autostash',
        '--no-overwrite-ignore',
        upstream,
      ],
      [0, 1],
    );
    if (!mergeInProgress() || (merge.status === 1 && unresolvedPaths().length === 0)) {
      throw new Error(`无法准备合并。\n${merge.stdout}${merge.stderr}`);
    }

    git(['rm', '-rf', '--ignore-unmatch', '--', ...config.excludePaths]);
    git(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...config.preservePaths]);
    git(['restore', `--source=${upstream}`, '--staged', '--worktree', '--', 'package.json', 'pnpm-lock.yaml']);

    const remaining = unresolvedPaths();
    if (remaining.length > 0) {
      throw new Error(`需要人工处理以下冲突。\n${remaining.map(path => `- ${path}`).join('\n')}`);
    }

    upstreamPackage.name = previousPackage.name;
    const syncCommand = previousPackage.scripts?.['sync:upstream'];
    if (syncCommand) {
      upstreamPackage.scripts ??= {};
      upstreamPackage.scripts['sync:upstream'] = syncCommand;
    }
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const dependency of config.excludeDependencies) {
        delete upstreamPackage[key]?.[dependency];
      }
    }
    writeFileSync(new URL('package.json', repoRoot), `${JSON.stringify(upstreamPackage, null, 2)}\n`);
    git(['add', '--', 'package.json']);
  } catch (error) {
    if (mergeInProgress()) git(['merge', '--abort']);
    throw error;
  }

  console.log(`上游提交 ${upstream} 的合并已准备好。请生成锁文件并完成验证后提交。`);
}

try {
  prepareSync(process.argv[2]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
