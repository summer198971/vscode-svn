import * as path from 'path';
import * as vscode from 'vscode';
import type { SvnService } from './svnService';

/** 显式切换时搜索打开的目录。普通提交只定位目标所属工作副本。 */
export async function chooseWorkingCopy(
  svn: SvnService,
  parent?: vscode.Uri
): Promise<vscode.Uri | undefined> {
  const folders = parent ? [parent] : (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri);
  const roots = new Set<string>();
  const configured = svn.getCustomSvnRoot();
  if (!parent && configured) roots.add(configured);
  for (const folder of folders) {
    if (folder.scheme !== 'file') continue;
    if (!parent) {
      const root = await svn.workingCopyRoot(folder.fsPath);
      if (root) roots.add(root);
    }
    const databases = await vscode.workspace.findFiles(
      new vscode.RelativePattern(folder, '**/.svn/wc.db'),
      null
    );
    for (const database of databases) {
      if (database.scheme === 'file') roots.add(path.dirname(path.dirname(database.fsPath)));
    }
  }
  const options = [...roots].sort().map((root) => ({ label: path.basename(root), description: root }));
  if (parent && options.length === 1) return vscode.Uri.file(options[0].description);
  if (options.length) {
    const choice = await vscode.window.showQuickPick(
      [...options, { label: '选择其他目录…', description: '' }],
      {
        placeHolder: '选择 SVN 工作副本',
        matchOnDescription: true
      }
    );
    if (!choice) return;
    if (choice.description) return vscode.Uri.file(choice.description);
  }
  const selection = await vscode.window.showOpenDialog({
    title: '选择 SVN 工作副本',
    defaultUri: parent,
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: '打开工作副本'
  });
  const selected = selection?.[0];
  if (!selected) return;
  if (selected.scheme !== 'file') throw new Error('请选择本地工作副本');
  const root = await svn.workingCopyRoot(selected.fsPath);
  if (!root) throw new Error('所选目录不在 SVN 工作副本中');
  return vscode.Uri.file(root);
}
