import * as vscode from 'vscode';
import type { PullResult } from '../git/WorkspaceGitManager';
import type { RepoMeta } from '../types/git';
import { logInfo, logWarn, notifyWithLogAction } from './Logger';

export function reportPullResults(scope: string, results: PullResult[], repos: RepoMeta[], notifySuccess = true): void {
  const names = new Map(repos.map(repo => [repo.id, repo.name]));
  const describe = (r: PullResult) => `${names.get(r.repoId) ?? r.repoId}: ${r.message}`;
  const skipped = results.filter(r => r.skipped).length;
  const problems = results.filter(r => !r.ok);
  const updated = results.length - skipped - problems.length;
  const details = results.map(describe).join('\n');
  if (problems.length) {
    const conflicts = problems.filter(r => r.restoreConflict).length;
    const summary = vscode.l10n.t('{0} updated, {1} skipped, {2} with stash conflicts, {3} failed.', updated, skipped, conflicts, problems.length - conflicts);
    logWarn(scope, summary, details);
    notifyWithLogAction('warning', [summary, ...problems.map(describe)].join('\n'));
  } else {
    const summary = vscode.l10n.t('{0} updated, {1} skipped.', updated, skipped);
    logInfo(scope, summary, details);
    if (notifySuccess) void vscode.window.showInformationMessage(summary);
  }
}
