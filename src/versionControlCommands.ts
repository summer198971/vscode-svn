import * as path from 'path';
import * as vscode from 'vscode';
import { CommitLogStorage } from './commitLogStorage';
import { SvnDiffProvider } from './diffProvider';
import { namespace } from './extensionIdentity';
import { SvnFolderCommitPanel } from './folderCommitPanel';
import { SvnLogPanel } from './svnLogPanel';
import { SvnService, validateMessage } from './svnService';
import { chooseWorkingCopy } from './workingCopyPicker';

const ignoreActions = ['ignoreLocal', 'unignoreLocal', 'ignoreShared', 'unignoreShared', 'untrack'] as const;
type IgnoreAction = (typeof ignoreActions)[number];

/** 复用同一个工作副本服务，避免命令、面板和实际提交读到不同的忽略配置。 */
export function registerVersionControl(context: vscode.ExtensionContext, svn: SvnService) {
  const diff = new SvnDiffProvider(svn);
  const active = () => vscode.window.activeTextEditor?.document.uri;
  const register = (name: string, handler: (...args: any[]) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand(namespace + '.' + name, handler));
  };
  register('openChanges', (uri?: vscode.Uri) => open('commit', uri));
  register('uploadFolder', (uri?: vscode.Uri) => open('commit', uri));
  register('commitFile', (uri?: vscode.Uri) => open('commit', uri ?? active()));
  register('uploadFile', (uri?: vscode.Uri) => open('quick', uri ?? active()));
  register('viewLog', (uri?: vscode.Uri | 'choose') =>
    open('log', uri === 'choose' ? undefined : (uri ?? active()))
  );
  for (const action of ignoreActions) {
    register(action, (uri?: vscode.Uri) => changeIgnore(svn, action, uri ?? active()));
  }

  async function open(view: 'commit' | 'quick' | 'log', uri?: vscode.Uri) {
    try {
      if (uri && uri.scheme !== 'file') throw new Error('请选择本地文件或目录');
      if (view === 'quick' && !uri) throw new Error('请先选择要上传的文件');
      if (!(await svn.isSvnInstalled())) throw new Error('未检测到 SVN 命令行工具，请检查 PATH 设置');
      let root = uri && (await svn.workingCopyRoot(uri.fsPath));
      if (!root) {
        if (
          uri &&
          (view === 'quick' || !((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory))
        ) {
          throw new Error('所选文件不在 SVN 工作副本中');
        }
        uri = await chooseWorkingCopy(svn, uri);
        if (!uri) return;
        root = await svn.workingCopyRoot(uri.fsPath);
      }
      if (!root || !uri) throw new Error('未找到有效的工作副本');
      const file = uri.fsPath;
      if (file.split(path.sep).some((part) => part.toLowerCase() === '.svn')) {
        throw new Error('不能对 SVN 管理目录执行此操作');
      }
      if (view === 'log') return await SvnLogPanel.createOrShow(context.extensionUri, file, svn);
      if (svn.filterService.isLocallyIgnored(file)) {
        vscode.window.showWarningMessage('该路径已被本地忽略，请先取消忽略。');
        return;
      }
      const directory = !!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory);
      const uuid = (await svn.executeSvnCommand(['info', '--show-item', 'repos-uuid', '.'], root)).trim();
      const history = new CommitLogStorage(
        context,
        root,
        uuid,
        vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath
      );
      if (view === 'quick' && !directory) {
        return await quickCommit(svn, history, file);
      }
      await SvnFolderCommitPanel.createOrShow(
        context.extensionUri,
        directory ? file : path.dirname(file),
        svn,
        diff,
        history,
        directory ? undefined : file
      );
    } catch (error: any) {
      vscode.window.showErrorMessage('SVN 操作失败，' + error.message);
    }
  }
}

/** 保留原有的快捷上传入口，共用面板的原子提交和历史存储规则。 */
async function quickCommit(svn: SvnService, history: CommitLogStorage, file: string) {
  const message = await vscode.window.showInputBox({
    prompt: '请输入提交信息',
    placeHolder: '描述您所做的更改',
    validateInput: validateMessage
  });
  if (message === undefined) return;
  const result = await svn.commit(file, message);
  if (result.status === 'committed') {
    history.addLog(message, file);
    vscode.window.showInformationMessage('已提交到 r' + result.revision);
    SvnLogPanel.invalidate();
  } else {
    const states = {
      cancelled: '已取消提交',
      conflict: '请先解决冲突',
      skipped: '已跳过提交',
      unchanged: '没有变更',
      updated: '仅更新，未提交'
    };
    vscode.window.showInformationMessage(states[result.status]);
  }
  await SvnFolderCommitPanel.refreshFor(file);
}

async function changeIgnore(svn: SvnService, action: IgnoreAction, uri?: vscode.Uri): Promise<boolean> {
  if (!uri || uri.scheme !== 'file') {
    vscode.window.showWarningMessage('请在资源管理器中选择本地文件或文件夹');
    return false;
  }
  const file = uri.fsPath;
  const name = path.basename(file);
  const filter = svn.filterService;
  try {
    let message: string;
    if (action === 'ignoreLocal' || action === 'unignoreLocal') {
      const ignore = action === 'ignoreLocal';
      const changed = await filter.setLocalIgnore(file, ignore);
      if (ignore) {
        message = '已仅在本机忽略“' + name + '”，插件将跳过添加和提交。';
      } else if (filter.isLocallyIgnored(file)) {
        message = '该路径仍受上级目录的本地忽略规则影响，请在上级目录取消忽略。';
      } else {
        message = changed ? '已取消“' + name + '”的本地忽略' : '该路径没有单独的本地忽略规则';
      }
    } else {
      if (action === 'untrack') {
        if (filter.isLocallyIgnored(file)) throw new Error('请先取消本地忽略，以便核对待提交的删除变更');
        const confirm = '停止版本控制并保留本地文件';
        const choice = await vscode.window.showWarningMessage(
          '确定停止对“' + name + '”的版本控制？',
          {
            modal: true,
            detail:
              file +
              '\n将保留本地内容，添加团队忽略规则，并安排从仓库删除此路径及其子项。提交后，其他成员更新时也会删除对应内容。'
          },
          confirm
        );
        if (choice !== confirm) return false;
      }
      message = await svn.changeSharedIgnore(
        file,
        action === 'untrack' ? 'untrack' : action === 'ignoreShared' ? 'ignore' : 'unignore'
      );
    }
    vscode.window.showInformationMessage(message);
    await SvnFolderCommitPanel.refreshFor(file);
    return true;
  } catch (error: any) {
    vscode.window.showErrorMessage('SVN 忽略操作失败，' + error.message);
    return false;
  }
}
