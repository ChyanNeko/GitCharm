import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitError, type SimpleGit } from 'simple-git';
import { createGit } from './gitClient';

interface ChangedPaths {
  files: string[];
  renames: [string, string][];
}

interface PullStashRestore {
  head: string;
  restoreHash?: string;
  conflict?: { hash: string; subject?: string };
}

class GitCommandError extends GitError {
  constructor(readonly exitCode: number, message: string) {
    super(undefined, message);
  }
}

function gitPaths(raw: string): string[] {
  // Rebuilding trees with a decoded, lossy path could drop the original file.
  if (raw.includes('\uFFFD')) throw new Error('Git returned a path that could not be read as UTF-8');
  return raw.split('\0').filter(Boolean);
}

async function changedPaths(git: SimpleGit, base: string, snapshot: string): Promise<ChangedPaths> {
  const raw = await git.raw(['diff', '--name-status', '--find-renames', '--ignore-submodules=none', '-z', base, snapshot, '--']);
  const fields = gitPaths(raw);
  const files: string[] = [];
  const renames: [string, string][] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    const file = fields[i++];
    if (!file) throw new Error('Git returned an invalid changed path record');
    files.push(file);
    if (status.startsWith('R') || status.startsWith('C')) {
      const destination = fields[i++];
      if (!destination) throw new Error('Git returned an invalid rename record');
      files.push(destination);
      renames.push([file, destination]);
    }
  }
  return { files, renames };
}

async function mergeConflicts(rootPath: string, head: string, base: string, stash: string): Promise<string[]> {
  let conflicted = false;
  const git = createGit(rootPath, {
    errors(error, { exitCode, stdOut, stdErr }) {
      if (exitCode === 1) {
        conflicted = true;
        return undefined;
      }
      return error ?? (exitCode ? Buffer.concat([...stdOut, ...stdErr]) : undefined);
    },
  });
  const raw = await git.raw(['merge-tree', '--write-tree', '--name-only', '--messages', '-z', `--merge-base=${base}`, head, stash]);
  if (!conflicted) return [];

  // After the result tree and conflicted index paths, the message records
  // supply related paths (rename sources and file/directory collisions).
  const fields = raw.split('\0');
  const separator = fields.indexOf('', 1);
  if (separator === -1) throw new Error('Git did not report the conflicting paths');
  const conflicts = fields.slice(1, separator);
  for (let i = separator + 1; fields[i];) {
    const count = Number(fields[i++]);
    if (!Number.isSafeInteger(count) || count < 0 || i + count + 1 >= fields.length) {
      throw new Error('Git returned an invalid merge conflict record');
    }
    if (fields[i + count].startsWith('CONFLICT')) conflicts.push(...fields.slice(i, i + count));
    i += count + 2;
  }
  if (conflicts.length === 0) throw new Error('Git did not report the conflicting paths');
  return gitPaths(conflicts.join('\0'));
}

async function untrackedPathBlocked(rootPath: string, file: string): Promise<boolean> {
  const parts = file.split('/');
  let current = rootPath;
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stats = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stats) return false;
    if (i === parts.length - 1 || !stats.isDirectory()) return true;
  }
  return false;
}

function overlapsPath(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function expandConflicts(files: string[], conflicts: string[], renames: ChangedPaths['renames']): Set<string> {
  const paths = new Set(conflicts);
  let size: number;
  do {
    size = paths.size;
    for (const file of files) {
      if (paths.has(file)) continue;
      for (const conflict of paths) {
        if (overlapsPath(file, conflict)) {
          paths.add(file);
          break;
        }
      }
    }
    for (const [from, to] of renames) {
      if (paths.has(from) || paths.has(to)) {
        paths.add(from);
        paths.add(to);
      }
    }
  } while (size !== paths.size);
  return new Set(files.filter(file => paths.has(file)));
}

/** Plan a restore from immutable stash snapshots using a scratch index. */
export async function preparePullStashRestore(git: SimpleGit, rootPath: string, stash: string): Promise<PullStashRestore> {
  const [headRaw, parents] = await Promise.all([
    git.raw(['rev-parse', 'HEAD']),
    git.raw(['rev-list', '--parents', '-n', '1', stash]),
  ]);
  const head = headRaw.trim();
  const [, base, index, untracked] = parents.trim().split(' ');
  if (!base || !index) throw new Error('Git returned an incomplete stash');
  const [workingPaths, indexPaths, untrackedFiles, conflicts] = await Promise.all([
    changedPaths(git, base, stash),
    changedPaths(git, base, index),
    untracked ? git.raw(['ls-tree', '-rz', '--name-only', untracked]).then(gitPaths) : [],
    mergeConflicts(rootPath, head, base, stash),
  ]);
  for (const file of untrackedFiles) {
    if (await untrackedPathBlocked(rootPath, file)) conflicts.push(file);
  }

  const checkIndex = head !== base && indexPaths.files.length > 0;
  if (!checkIndex && conflicts.length === 0) return { head, restoreHash: stash };

  const headTree = checkIndex ? (await git.raw(['rev-parse', `${head}^{tree}`])).trim() : '';
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitcharm-pull-stash-'));
  const pathspec = path.join(tempDir, 'paths');
  const patch = path.join(tempDir, 'staged.patch');
  const scratch = createGit(rootPath, {
    config: ['core.sparseCheckout=false', 'index.sparse=false', 'core.splitIndex=false'],
    errors(error, { exitCode, stdOut, stdErr }) {
      if (exitCode > 0) {
        const message = Buffer.concat([...stdOut, ...stdErr]).toString('utf8').trim();
        return new GitCommandError(exitCode, message || `Git exited with code ${exitCode}`);
      }
      return error;
    },
  }).env('GIT_INDEX_FILE', path.join(tempDir, 'index'));

  // stash apply --index replays the original staged patch on top of HEAD.
  // Check it separately because a clean three-way merge can still reject it.
  async function indexPatchApplies(snapshot: string, file?: string): Promise<boolean> {
    const args = ['diff-tree', '--binary', `--output=${patch}`];
    if (file === undefined) {
      if ((await scratch.raw(['rev-parse', `${snapshot}^{tree}`])).trim() === headTree) return true;
      args.push(`${snapshot}^..${snapshot}`);
    } else {
      args.push('--no-renames', base, snapshot, '--', `:(literal)${file}`);
    }
    await scratch.raw(args);
    if ((await fs.stat(patch)).size === 0) return true;
    try {
      await scratch.raw(['apply', '--cached', '--check', patch]);
      return true;
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1) return false;
      throw error;
    }
  }

  async function projectTree(source: string, original: string): Promise<string> {
    await scratch.raw(['read-tree', '--reset', source]);
    await scratch.raw(['reset', '-q', '--no-refresh', original, `--pathspec-from-file=${pathspec}`, '--pathspec-file-nul']);
    return (await scratch.raw(['write-tree'])).trim();
  }

  async function writeStash(remove: string[], subject: string, emptyTree: string): Promise<string> {
    await fs.writeFile(pathspec, `${remove.map(file => `:(literal)${file}`).join('\0')}\0`);
    const workingTree = await projectTree(stash, base);
    const indexTree = await projectTree(index, base);
    const indexCommit = (await scratch.raw(['commit-tree', indexTree, '-p', base, '-m', 'index for GitCharm update'])).trim();
    const args = ['commit-tree', workingTree, '-p', base, '-p', indexCommit, '-m', subject];
    if (untracked) {
      const untrackedTree = await projectTree(untracked, emptyTree);
      if (untrackedTree !== emptyTree) {
        const commit = (await scratch.raw(['commit-tree', untrackedTree, '-m', 'untracked files for GitCharm update'])).trim();
        args.push('-p', commit);
      }
    }
    return (await scratch.raw(args)).trim();
  }

  try {
    if (checkIndex) {
      await scratch.raw(['read-tree', '--reset', head]);
      if (!await indexPatchApplies(index)) {
        const count = conflicts.length;
        for (const file of indexPaths.files) {
          if (!await indexPatchApplies(index, file)) conflicts.push(file);
        }
        if (conflicts.length === count) throw new Error('Git could not restore the staged changes safely');
      }
    }
    if (!conflicts.length) return { head, restoreHash: stash };

    const files = [...new Set([...workingPaths.files, ...indexPaths.files, ...untrackedFiles])];
    const keep = expandConflicts(files, conflicts, [...workingPaths.renames, ...indexPaths.renames]);
    if (!keep.size) throw new Error('Git could not match the merge conflicts to the saved local changes');
    if (keep.size === files.length) return { head, conflict: { hash: stash } };

    const subject = (await git.raw(['show', '-s', '--format=%s', stash])).trim();
    const conflictSubject = `${subject} (conflicts)`;
    await scratch.raw(['read-tree', '--empty']);
    const emptyTree = (await scratch.raw(['write-tree'])).trim();
    const restoreHash = await writeStash([...keep], subject, emptyTree);
    const conflictHash = await writeStash(files.filter(file => !keep.has(file)), conflictSubject, emptyTree);
    if ((await mergeConflicts(rootPath, head, base, restoreHash)).length) {
      throw new Error('Git could not isolate the merge conflicts from the saved local changes');
    }
    if (checkIndex) {
      await scratch.raw(['read-tree', '--reset', head]);
      if (!await indexPatchApplies(`${restoreHash}^2`)) throw new Error('Git could not isolate the staged conflicts');
    }
    return { head, restoreHash, conflict: { hash: conflictHash, subject: conflictSubject } };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
