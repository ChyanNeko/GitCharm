import * as vscode from 'vscode';
import { buildBranchTree, type BranchTreeFolder } from '../utils/branchTree';

type Action = () => Promise<void> | void;

interface Branch {
  name: string;
  current?: boolean;
  primary?: boolean;
  remote?: boolean;
  description?: string;
  detail?: string;
  action: Action;
}

export type BranchMenuItem =
  | (vscode.QuickPickItem & { action: Action })
  | { label: string; branches: Branch[] };

type Folder = BranchTreeFolder<Branch>;
type Row = vscode.QuickPickItem & { action?: Action; folder?: Folder };

// Reserve the chevron column for leaves and indent each level by one icon.
const INDENT = '$(blank) ';

function sortTree(node: Folder): void {
  node.folders.sort((a, b) => a.name.localeCompare(b.name));
  node.leaves.sort((a, b) => {
    if (!!a.current !== !!b.current) return a.current ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  node.folders.forEach(sortTree);
}

function branchRow(branch: Branch, prefix?: string): Row {
  const { name, current, primary, remote, description, detail, action } = branch;
  const icon = current ? '$(check)' : primary ? '$(star)' : remote ? '$(cloud)' : '$(git-branch)';
  const label = prefix === undefined
    ? `${icon} ${name}`
    : `${prefix}${INDENT}${icon} ${name.slice(name.lastIndexOf('/') + 1)}`;
  return { label, description, detail, action };
}

function appendTree(rows: Row[], node: Folder, expanded: Set<Folder>, current?: string, prefix = ''): void {
  // Keep current and primary branches above folders, but inside their own parent.
  for (const branch of node.leaves) {
    if (branch.current || branch.primary) rows.push(branchRow(branch, prefix));
  }
  for (const folder of node.folders) {
    const open = expanded.has(folder);
    const icons = open ? '$(chevron-down) $(folder-opened)' : '$(chevron-right) $(folder)';
    rows.push({
      label: `${prefix}${icons} ${folder.name}`,
      description: !open && current?.startsWith(folder.path + '/') ? '$(check)' : undefined,
      folder,
    });
    if (open) appendTree(rows, folder, expanded, current, prefix + INDENT);
  }
  for (const branch of node.leaves) {
    if (!branch.current && !branch.primary) rows.push(branchRow(branch, prefix));
  }
}

export async function showBranchQuickPick(title: string, items: BranchMenuItem[]): Promise<void> {
  const sections = items.map(item => {
    if (!('branches' in item)) return item;
    const root = buildBranchTree(item.branches, b => b.name);
    sortTree(root);
    return { ...item, root, current: item.branches.find(b => b.current)?.name };
  });

  // Folder identity keeps local and remote state separate, even for identical paths.
  const expanded = new Set<Folder>();
  const render = (searching: boolean) => {
    const rows: Row[] = [];
    for (const section of sections) {
      if (!('branches' in section)) {
        rows.push(section);
        continue;
      }
      if (!section.branches.length) continue;
      rows.push({ label: section.label, kind: vscode.QuickPickItemKind.Separator });
      if (searching) {
        // Let QuickPick fuzzy-match full refs, including leaves in closed folders.
        for (const branch of section.branches) rows.push(branchRow(branch));
      } else {
        appendTree(rows, section.root, expanded, section.current);
      }
    }
    return rows;
  };

  const action = await new Promise<Action | undefined>(resolve => {
    const picker = vscode.window.createQuickPick<Row>();
    picker.title = title;
    picker.matchOnDescription = true;
    picker.items = render(false);
    let searching = false;
    let selected: Action | undefined;
    picker.onDidChangeValue(value => {
      if (searching === !!value) return;
      searching = !!value;
      picker.keepScrollPosition = false;
      picker.items = render(searching);
    });
    picker.onDidAccept(() => {
      const row = picker.selectedItems[0];
      if (!row) return;
      if (row.folder) {
        const folder = row.folder;
        if (expanded.has(folder)) expanded.delete(folder);
        else expanded.add(folder);
        picker.keepScrollPosition = true;
        picker.items = render(false);
        picker.activeItems = picker.items.filter(item => item.folder === folder);
        return;
      }
      selected = row.action;
      picker.hide();
    });
    picker.onDidHide(() => {
      picker.dispose();
      resolve(selected);
    });
    picker.show();
  });
  await action?.();
}
