// ecraft launcher - 主进程网络层（纯 Node，无 CORS 限制、跟随重定向、支持进度）
// 渲染进程通过 IPC 调用，彻底绕开 file:// 页面的跨域限制
const https = require('https');
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');

const UA = 'ecraft-launcher/2.3.0 (+https://github.com/zcx123438/eraft-launcher)';

function rawRequest(url, opts = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('非法 URL: ' + url)); }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(u, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        'Accept': '*/*',
        'Accept-Encoding': 'gzip, deflate',
        ...(opts.headers || {})
      },
      timeout: opts.timeout || 45000
    }, res => {
      const code = res.statusCode;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && redirects < 8) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, url).toString(); }
        catch { return reject(new Error('重定向地址非法: ' + res.headers.location)); }
        return resolve(rawRequest(next, opts, redirects + 1));
      }
      if (code < 200 || code >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${code} ${url}`));
      }
      let stream = res;
      const enc = (res.headers['content-encoding'] || '').toLowerCase();
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      resolve({ stream, headers: res.headers, status: code });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时: ' + url)));
    req.on('error', reject);
    req.end();
  });
}

async function getBuffer(url, onProgress, opts = {}) {
  const { stream, headers } = await rawRequest(url, opts);
  const total = Number(headers['content-length']) || 0;
  const chunks = [];
  let got = 0;
  return await new Promise((resolve, reject) => {
    stream.on('data', c => {
      chunks.push(c); got += c.length;
      if (onProgress) onProgress(got, total);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

async function getText(url, opts = {}) {
  const b = await getBuffer(url, null, opts);
  return b.toString('utf-8');
}

async function getJSON(url, opts = {}) {
  return JSON.parse(await getText(url, opts));
}

// 直接把远程文件写到磁盘（大文件不经 IPC 传输，最省内存）
async function download(url, dest, onProgress, opts = {}) {
  const { stream, headers } = await rawRequest(url, { ...opts, timeout: opts.timeout || 120000 });
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  const total = Number(headers['content-length']) || 0;
  let got = 0;
  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(tmp);
    stream.on('data', c => {
      got += c.length;
      if (onProgress) onProgress(got, total);
    });
    stream.on('error', e => { ws.destroy(); reject(e); });
    ws.on('finish', resolve);
    ws.on('error', reject);
    stream.pipe(ws);
  });
  await fsp.rename(tmp, dest);
  return { size: got, path: dest };
}

// 依次尝试多个候选地址（镜像 -> 官方），任一成功即返回
async function downloadAny(urls, dest, onProgress) {
  let lastErr;
  for (const u of urls.filter(Boolean)) {
    try { return await download(u, dest, onProgress); }
    catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('所有下载地址均失败');
}

async function jsonAny(urls) {
  let lastErr;
  for (const u of urls.filter(Boolean)) {
    try { return await getJSON(u); }
    catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('所有 JSON 地址均失败');
}

module.exports = { getBuffer, getText, getJSON, download, downloadAny, jsonAny, UA };
