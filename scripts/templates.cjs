const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const source = path.join(__dirname, '../src/templates');
const output = path.join(__dirname, '../out/templates');
function syncTemplates() {
  fs.mkdirSync(output, { recursive: true });
  const names = fs.readdirSync(source);
  for (const old of fs.readdirSync(output))
    if (!names.includes(old)) fs.rmSync(path.join(output, old), { force: true });
  for (const name of names) fs.copyFileSync(path.join(source, name), path.join(output, name));
}
syncTemplates();
if (process.argv.includes('--watch')) {
  let timer;
  const watcher = fs.watch(source, () => {
    clearTimeout(timer);
    timer = setTimeout(syncTemplates, 100);
  });
  const compiler = spawn(process.execPath, [require.resolve('typescript/bin/tsc'), '--watch', '-p', '.'], {
    stdio: 'inherit'
  });
  const stopWatching = () => {
    clearTimeout(timer);
    watcher.close();
  };
  compiler.once('exit', (code) => {
    stopWatching();
    process.exitCode = code || 0;
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      stopWatching();
      compiler.kill();
    });
  }
}
