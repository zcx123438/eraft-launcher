// ecraft launcher - Java 运行时自动探测 / 安装
// 现代 Minecraft（1.18+）需要 Java 17，1.20.5+ 需要 Java 21；用户机器常缺失或不匹配
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { execFile, execFileSync } = require('child_process');
const net = require('./netlib');

const EXE = process.platform === 'win32' ? 'java.exe' : 'java';
// 运行时统一放在游戏目录， portable / 免安装
const RT_DIR = 'runtime';

function platformKey() {
  if (process.platform === 'win32') return { os: 'windows', arch: 'x64', ext: 'zip', dir: 'jre/x64/windows' };
  if (process.platform === 'darwin') {
    const arm = process.arch === 'arm64' || (os.cpus()[0] || {}).model?.includes('Apple');
    return { os: 'mac', arch: arm ? 'aarch64' : 'x64', ext: 'tar.gz', dir: arm ? 'jre/aarch64/mac' : 'jre/x64/mac' };
  }
  return { os: 'linux', arch: process.arch === 'arm64' ? 'aarch64' : 'x64', ext: 'tar.gz', dir: process.arch === 'arm64' ? 'jre/aarch64/linux' : 'jre/x64/linux' };
}

// 解析 `java -version` 输出，返回主版本号（1.8 -> 8, 17.0.x -> 17）
function parseMajor(txt) {
  const m = String(txt || '').match(/(?:openjdk|java) version "(\d+)(?:\.(\d+))?/i)
    || String(txt || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return 0;
  const a = Number(m[1]);
  if (a === 1) return Number(m[2]) || 8;
  return a;
}

function probe(javaPath) {
  try {
    const out = execFileSync(javaPath, ['-version'], {
      encoding: 'utf8', timeout: 12000, stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    return parseMajor((out.stderr || '') + (out.stdout || ''));
  } catch (e) {
    // execFileSync 抛错时 e.stderr 仍常含版本信息
    return parseMajor((e.stderr || '') + (e.stdout || ''));
  }
}

function candidatePaths() {
  const list = [];
  if (process.env.JAVA_HOME) list.push(path.join(process.env.JAVA_HOME, 'bin', EXE));
  list.push(EXE); // PATH
  const bases = process.platform === 'win32'
    ? [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
    : process.platform === 'darwin'
      ? ['/Library/Java/JavaVirtualMachines', '/opt/homebrew/opt', '/usr/local/opt']
      : ['/usr/lib/jvm', '/opt/java', '/usr/java'];
  for (const b of bases.filter(Boolean)) {
    try {
      for (const d of fs.readdirSync(b)) {
        list.push(path.join(b, d, 'bin', EXE));
        if (process.platform === 'darwin') list.push(path.join(b, d, 'Contents', 'Home', 'bin', EXE));
      }
    } catch {}
  }
  return list;
}

// 从清华 Adoptium 镜像目录里找最新的 JRE 包文件名
async function findPackage(major, pk) {
  const urls = [
    `https://mirrors.tuna.tsinghua.edu.cn/Adoptium/${major}/${pk.dir}/`,
    `https://mirrors.aliyun.com/Adoptium/${major}/${pk.dir}/`
  ];
  for (const base of urls) {
    try {
      const html = await net.getText(base, { timeout: 25000 });
      const re = new RegExp(`href="(OpenJDK${major}U-jre_[^"<>]*\\.${pk.ext.replace('.', '\\.')})"`, 'gi');
      const names = [...html.matchAll(re)].map(m => m[1]);
      // 优先 x64 / aarch64 匹配当前架构
      const wanted = names.filter(n => n.includes(pk.arch === 'aarch64' ? 'aarch64' : 'x64'));
      const pool = wanted.length ? wanted : names;
      if (pool.length) {
        pool.sort();
        return { url: base + pool[pool.length - 1], name: pool[pool.length - 1] };
      }
    } catch {}
  }
  // 兜底：Adoptium 官方 API（会重定向到 GitHub）
  return {
    url: `https://api.adoptium.net/v3/binary/latest/${major}/ga/${pk.os}/${pk.arch}/jre/hotspot/normal/eclipse`,
    name: `jre-${major}.${pk.ext}`
  };
}

function extract(archive, dest, ext) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(dest, { recursive: true });
    if (ext === 'zip') {
      let cmd, args;
      if (process.platform === 'win32') {
        cmd = 'powershell';
        args = ['-NoProfile', '-Command',
          `Expand-Archive -Force -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}'`];
      } else {
        cmd = 'unzip'; args = ['-o', '-q', archive, '-d', dest];
      }
      execFile(cmd, args, { maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (e) => e ? reject(e) : resolve());
    } else {
      execFile('tar', ['-xzf', archive, '-C', dest], { maxBuffer: 20 * 1024 * 1024 }, (e) => e ? reject(e) : resolve());
    }
  });
}

// 在解压目录里递归找到 java 可执行文件
function findJavaExe(dir, depth = 0) {
  if (depth > 6) return null;
  const direct = path.join(dir, 'bin', EXE);
  if (fs.existsSync(direct)) return direct;
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const r = findJavaExe(path.join(dir, d.name), depth + 1);
      if (r) return r;
    }
  } catch {}
  return null;
}

/**
 * 确保有满足 needMajor 的 Java，返回 { path, major, installed }
 * gameRoot: 游戏根目录（运行时装到 <gameRoot>/runtime/jre-xx）
 * onStatus(text): 进度回调
 */
async function ensureJava(needMajor, gameRoot, onStatus) {
  const say = t => onStatus && onStatus(t);
  needMajor = Number(needMajor) || 8;

  // 1) 已内置的运行时
  const rtBase = path.join(gameRoot, RT_DIR);
  try {
    for (const d of fs.readdirSync(rtBase)) {
      const p = findJavaExe(path.join(rtBase, d));
      if (p && probe(p) >= needMajor) return { path: p, major: probe(p), installed: true };
    }
  } catch {}

  // 2) 系统已安装的 Java
  for (const p of candidatePaths()) {
    const m = probe(p);
    if (m >= needMajor) return { path: p, major: m, installed: false };
  }

  // 3) 自动下载
  const pk = platformKey();
  say(`未找到 Java ${needMajor}+，正在自动下载运行环境…`);
  const { url, name } = await findPackage(needMajor, pk);
  const destDir = path.join(rtBase, `jre-${needMajor}`);
  const archive = path.join(rtBase, name);
  await fsp.mkdir(rtBase, { recursive: true });
  let lastErr;
  const urls = [url, url.includes('mirrors.tuna') ? url.replace('mirrors.tuna.tsinghua.edu.cn', 'mirrors.aliyun.com') : null];
  for (const u of urls.filter(Boolean)) {
    try {
      say('下载 Java 运行环境…');
      await net.download(u, archive, (got, total) => {
        if (total) say(`下载 Java 运行环境… ${(got / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`);
      });
      lastErr = null;
      break;
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw new Error('Java 运行环境下载失败：' + lastErr.message + '（可在设置里手动指定 java 路径）');

  say('解压 Java 运行环境…');
  await extract(archive, destDir, pk.ext);
  try { await fsp.unlink(archive); } catch {}
  const exe = findJavaExe(destDir);
  if (!exe) throw new Error('Java 解压后未找到可执行文件，请在设置里手动指定 java 路径');
  const major = probe(exe);
  say(`Java ${major} 已就绪`);
  return { path: exe, major, installed: true };
}

module.exports = { ensureJava, probe, parseMajor };
