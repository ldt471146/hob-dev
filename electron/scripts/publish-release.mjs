// 把一次构建的产物发到 GitHub Releases（应用内更新读的就是这里）。
//
//   node scripts/publish-release.mjs                 # 发 v<electron/package.json 的 version>
//   node scripts/publish-release.mjs --dry-run       # 只打印要做的事
//   node scripts/publish-release.mjs --tag v1.24.1 --dir out --notes-file notes.md
//
// 默认上传 Windows x64 的两个文件（安装器 + 轻量运行时包）和 SHA256SUMS.txt；--mac 再加上 macOS 的
// dmg / zip。SHA256SUMS.txt 会按实际文件补齐/校正（应用内更新靠它校验下载的包）。
//
// 幂等：release 已存在就复用；同名 asset 已存在就先删再传。
// 凭据：GITHUB_TOKEN / GH_TOKEN，或 --token-file（默认 $HOB_HOME 或 ~/.hob 下的 plugin-data/github/auth.json，
// 过期且带 refreshToken 时用 refresh_token 换新的并写回，权限 0600）。任何情况下都不打印 token。
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { chmod, rename, writeFile } from "node:fs/promises";
import https from "node:https";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const electronRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
// Hob 的 GitHub 插件用的 OAuth App client id（公开值，不是密钥）；refresh 时 GitHub 要它。
const DEFAULT_CLIENT_ID = "Iv23liZVDEIT17Ex36pI";
const API = "https://api.github.com";
const UPLOAD = "https://uploads.github.com";
const USER_AGENT = "hob-release-publisher";

const { values: args } = parseArgs({
  options: {
    repo: { type: "string" },
    tag: { type: "string" },
    dir: { type: "string" },
    name: { type: "string" },
    "notes-file": { type: "string" },
    "token-file": { type: "string" },
    "client-id": { type: "string" },
    mac: { type: "boolean", default: false },
    draft: { type: "boolean", default: false },
    prerelease: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    "allow-repo-mismatch": { type: "boolean", default: false },
  },
});

const pkg = JSON.parse(readFileSync(join(electronRoot, "package.json"), "utf8"));
const version = pkg.version;
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error(`electron/package.json 的版本不是稳定的 x.y.z：${version}`);
const rootPkgVersion = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version;
if (rootPkgVersion !== version) throw new Error(`两个 package.json 版本不一致：根 ${rootPkgVersion}，electron ${version}`);

const tag = args.tag ?? `v${version}`;
if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) throw new Error(`tag 必须是 v<x.y.z>：${tag}`);
if (tag.slice(1) !== version) throw new Error(`tag ${tag} 和 electron/package.json 的版本 ${version} 不一致`);

const repo = args.repo ?? pkg.hobReleaseRepo;
if (!/^[\w-]+\/[\w.-]+$/.test(repo)) throw new Error(`发布仓库名无效：${repo}`);
const builderYml = readFileSync(join(electronRoot, "electron-builder.yml"), "utf8");
const publishBlock = /^publish:\s*\n((?:\s+\w+:.*\n)+)/m.exec(builderYml)?.[1] ?? "";
const owner = /^\s+owner:\s*(\S+)\s*$/m.exec(publishBlock)?.[1];
const builderRepo = /^\s+repo:\s*(\S+)\s*$/m.exec(publishBlock)?.[1];
if (`${owner}/${builderRepo}` !== repo && !args["allow-repo-mismatch"]) {
  throw new Error(`electron-builder.yml 的 publish（${owner}/${builderRepo}）和 hobReleaseRepo（${repo}）不一致：应用内更新读 hobReleaseRepo，pack 出来的 app-update.yml 读 publish，两个必须一样`);
}

const outDir = args.dir ? resolve(process.cwd(), args.dir) : join(electronRoot, "out");
const sumsName = "SHA256SUMS.txt";
const wanted = [
  `Hob-${version}-win-x64-setup.exe`,
  ...(args.mac ? [`Hob-${version}-arm64.dmg`, `Hob-${version}-arm64-mac.zip`] : []),
];
// 轻量运行时包名里带 shellCompat 指纹，从构建产物里认。
const runtimeZips = existsSync(outDir)
  ? readdirSync(outDir).filter(name => new RegExp(`^Hob-${version.replace(/\./g, "\\.")}(-win-x64|-arm64)?-runtime-[0-9a-f]{12}\\.zip$`).test(name))
  : [];
if (!args.mac) {
  const winRuntime = runtimeZips.filter(name => name.includes("-win-x64-runtime-"));
  if (winRuntime.length !== 1) throw new Error(`需要且只需要一个 Windows 运行时包，实际找到 ${winRuntime.length} 个：${runtimeZips.join(", ") || "无"}`);
  wanted.push(winRuntime[0]);
} else {
  const macRuntime = runtimeZips.filter(name => !name.includes("-win-x64-runtime-"));
  if (macRuntime.length !== 1) throw new Error(`需要且只需要一个 macOS 运行时包，实际找到 ${macRuntime.length} 个：${runtimeZips.join(", ") || "无"}`);
  wanted.push(macRuntime[0]);
}
const files = wanted.map(name => join(outDir, name));
for (const file of files) {
  if (!existsSync(file) || !statSync(file).isFile() || !statSync(file).size) throw new Error(`产物不存在或是空的：${file}`);
}
const sumsPath = join(outDir, sumsName);

const log = (...parts) => console.log(...parts);
const mib = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

function sha256File(file) {
  return new Promise((accept, reject) => {
    const hash = createHash("sha256");
    createReadStream(file).on("data", chunk => hash.update(chunk)).on("error", reject)
      .on("end", () => accept(hash.digest("hex")));
  });
}

// 读现有 manifest，按实际文件校正我们要发的这几行（别的行原样保留），有变化才写回。
async function syncSums() {
  const entries = new Map();
  let original = "";
  if (existsSync(sumsPath)) {
    original = readFileSync(sumsPath, "utf8");
    for (const line of original.split(/\r?\n/)) {
      const match = /^([\da-f]{64})[ \t]+\*?(.+)$/i.exec(line);
      if (!match) continue;
      const name = match[2].trim();
      if (entries.has(name)) throw new Error(`${sumsName} 里 ${name} 出现了两次，应用内更新会直接报错`);
      entries.set(name, match[1].toLowerCase());
    }
  }
  for (const file of files) {
    const name = basename(file);
    const actual = await sha256File(file);
    const listed = entries.get(name);
    if (listed === actual) {
      log(`  sha256 已对得上：${name}  ${actual}`);
    } else {
      log(`  ${listed ? "sha256 不一致，已改正" : "补进 manifest"}：${name}  ${actual}${listed ? `（原来是 ${listed}）` : ""}`);
      entries.set(name, actual);
    }
  }
  const text = [...entries].map(([name, hash]) => `${hash}  ${name}`).join("\n") + "\n";
  if (text === original) return false;
  if (!args["dry-run"]) {
    await writeFile(`${sumsPath}.tmp`, text, { mode: 0o644 });
    await rename(`${sumsPath}.tmp`, sumsPath);
  }
  log(`  ${sumsName} ${args["dry-run"] ? "将" : "已"}更新（${entries.size} 行）`);
  return true;
}

function request(url, { method = "GET", token, headers = {}, body } = {}) {
  return new Promise((accept, reject) => {
    const req = https.request(url, {
      method,
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/vnd.github+json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 的响应体 */ }
        accept({ status: res.statusCode, json, text });
      });
    });
    req.on("error", reject);
    req.setTimeout(120_000, () => req.destroy(new Error(`${method} ${url} 超时`)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function api(path, options = {}) {
  const { status, json, text } = await request(`${API}${path}`, options);
  if (status >= 400) {
    // 只回状态码和 GitHub 的 message，不碰请求头（里面有 token）。
    const detail = json?.message ?? text.slice(0, 300);
    const error = new Error(`${options.method ?? "GET"} ${path} -> HTTP ${status}：${detail}`);
    error.status = status;
    throw error;
  }
  return json;
}

function uploadAsset(url, file, token) {
  const total = statSync(file).size;
  return new Promise((accept, reject) => {
    const req = https.request(url, {
      method: "POST",
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/vnd.github+json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/octet-stream",
        "content-length": String(total),
      },
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* 忽略 */ }
        if (res.statusCode >= 400) return reject(new Error(`上传 ${file} 失败：HTTP ${res.statusCode}：${json?.message ?? text.slice(0, 300)}`));
        accept(json);
      });
    });
    let sent = 0, lastLog = 0;
    const started = Date.now();
    createReadStream(file)
      .on("data", chunk => {
        sent += chunk.length;
        const now = Date.now();
        if (now - lastLog >= 3000) {
          lastLog = now;
          const rate = sent / Math.max(1, now - started) * 1000;
          log(`  上传中 ${mib(sent)} / ${mib(total)}（${(sent / total * 100).toFixed(0)}%，${mib(rate)}/s）`);
        }
      })
      .on("error", reject)
      .pipe(req);
    req.on("error", reject);
    req.setTimeout(600_000, () => req.destroy(new Error(`上传 ${file} 超时`)));
  });
}

function loadToken() {
  const env = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
  if (env) return { token: env, source: "环境变量 GITHUB_TOKEN" };
  const hobHome = process.env.HOB_HOME?.trim() || join(homedir(), ".hob");
  const file = args["token-file"] || process.env.HOB_GITHUB_AUTH || join(hobHome, "plugin-data", "github", "auth.json");
  if (!existsSync(file)) throw new Error(`没有凭据：设置 GITHUB_TOKEN，或让 ${file} 存在（GitHub 插件登录后就有）`);
  const record = JSON.parse(readFileSync(file, "utf8"));
  if (typeof record?.accessToken !== "string" || !record.accessToken) throw new Error(`${file} 里没有 accessToken`);
  const expired = typeof record.expiresAt === "number" && Date.now() >= record.expiresAt - 5 * 60 * 1000;
  if (!expired) return { token: record.accessToken, source: `${file}（有效期到 ${new Date(record.expiresAt).toISOString()}）` };
  if (typeof record.refreshToken !== "string" || !record.refreshToken) throw new Error(`${file} 里的 accessToken 已过期，也没有 refreshToken，请在 GitHub 插件里重新登录`);
  return { refresh: { file, record }, source: file };
}

async function refreshToken({ file, record }) {
  const clientId = args["client-id"] || process.env.HOB_GITHUB_CLIENT_ID || DEFAULT_CLIENT_ID;
  const body = new URLSearchParams({ client_id: clientId, grant_type: "refresh_token", refresh_token: record.refreshToken }).toString();
  const { status, json } = await request("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) },
    body,
  });
  if (status >= 400 || !json?.access_token) throw new Error(`刷新 GitHub 令牌失败：HTTP ${status} ${json?.error ?? ""} ${json?.error_description ?? ""}`.trim());
  const updated = {
    ...record,
    accessToken: json.access_token,
    refreshToken: json.refresh_token || record.refreshToken,
    ...(Number.isFinite(Number(json.expires_in)) ? { expiresAt: Date.now() + Number(json.expires_in) * 1000 } : {}),
    ...(Number.isFinite(Number(json.refresh_token_expires_in)) ? { refreshTokenExpiresAt: Date.now() + Number(json.refresh_token_expires_in) * 1000 } : {}),
  };
  // refresh token 是一次性的：换到新的必须写回，否则下次和插件都登不上。
  const tmp = `${file}.tmp.${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  log(`令牌已过期，已用 refresh_token 换新并写回 ${file}（新有效期到 ${new Date(updated.expiresAt).toISOString()}）`);
  return updated.accessToken;
}

async function main() {
  log(`仓库 ${repo}，tag ${tag}，产物目录 ${outDir}`);
  for (const file of files) log(`  ${basename(file)}  ${statSync(file).size} B`);
  log("校验/补齐 SHA256SUMS.txt：");
  const sumsChanged = await syncSums();
  const uploads = [...files, sumsPath];
  if (args["dry-run"]) {
    log("--dry-run：以上只是计划，没有请求 GitHub。");
    return;
  }
  if (!sumsChanged && !existsSync(sumsPath)) throw new Error(`${sumsName} 没生成出来`);

  const auth = loadToken();
  const token = auth.refresh ? await refreshToken(auth.refresh) : auth.token;
  log(`凭据：${auth.source}（不打印令牌）`);
  const me = await api("/user", { token });
  log(`已登录 GitHub：${me.login}`);

  let release = null;
  try {
    release = await api(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { token });
    log(`release ${tag} 已存在（id ${release.id}），复用：${release.html_url}`);
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (!release) {
    const body = args["notes-file"] ? readFileSync(join(process.cwd(), args["notes-file"]), "utf8") : undefined;
    release = await api(`/repos/${repo}/releases`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tag_name: tag,
        target_commitish: process.env.HOB_RELEASE_COMMIT || undefined,
        name: args.name ?? `Hob ${version}`,
        body: body ?? `Hob ${version} 桌面版（Windows x64 安装包 + 轻量运行时包）。`,
        draft: args.draft,
        prerelease: args.prerelease,
      }),
    });
    log(`已创建 release ${tag}（id ${release.id}）：${release.html_url}`);
  }

  const existing = await api(`/repos/${repo}/releases/${release.id}/assets?per_page=100`, { token });
  const byName = new Map(existing.map(asset => [asset.name, asset]));
  for (const file of uploads) {
    const name = basename(file);
    const old = byName.get(name);
    if (old) {
      await api(`/repos/${repo}/releases/assets/${old.id}`, { method: "DELETE", token });
      log(`  删除同名旧 asset：${name}（id ${old.id}）`);
    }
    const started = Date.now();
    const asset = await uploadAsset(`${UPLOAD}/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`, file, token);
    const local = statSync(file).size;
    if (asset?.size !== local) throw new Error(`上传后大小不一致：${name} 本地 ${local} B，GitHub ${asset?.size} B`);
    log(`  上传完成 ${name}：${local} B（${mib(local)}），${((Date.now() - started) / 1000).toFixed(1)}s`);
    log(`    ${asset.browser_download_url}`);
  }
  const final = await api(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { token });
  log(`release ${tag} 现在有 ${final.assets.length} 个 asset：`);
  for (const asset of final.assets) log(`  ${asset.name}  ${asset.size} B  ${asset.browser_download_url}`);
  log(`发布页：${final.html_url}`);
}

await main();
