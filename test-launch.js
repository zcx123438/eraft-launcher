// 端到端验证：用真实网络跑一遍内核安装流程，检查文件落盘与启动命令完整性
// 运行：node test-launch.js [版本ID]
const path = require('path');
const os = require('os');
const fs = require('fs');
const fsp = require('fs/promises');
const net = require('./netlib');

const GAME_ROOT = path.join(os.tmpdir(), 'ecraft-e2e-test');
const VERSION = process.argv[2] || '1.20.4';

// 模拟 Electron 渲染进程的 adapter（直接调用主进程网络层）
const adapter = {
  kind: 'electron', isElectron: true, platform: process.platform, sep: path.sep,
  join: (...p) => path.join(...p),
  dirname: path.dirname,
  async ensureDir(d) { await fsp.mkdir(d, { recursive: true }); },
  async exists(p) { try { await fsp.access(p); return true; } catch { return false; } },
  async writeFile(p, data) { await this.ensureDir(path.dirname(p)); await fsp.writeFile(p, data); },
  async writeText(p, t) { await this.writeFile(p, Buffer.from(t, 'utf-8')); },
  async readText(p) { return await fsp.readFile(p, 'utf-8'); },
  async readJSON(p) { return JSON.parse(await this.readText(p)); },
  async writeJSON(p, o) { await this.writeText(p, JSON.stringify(o, null, 2)); },
  async listDir(p) { try { return (await fsp.readdir(p, { withFileTypes: true })).filter(i => i.isDirectory()).map(i => i.name); } catch { return []; } },
  async fetchJSON(urls) { return await net.jsonAny([].concat(urls)); },
  async download(urls, dest, onChunk) { return await net.downloadAny([].concat(urls), dest, onChunk); },
  async unzipJar(jar, dest) {
    await this.ensureDir(dest);
    const { execFileSync } = require('child_process');
    try { execFileSync('unzip', ['-o', '-q', jar, '-d', dest], { stdio: 'ignore' }); } catch {}
  },
  async md5hex(s) { return require('crypto').createHash('md5').update(s, 'utf8').digest('hex'); },
  async ensureJava(need, root) { return { path: 'java', major: need }; },
  async spawnGame(cmd, cwd) { return { pid: 0, cmd }; }
};

global.window = { ECraftAdapter: adapter, jsMd5: null };
require('./src/core.js');
const C = global.window.ECraftCore;

function human(n) { return (n / 1048576).toFixed(1) + ' MB'; }

(async () => {
  console.log('=== ecraft launcher 端到端验证 ===');
  console.log('游戏目录：' + GAME_ROOT);
  let lastStage = '';
  const info = await C.install(VERSION, adapter, GAME_ROOT, p => {
    const key = p.stage + ':' + Math.floor(p.done / 200);
    if (p.stage !== lastStage || key !== lastStage) { /* 节流 */ }
    if (p.stage !== lastStage) { console.log(`  [${p.stage}] ${p.text}`); lastStage = p.stage; }
  });

  const jar = await fsp.stat(info.jarPath).catch(() => null);
  const libCount = info.libPaths.length;
  let libOK = 0, libTotalSize = 0;
  for (const p of info.libPaths) {
    const s = await fsp.stat(p).catch(() => null);
    if (s && s.size > 0) { libOK++; libTotalSize += s.size; }
  }
  let assetOK = 0, assetTotal = 0, assetSize = 0;
  const idxPath = adapter.join(GAME_ROOT, 'assets', 'indexes', `${info.assetsIndexName}.json`);
  if (await adapter.exists(idxPath)) {
    const idx = await adapter.readJSON(idxPath);
    const objs = Object.values(idx.objects || {});
    assetTotal = objs.length;
    for (const o of objs) {
      const p = adapter.join(GAME_ROOT, 'assets', 'objects', o.hash.slice(0, 2), o.hash);
      const s = await fsp.stat(p).catch(() => null);
      if (s && s.size > 0) { assetOK++; assetSize += s.size; }
    }
  }
  const nativesDir = adapter.join(info.vdir, 'natives');
  const nativeFiles = await fsp.readdir(nativesDir).catch(() => []);

  const cmd = await C.buildCommand(info, adapter, GAME_ROOT, { username: 'TestPlayer', memoryMB: 2048 });
  const unresolved = cmd.filter(a => /\$\{\w+\}/.test(String(a)));
  const cpIdx = cmd.indexOf('-cp');
  const cpValue = cpIdx >= 0 ? cmd[cpIdx + 1] : '(缺失)';
  const mainClass = cmd.find(a => /^(net\.minecraft|cpw\.|net\.fabricmc)/.test(String(a)));

  console.log('\n=== 结果 ===');
  console.log(`版本 JSON 主类      : ${info.json.mainClass}`);
  console.log(`需求 Java           : ${info.needJava}`);
  console.log(`客户端 jar          : ${jar ? human(jar.size) + ' ✓' : '缺失 ✗'}`);
  console.log(`依赖库              : ${libOK}/${libCount} 已落盘 (${human(libTotalSize)})${info.failedLibs ? ' 失败 ' + info.failedLibs : ''}`);
  console.log(`资源文件            : ${assetOK}/${assetTotal} 已落盘 (${human(assetSize)})`);
  console.log(`natives 解压        : ${nativeFiles.length} 个文件`);
  console.log(`启动参数未解析占位符: ${unresolved.length ? unresolved.join(', ') + ' ✗' : '无 ✓'}`);
  console.log(`-cp 参数            : ${cpValue === '(缺失)' ? '缺失 ✗' : '已生成 (' + cpValue.split(path.delimiter).length + ' 项) ✓'}`);
  console.log(`主类                : ${mainClass || '未找到 ✗'}`);

  const ok = jar && libOK === libCount && assetOK === assetTotal && !unresolved.length && cpIdx >= 0 && mainClass;
  console.log('\n=== 结论：' + (ok ? '通过 ✓ 启动链路完整' : '存在缺陷 ✗') + ' ===');
  console.log('\n启动命令（前 12 项）:\n  ' + cmd.slice(0, 12).join(' '));
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error('验证失败：', e); process.exit(2); });
