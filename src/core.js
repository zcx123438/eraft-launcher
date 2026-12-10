// ecraft launcher - 启动器内核（跨平台）
// 网络全部经 adapter（Electron 下走主进程，无 CORS 限制；镜像优先 + 官方回退）
(function () {
  const MIRROR = 'https://bmclapi2.bangbang93.com';
  const OFFICIAL_MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';

  function mapUrl(url, mirror) {
    if (!mirror || !url) return url;
    if (url.includes('resources.download.minecraft.net')) return url.replace('https://resources.download.minecraft.net', MIRROR + '/assets');
    if (url.includes('libraries.minecraft.net')) return url.replace('https://libraries.minecraft.net', MIRROR + '/maven');
    if (url.includes('launchermeta.mojang.com') || url.includes('piston-meta.mojang.com') || url.includes('piston-data.mojang.com')) {
      return url.replace(/^https:\/\/(launchermeta|piston-meta|piston-data)\.mojang\.com/, MIRROR);
    }
    return url;
  }
  function osName(p) { return p === 'win32' ? 'windows' : p === 'darwin' ? 'osx' : 'linux'; }
  function libPathOf(lib) {
    const d = lib.downloads && lib.downloads.artifact;
    if (d && d.path) return d.path;
    const parts = lib.name.split(':');
    return `${parts[0].replace(/\./g, '/')}/${parts[1]}/${parts[2]}/${parts[1]}-${parts[2]}.jar`;
  }
  function fill(s, m) { return String(s).replace(/\$\{(\w+)\}/g, (x, k) => (k in m ? m[k] : x)); }

  // 标准 Mojang rules 判定
  function ruleMatch(rules, platform) {
    if (!rules || !rules.length) return true;
    const os = osName(platform);
    let allowed = false;
    for (const r of rules) {
      if (r.os) {
        if (r.os.name && r.os.name !== os) continue;
        if (r.os.version && !new RegExp(r.os.version).test('10.0.0')) continue;
        if (r.os.arch && r.os.arch !== 'x86') continue;
      }
      if (r.features && Object.keys(r.features).length) continue; // demo / 自定义分辨率：不启用
      allowed = r.action === 'allow';
    }
    return allowed;
  }
  function expandArgs(arr, subs, platform) {
    const out = [];
    for (const a of arr || []) {
      if (typeof a === 'string') { out.push(fill(a, subs)); continue; }
      if (a && Array.isArray(a.value) && ruleMatch(a.rules, platform)) {
        for (const v of a.value) out.push(fill(String(v), subs));
      }
    }
    return out;
  }

  async function jfetch(core, url) {
    const urls = core.mirrorEnabled ? [mapUrl(url, true), url] : [url];
    return await window.ECraftAdapter.fetchJSON(urls);
  }
  function dlCandidates(core, url) {
    return core.mirrorEnabled ? [mapUrl(url, true), url] : [url];
  }
  // 版本所需 Java 主版本
  function needJava(json) {
    if (json.javaVersion && json.javaVersion.majorVersion) return json.javaVersion.majorVersion;
    const m = String(json.id || '').match(/^1\.(\d+)/);
    if (m) { const n = +m[1]; return n >= 20 ? 21 : n >= 18 ? 17 : n >= 17 ? 16 : 8; }
    return 8;
  }

  window.ECraftCore = {
    mirrorEnabled: true,

    async fetchJSON(url) { return await jfetch(this, url); },

    async getVersions() {
      const manifest = await jfetch(this, OFFICIAL_MANIFEST).catch(async () => {
        const res = await fetch(`${MIRROR}/mc/game/version_manifest_v2.json`);
        return await res.json();
      });
      const list = manifest.versions || [];
      return {
        latest: manifest.latest || {},
        release: list.filter(v => v.type === 'release'),
        snapshot: list.filter(v => v.type === 'snapshot'),
        old: list.filter(v => v.type === 'old_beta' || v.type === 'old_alpha')
      };
    },

    ruleOk(lib, platform) { return ruleMatch(lib.rules, platform); },

    // 拉取并递归合并 inheritsFrom（Forge / 老版本继承）
    async fetchVersionJson(id, depth = 0) {
      if (depth > 6) throw new Error('版本继承链过深');
      const vs = await this.getVersions();
      const meta = [...vs.release, ...vs.snapshot, ...vs.old].find(v => v.id === id);
      if (!meta) throw new Error(`未找到版本 ${id}`);
      let json = await jfetch(this, meta.url);
      if (!json.inheritsFrom) return json;
      const parent = await this.fetchVersionJson(json.inheritsFrom, depth + 1);
      const merged = JSON.parse(JSON.stringify(parent));
      merged.inheritsFrom = null;
      merged.id = id;
      merged.type = json.type || parent.type;
      merged.mainClass = json.mainClass || parent.mainClass;
      merged.javaVersion = json.javaVersion || parent.javaVersion;
      if (json.minecraftArguments && parent.minecraftArguments) merged.minecraftArguments = parent.minecraftArguments + ' ' + json.minecraftArguments;
      else if (json.minecraftArguments) merged.minecraftArguments = json.minecraftArguments;
      if (parent.arguments || json.arguments) {
        merged.arguments = {
          game: [...((parent.arguments && parent.arguments.game) || []), ...((json.arguments && json.arguments.game) || [])],
          jvm: [...((parent.arguments && parent.arguments.jvm) || []), ...((json.arguments && json.arguments.jvm) || [])]
        };
      }
      merged.libraries = [...(json.libraries || []), ...(parent.libraries || [])];
      merged.assetIndex = json.assetIndex || parent.assetIndex;
      merged.assets = json.assets || parent.assets;
      merged.downloads = json.downloads || parent.downloads;
      if (json.jar) merged.jar = json.jar;
      return merged;
    },

    // 安装一个版本：客户端 jar + 依赖库 + natives + 资源文件，全部真实落盘
    async install(id, adapter, gameRoot, onProgress) {
      const P = (stage, done, total, text) => onProgress && onProgress({ stage, done, total, text: text || '' });
      const self = this;
      P('解析版本', 0, 1, id);
      const json = await this.fetchVersionJson(id);
      const vdir = adapter.join(gameRoot, 'versions', id);
      await adapter.ensureDir(vdir);
      await adapter.writeJSON(adapter.join(vdir, `${id}.json`), json);

      const jarId = json.jar || id;
      const jarDir = jarId === id ? vdir : adapter.join(gameRoot, 'versions', jarId);
      const clientJarPath = adapter.join(jarDir, `${jarId}.jar`);
      const officialClient = json.downloads && json.downloads.client && json.downloads.client.url;

      // 1. 客户端 jar
      if (!(await adapter.exists(clientJarPath))) {
        P('下载客户端', 0, 1, jarId);
        const urls = this.mirrorEnabled
          ? [`${MIRROR}/version/${jarId}/client`, officialClient].filter(Boolean)
          : [officialClient].filter(Boolean);
        if (!urls.length) throw new Error('无法获取客户端下载地址');
        try { await adapter.download(urls, clientJarPath, (d, t) => P('下载客户端', d, t, jarId)); }
        catch (e) { throw new Error('客户端 jar 下载失败：' + e.message); }
      }
      if (!(await adapter.exists(clientJarPath))) throw new Error('客户端 jar 未落盘');

      // 2. 依赖库 + natives
      const libs = (json.libraries || []).filter(l => ruleMatch(l.rules, adapter.platform));
      const libPaths = [];
      let doneLibs = 0, failedLibs = 0;
      const nativesId = { windows: 'natives-windows', osx: 'natives-macos', linux: 'natives-linux' }[osName(adapter.platform)];
      const nativesDir = adapter.join(vdir, 'natives');
      for (const lib of libs) {
        const d = lib.downloads && lib.downloads.artifact;
        // 现代版本（1.19+）把 natives 作为独立库条目：name 带 :natives-<平台> 后缀
        // 这些 jar 要解压到 -Djava.library.path 目录，且不进 classpath
        const isNativeEntry = /:natives-[a-z0-9-]+(?::|$)/i.test(String(lib.name || ''))
          || (d && d.path && /-natives-[a-z0-9-]+\.jar$/i.test(d.path));
        // natives jar 必须同时进 classpath（LWJGL 3 从 classpath 自提取动态库）
        const nativeJarDest = (isNativeEntry && d && d.path)
          ? adapter.join(gameRoot, 'libraries', d.path) : null;
        if (nativeJarDest) {
          if (!(await adapter.exists(nativeJarDest))) {
            try { await adapter.download(dlCandidates(this, d.url), nativeJarDest); } catch {}
          }
          // 额外解压一份到 natives 目录（java.library.path 兜底）
          if (adapter.kind === 'electron' && await adapter.exists(nativeJarDest)) {
            try { await adapter.unzipJar(nativeJarDest, nativesDir); } catch {}
          }
        }
        if (d && d.path) {
          const dest = adapter.join(gameRoot, 'libraries', d.path);
          libPaths.push(dest);
          if (!(await adapter.exists(dest))) {
            try { await adapter.download(dlCandidates(this, d.url), dest); }
            catch { failedLibs++; }
          }
        } else if (lib.url && lib.name) {
          // 极老版本：按 maven 坐标拼
          const p = libPathOf(lib);
          const dest = adapter.join(gameRoot, 'libraries', p);
          libPaths.push(dest);
          if (!(await adapter.exists(dest))) {
            try { await adapter.download(dlCandidates(this, lib.url + p.replace(/^\/+/, '')), dest); }
            catch { failedLibs++; }
          }
        }
        // natives（仅桌面端）
        const cls = lib.downloads && lib.downloads.classifiers;
        if (cls && adapter.kind === 'electron') {
          const keys = [nativesId, nativesId === 'natives-macos' ? 'natives-osx' : null, 'natives-' + osName(adapter.platform)].filter(Boolean);
          const c = keys.map(k => cls[k]).find(Boolean);
          if (c && c.path) {
            const nDest = adapter.join(gameRoot, 'libraries', c.path);
            if (!(await adapter.exists(nDest))) {
              try { await adapter.download(dlCandidates(this, c.url), nDest); } catch {}
            }
            if (await adapter.exists(nDest)) {
              try { await adapter.unzipJar(nDest, nativesDir); } catch {}
            }
          }
        }
        doneLibs++;
        P('下载依赖库', doneLibs, libs.length, `${doneLibs}/${libs.length}`);
      }

      // 3. 资源索引 + 对象
      let assetsIndexName = json.assets;
      const assetIndex = json.assetIndex;
      if (assetIndex) {
        assetsIndexName = json.assets || assetIndex.id;
        const idxPath = adapter.join(gameRoot, 'assets', 'indexes', `${assetsIndexName}.json`);
        P('下载资源索引', 0, 1, assetsIndexName);
        let index;
        if (await adapter.exists(idxPath)) index = await adapter.readJSON(idxPath);
        else {
          index = await jfetch(this, assetIndex.url);
          await adapter.writeJSON(idxPath, index);
        }
        const objects = Object.values(index.objects || {});
        let doneA = 0, failA = 0, cursor = 0;
        const CONC = 12;
        async function worker() {
          while (cursor < objects.length) {
            const obj = objects[cursor++];
            const h2 = obj.hash.slice(0, 2);
            const dest = adapter.join(gameRoot, 'assets', 'objects', h2, obj.hash);
            if (!(await adapter.exists(dest))) {
              const u = `https://resources.download.minecraft.net/${h2}/${obj.hash}`;
              try { await adapter.download(dlCandidates(self, u), dest); }
              catch { failA++; }
            }
            doneA++;
            if (doneA % 10 === 0 || doneA === objects.length) P('下载资源文件', doneA, objects.length, `${doneA}/${objects.length}`);
          }
        }
        await Promise.all(Array.from({ length: Math.min(CONC, objects.length) }, worker));
        if (failA) P('资源文件', objects.length, objects.length, `${failA} 个下载失败（不影响启动）`);
      }

      P('安装完成', 1, 1, id);
      return {
        id, vdir, jarPath: clientJarPath, libPaths, assetsIndexName, json,
        needJava: needJava(json), failedLibs
      };
    },

    async offlineUUID(name, adapter) {
      let hex = null;
      if (adapter && adapter.md5hex) hex = await adapter.md5hex('OfflinePlayer:' + name);
      else if (window.jsMd5) hex = window.jsMd5('OfflinePlayer:' + name);
      if (!hex) throw new Error('无法计算离线 UUID');
      const h = hex.split('');
      h[12] = '3'; h[16] = '8';
      return [h.slice(0, 8).join(''), h.slice(8, 12).join(''), h.slice(12, 16).join(''), h.slice(16, 20).join(''), h.slice(20, 32).join('')].join('-');
    },

    // 构建启动命令（补齐所有 Mojang 占位符、展开 rules 参数）
    async buildCommand(installResult, adapter, gameRoot, opts) {
      const { json, jarPath, libPaths, assetsIndexName, vdir } = installResult;
      const isWin = adapter.platform === 'win32';
      const sep = isWin ? ';' : ':';
      const nativesDir = adapter.join(vdir, 'natives');
      const assetsRoot = adapter.join(gameRoot, 'assets');
      const uuid = opts.uuid || await this.offlineUUID(opts.username, adapter);
      const classpath = [...libPaths, jarPath].join(sep);
      const subs = {
        auth_player_name: opts.username,
        auth_uuid: uuid,
        auth_access_token: opts.accessToken || uuid,
        auth_xuid: opts.xuid || '0',
        clientid: 'ecraft-launcher',
        user_type: 'offline',
        version_name: json.id,
        version_type: json.type || 'release',
        game_directory: gameRoot,
        assets_root: assetsRoot,
        assets_index_name: assetsIndexName || json.assets,
        game_assets: adapter.join(assetsRoot, 'virtual', 'legacy'),
        natives_directory: nativesDir,
        launcher_name: 'ecraft launcher',
        launcher_version: '2.3.0',
        library_directory: adapter.join(gameRoot, 'libraries'),
        classpath_separator: sep,
        primary_jar: jarPath,
        classpath,
        user_properties: '{}',
        resolution_width: String(opts.width || 854),
        resolution_height: String(opts.height || 480)
      };

      let jvmArgs;
      if (json.arguments && json.arguments.jvm) {
        jvmArgs = expandArgs(json.arguments.jvm, subs, adapter.platform);
        // 兜底：若版本 JSON 没带 -cp，手动补
        if (!jvmArgs.includes('-cp') && !jvmArgs.some(a => a === classpath)) {
          jvmArgs.push('-cp', classpath);
        }
      } else {
        jvmArgs = ['-Djava.library.path=' + nativesDir, '-cp', classpath];
      }
      if (!jvmArgs.some(a => String(a).startsWith('-Djava.library.path'))) {
        jvmArgs.unshift('-Djava.library.path=' + nativesDir);
      }
      const mem = opts.memoryMB || 2048;
      const cmd = [
        opts.javaPath || 'java',
        `-Xmx${mem}M`, `-Xms${Math.min(512, mem)}M`,
        ...jvmArgs,
        json.mainClass
      ];

      let gameArgs;
      if (json.arguments && json.arguments.game) gameArgs = expandArgs(json.arguments.game, subs, adapter.platform);
      else if (json.minecraftArguments) gameArgs = json.minecraftArguments.split(' ').map(a => fill(a, subs));
      else gameArgs = [];
      // 现代版本未带自定义分辨率规则时，补默认窗口尺寸
      if (!gameArgs.includes('--width')) gameArgs.push('--width', subs.resolution_width, '--height', subs.resolution_height);
      return [...cmd, ...gameArgs];
    },

    // 启动游戏（桌面端）：安装 -> 自动准备 Java -> 构建命令 -> 拉起进程
    async launch(id, adapter, gameRoot, opts, onProgress, onLog, onStatus) {
      if (adapter.kind !== 'electron') throw new Error('此平台不支持直接启动，请使用桌面端');
      const P = (s, d, t, x) => onProgress && onProgress({ stage: s, done: d, total: t, text: x || '' });
      P('检查游戏文件', 0, 1, id);
      const info = await this.install(id, adapter, gameRoot, onProgress);

      P('准备 Java 运行环境', 0, 1, '检测中…');
      const java = await adapter.ensureJava(info.needJava, gameRoot);
      if (!java || !java.path) throw new Error('无法准备 Java 运行环境，请在「设置」里手动指定 java 路径');
      opts.javaPath = java.path;
      onLog && onLog(`Java ${java.major}：${java.path}`);
      if (info.failedLibs) onLog && onLog(`注意：${info.failedLibs} 个依赖库下载失败，若启动报错请检查网络后重试`);

      const cmd = await this.buildCommand(info, adapter, gameRoot, opts);
      onLog && onLog('$ ' + cmd.join(' '));
      if (cmd.some(a => /\$\{\w+\}/.test(String(a)))) {
        onLog && onLog('[警告] 启动参数存在未替换占位符，可能导致启动失败');
      }
      const r = await adapter.spawnGame(cmd, gameRoot);
      return { ...r, cmd };
    }
  };
})();
