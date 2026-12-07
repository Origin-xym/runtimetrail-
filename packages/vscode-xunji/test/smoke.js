/**
 * VS Code Extension Host 冒烟测试。
 *
 * 运行方式（需要本机已安装 VS Code）：
 *   code --extensionDevelopmentPath=<repo>/packages/vscode-xunji \
 *        --extensionTestsPath=<repo>/packages/vscode-xunji/test/smoke.js \
 *        --user-data-dir=<repo>/.tmp/vscode-user \
 *        --extensions-dir=<repo>/.tmp/vscode-ext \
 *        --disable-extensions --skip-welcome --skip-release-notes --new-window
 *
 * 验证的是「插件能在真实 Extension Host 里激活、命令已注册、能打开源码」，
 * 不替代人工检查 TreeView 的视觉布局。
 */

const assert = require('node:assert/strict');
const vscode = require('vscode');

exports.run = async function run() {
  const ext = vscode.extensions.getExtension('xunji.xunji-vscode');
  assert.ok(ext, '找不到 xunji.xunji-vscode 扩展');
  await ext.activate();
  assert.equal(ext.isActive, true, '扩展没有激活');

  // 这两个命令会访问守护进程；即使守护进程没开，命令内部也会兜底，不应抛异常。
  await vscode.commands.executeCommand('xunji.refresh');
  await vscode.commands.executeCommand('xunji.refreshIndex');

  // 用测试文件自身作为源码位置，验证 openStep 能打开文档并定位。
  await vscode.commands.executeCommand('xunji.openStep', {
    file: __filename,
    line: 1
  });

  console.log('[xunji-smoke] activation and commands ok');
};
