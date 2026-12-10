// ecraft launcher - Electron 主进程
// 所有网络请求、Java 管理、进程启动都在这里完成（Node 环境无 CORS 限制）
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const net = require('./netlib');
const javalib = require('./javalib');

let win = null;
let gameProcess = null;

function send(channel, data) { if (win && !win.isDestroyed()) win.webContents.send(channel, data); }

function gameRoot() {
  const portable = path.join(path.dirname(app.getPath('exe')), '.ecraft');
  try {
    fs.mkdirSync(portable, { recursive: true });
    fs.accessSync(portable, fs.constants.W_OK);
    return portable;
  } catch (e) {
    const p = path.join(os.homedir(), '.ecraft');
    fs.mkdirSync(p, { recursive: true });
    return p;
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1000,
    height: 640,
    minWidth: 860,
    minHeight: 560,
    frame: false,
    backgroundColor: '#f3f4f8',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.setMenuBarVisibility(false);
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

// ---------- IPC：基础 ----------
ipcMain.handle('ec:platform', () => ({
  platform: process.platform,
  isElectron: true,
  home: os.homedir(),
  gameRoot: gameRoot()
}));

ipcMain.handle('ec:window', (e, action) => {
  if (!win) return;
  if (action === 'minimize') win.minimize();
  if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
  if (action === 'close') win.close();
});

ipcMain.handle('ec:pick-java', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择 Java (java/javaw 可执行文件)',
    properties: ['openFile'],
    filters: [{ name: 'Java', extensions: process.platform === 'win32' ? ['exe'] : ['*'] }]
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('ec:reveal', async (e, p) => {
  if (p && fs.existsSync(p)) shell.openPath(p);
});

// ---------- IPC：网络（渲染进程 -> 主进程，绕开 CORS） ----------
ipcMain.handle('ec:net-json', async (e, { urls }) => {
  return await net.jsonAny(urls);
});

ipcMain.handle('ec:net-download', async (e, { urls, dest, id }) => {
  return await net.downloadAny(urls, dest, (got, total) => {
    send('ec:net-progress', { id, got, total });
  });
});

// ---------- IPC：Java ----------
ipcMain.handle('ec:java-ensure', async (e, { needMajor, gameRoot }) => {
  return await javalib.ensureJava(needMajor, gameRoot, text => send('ec:java-status', text));
});

ipcMain.handle('ec:java-probe', async (e, p) => javalib.probe(p));

// ---------- IPC：解压 natives ----------
ipcMain.handle('ec:unzip', async (e, { jarPath, destDir }) => {
  await fsp.mkdir(destDir, { recursive: true });
  const { execFile } = require('child_process');
  await new Promise((resolve, reject) => {
    let cmd, args;
    if (process.platform === 'win32') {
      cmd = 'powershell';
      args = ['-NoProfile', '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${jarPath.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}', $true)`];
    } else {
      cmd = 'unzip'; args = ['-o', '-q', jarPath, '-d', destDir];
    }
    execFile(cmd, args, { maxBuffer: 20 * 1024 * 1024, windowsHide: true }, err => err ? reject(err) : resolve());
  });
  // JVM 的 java.library.path 不递归子目录：把 .so/.dll/.dylib 平铺到根目录
  async function flatten(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'META-INF') { await fsp.rm(p, { recursive: true, force: true }); continue; }
        await flatten(p);
      } else if (/\.(so|dll|dylib|jnilib)$/i.test(e.name) && path.dirname(p) !== destDir) {
        try { await fsp.copyFile(p, path.join(destDir, e.name)); } catch {}
      }
    }
  }
  try { await flatten(destDir); } catch {}
  return { ok: true };
});

// ---------- IPC：启动游戏 ----------
ipcMain.handle('ec:spawn', async (e, { cmd, cwd }) => {
  if (gameProcess && !gameProcess.killed) {
    return { pid: gameProcess.pid, already: true };
  }
  let bin = cmd[0];
  // Windows 上用 javaw 避免弹出控制台黑框
  if (process.platform === 'win32' && /java(\.exe)?$/i.test(bin)) {
    bin = bin.replace(/java(\.exe)?$/i, 'javaw.exe');
    if (!fs.existsSync(bin) && !bin.includes(path.sep)) bin = cmd[0]; // PATH 里的由系统解析
  }
  let child;
  try {
    child = spawn(bin, cmd.slice(1), {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env }
    });
  } catch (err) {
    throw new Error('无法启动 Java：' + err.message);
  }
  gameProcess = child;
  let buf = '';
  const push = d => {
    const s = String(d);
    buf += s;
    if (buf.length > 100000) buf = buf.slice(-50000);
    send('ec:game-log', s);
  };
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  child.on('error', err => {
    send('ec:game-log', '\n[启动失败] ' + err.message + '\n');
    send('ec:game-exit', -1);
    gameProcess = null;
  });
  child.on('close', code => {
    send('ec:game-exit', code);
    gameProcess = null;
  });
  return { pid: child.pid };
});

ipcMain.handle('ec:game-running', () => !!(gameProcess && !gameProcess.killed));
