// Folders group slash-separated refs. Only leaves represent actual branches or tags.
export interface BranchTreeFolder<T> {
  kind: 'folder';
  name: string;
  path: string; // full slash-joined path from the section root, used as the collapse key
  folders: BranchTreeFolder<T>[];
  leaves: T[];
}

export function buildBranchTree<T>(list: T[], getPath: (item: T) => string): BranchTreeFolder<T> {
  const root: BranchTreeFolder<T> = { kind: 'folder', name: '', path: '', folders: [], leaves: [] };
  const foldersByPath = new Map<string, BranchTreeFolder<T>>();
  for (const item of list) {
    const segments = getPath(item).split('/').filter(Boolean);
    let node = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      const path = node.path ? `${node.path}/${segment}` : segment;
      let child = foldersByPath.get(path);
      if (!child) {
        child = { kind: 'folder', name: segment, path, folders: [], leaves: [] };
        foldersByPath.set(path, child);
        node.folders.push(child);
      }
      node = child;
    }
    node.leaves.push(item);
  }
  return root;
}
