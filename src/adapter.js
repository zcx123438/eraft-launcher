// ecraft launcher - 平台适配层
// Electron 渲染进程：网络/Java/解压/进程全部委托主进程（无 CORS 限制）
// Capacitor / 浏览器：保留 WebView 实现
(function () {
  const isElectron = !!(window.process && window.process.versions && window.process.versions.node);

  if (isElectron) {
    const fs = require('fs');
    const fsp = require('fs/promises');
    const path = require('path');
    const crypto = require('crypto');
    let dlSeq = 0;
    const dlWaiters = new Map();
    window.ecNative.on('ec:net-progress', ({ id, got, total }) => {
      const cb = dlWaiters.get(id);
      if (cb && total) cb(got, total);
    });

    window.ECraftAdapter = {
      kind: 'electron',
      isElectron: true,
      platform: window.process.platform,
      sep: path.sep,
      join: (...p) => path.join(...p),
      dirname: path.dirname,
      async getEnv() { return await window.ecNative.invoke('ec:platform'); },

      async ensureDir(dir) { await fsp.mkdir(dir, { recursive: true }); },
      async exists(p) { try { await fsp.access(p); return true; } catch { return false; } },
      async writeFile(p, data) {
        await this.ensureDir(path.dirname(p));
        await fsp.writeFile(p, data);
      },
      async writeText(p, text) { await this.writeFile(p, Buffer.from(text, 'utf-8')); },
      async readFile(p) { return await fsp.readFile(p); },
      async readText(p) { return await fsp.readFile(p, 'utf-8'); },
      async readJSON(p) { return JSON.parse(await fsp.readFile(p, 'utf-8')); },
      async writeJSON(p, obj) { await this.writeText(p, JSON.stringify(obj, null, 2)); },
      async listDir(p) {
        try {
          const items = await fsp.readdir(p, { withFileTypes: true });
          return items.filter(i => i.isDirectory()).map(i => i.name);
        } catch { return []; }
      },

      // 网络：主进程执行，彻底避免 file:// 跨域失败
      async fetchJSON(urls) {
        return await window.ecNative.invoke('ec:net-json', { urls: Array.isArray(urls) ? urls : [urls] });
      },
      async fetchBuf(urls, onChunk) {
        // 小文件（JSON / 索引）走内存；大文件请用 download
        const id = 'dl' + (++dlSeq);
        if (onChunk) dlWaiters.set(id, onChunk);
        try {
          const tmp = path.join(require('os').tmpdir(), 'ecraft-' + id + '.tmp');
          await window.ecNative.invoke('ec:net-download', { urls: Array.isArray(urls) ? urls : [urls], dest: tmp, id });
          const b = await fsp.readFile(tmp);
          try { await fsp.unlink(tmp); } catch {}
          return b;
        } finally { dlWaiters.delete(id); }
      },
      async download(urls, dest, onChunk) {
        const id = 'dl' + (++dlSeq);
        if (onChunk) dlWaiters.set(id, onChunk);
        try {
          return await window.ecNative.invoke('ec:net-download', {
            urls: Array.isArray(urls) ? urls : [urls], dest, id
          });
        } finally { dlWaiters.delete(id); }
      },

      async unzipJar(jarPath, destDir) {
        return await window.ecNative.invoke('ec:unzip', { jarPath, destDir });
      },
      async md5hex(str) { return crypto.createHash('md5').update(str, 'utf8').digest('hex'); },

      async ensureJava(needMajor, gameRoot, onStatus) {
        return await window.ecNative.invoke('ec:java-ensure', { needMajor, gameRoot });
      },
      async javaProbe(p) { return await window.ecNative.invoke('ec:java-probe', p); },
      async pickJava() { return await window.ecNative.invoke('ec:pick-java'); },
      async spawnGame(cmd, cwd) { return await window.ecNative.invoke('ec:spawn', { cmd, cwd }); },
      onGameLog(cb) { window.ecNative.on('ec:game-log', d => cb(String(d))); },
      onGameExit(cb) { window.ecNative.on('ec:game-exit', code => cb(code)); },
      onJavaStatus(cb) { window.ecNative.on('ec:java-status', t => cb(String(t))); },
      win(action) { if (window.ecNative) window.ecNative.invoke('ec:window', action); },
      reveal(p) { return window.ecNative.invoke('ec:reveal', p); }
    };
  } else {
    const Cap = () => window.Capacitor && window.Capacitor.Plugins;
    const FS = () => { const p = Cap().Filesystem; if (!p) throw new Error('Filesystem 插件不可用'); return p; };
    const PLATFORM = (window.Capacitor && window.Capacitor.getPlatform) ? window.Capacitor.getPlatform() : 'android';
    const IS_IOS = PLATFORM === 'ios';
    const BASE = '.minecraft';
    const DIR = IS_IOS ? 'DOCUMENTS' : 'EXTERNAL';

    window.ECraftAdapter = {
      kind: 'web',
      isElectron: false,
      platform: PLATFORM,
      sep: '/',
      join: (...p) => p.join('/').replace(/\/+/g, '/'),
      dirname: p => p.split('/').slice(0, -1).join('/'),
      async getEnv() { return { platform: PLATFORM, isElectron: false, home: '/data', gameRoot: BASE }; },
      async ensureDir(dir) {
        const rel = dir.startsWith(BASE + '/') ? dir.slice(BASE.length + 1) : dir;
        try { await FS().mkdir({ path: rel, directory: DIR, recursive: true }); } catch {}
      },
      async exists(p) {
        const rel = p.startsWith(BASE + '/') ? p.slice(BASE.length + 1) : p;
        try { await FS().stat({ path: rel, directory: DIR }); return true; } catch { return false; }
      },
      async writeFile(p, data) {
        const rel = p.startsWith(BASE + '/') ? p.slice(BASE.length + 1) : p;
        const b64 = (window.bufToB64 = window.bufToB64 || ((u8) => {
          let s = ''; const CH = 0x8000;
          for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
          return btoa(s);
        }));
        const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
        await this.ensureDir(this.dirname(p));
        await FS().writeFile({ path: rel, directory: DIR, data: b64(u8) });
      },
      async writeText(p, t) { await this.writeFile(p, new TextEncoder().encode(t)); },
      async readFile(p) {
        const rel = p.startsWith(BASE + '/') ? p.slice(BASE.length + 1) : p;
        const r = await FS().readFile({ path: rel, directory: DIR });
        const bin = atob(r.data);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return u8;
      },
      async readText(p) { return new TextDecoder().decode(await this.readFile(p)); },
      async readJSON(p) { return JSON.parse(await this.readText(p)); },
      async writeJSON(p, o) { await this.writeText(p, JSON.stringify(o, null, 2)); },
      async listDir(p) {
        const rel = p.startsWith(BASE + '/') ? p.slice(BASE.length + 1) : p;
        try {
          const r = await FS().readdir({ path: rel, directory: DIR });
          return (r.files || []).filter(f => f.type === 'directory').map(f => f.name);
        } catch { return []; }
      },
      async unzipJar() {},
      async md5hex(str) { return window.jsMd5(str); },
      async fetchJSON(urls) {
        const list = Array.isArray(urls) ? urls : [urls];
        let last;
        for (const u of list) {
          try { const r = await fetch(u); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
          catch (e) { last = e; }
        }
        throw last;
      },
      async fetchBuf(urls, onChunk) {
        const list = Array.isArray(urls) ? urls : [urls];
        let last;
        for (const u of list) {
          try {
            const res = await fetch(u);
            if (!res.ok) throw new Error(`HTTP ${res.status} ${u}`);
            const total = Number(res.headers.get('content-length')) || 0;
            const reader = res.body.getReader();
            const chunks = []; let got = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value); got += value.length;
              if (onChunk && total) onChunk(got, total);
            }
            const all = new Uint8Array(got);
            let off = 0;
            for (const c of chunks) { all.set(c, off); off += c.length; }
            return all;
          } catch (e) { last = e; }
        }
        throw last || new Error('下载失败');
      },
      async download(urls, dest, onChunk) {
        const buf = await this.fetchBuf(urls, onChunk);
        await this.writeFile(dest, buf);
        return { size: buf.length, path: dest };
      },
      async ensureJava() { return null; },
      async javaProbe() { return 0; },
      async pickJava() { return null; },
      async spawnGame(versionId, username) {
        if (IS_IOS) throw new Error('iOS 端暂不支持内置启动：请用 PojavLauncher iOS 侧载，游戏文件在「文件」App → ecraft launcher → .minecraft');
        const g = Cap().EcraftGame;
        if (!g) throw new Error('原生游戏引擎不可用（请更新安装包）');
        return await g.launch({ versionId, username: username || 'Steve' });
      },
      async gameDir() {
        const g = Cap().EcraftGame;
        if (!g) return null;
        try { return (await g.gameDir()).path; } catch { return null; }
      },
      onGameLog() {}, onGameExit() {}, onJavaStatus() {},
      win() {}, reveal() {}
    };
  }
})();
