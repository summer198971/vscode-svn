import * as vscode from 'vscode';

/** 命令、设置和差异快照使用统一的扩展标识。 */
export const namespace = 'vscode-svn';
export const snapshotScheme = 'svn-snapshot';

export function settings() {
  return vscode.workspace.getConfiguration(namespace);
}
