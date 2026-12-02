/**
 * 准备指定架构的 Electron 运行时（供交叉打包用）。
 *
 * 背景：electron-builder.yml 里 electronDist 指向 node_modules/electron/dist，
 * 那是 `npm install` 时按**本机架构**下载的一份。要出另一架构的包，
 * 必须有一份对应架构的运行时，否则打出来的包「名字是 x64、里面是 arm64」，
 * 启动直接报 Bad CPU type in executable。
 *
 * 用法：
 *   node scripts/prep-electron-arch.mjs x64
 *   node scripts/prep-electron-arch.mjs arm64
 *
 * 产物：build/electron-<arch>/{Electron.app,version,...}
 * 版本号自动对齐 node_modules/electron，避免运行时与主进程 ABI 不匹配。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arch = process.argv[2];

if (!arch || !['x64', 'arm64'].includes(arch)) {
  console.error('用法：node scripts/prep-electron-arch.mjs <x64|arm64>');
  process.exit(1);
}

/** 版本必须与 node_modules 里的一致：主进程代码是按这个版本编译的 */
function electronVersion() {
  const p = path.join(ROOT, 'node_modules', 'electron', 'package.json');
  if (!fs.existsSync(p)) {
    console.error('✗ 找不到 node_modules/electron，请先 npm install');
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(p, 'utf8')).version;
}

const version = electronVersion();
const destDir = path.join(ROOT, 'build', `electron-${arch}`);
const marker = path.join(destDir, 'version');

/** 已存在且版本对得上就跳过 —— 重复下载 119 MB 没有意义 */
if (fs.existsSync(marker)) {
  const have = fs.readFileSync(marker, 'utf8').trim();
  if (have === version) {
    console.log(`✓ 已就绪：build/electron-${arch}（v${version}）`);
    process.exit(0);
  }
  console.log(`· 版本不符（${have} ≠ ${version}），重新下载`);
  fs.rmSync(destDir, { recursive: true, force: true });
}

const file = `electron-v${version}-darwin-${arch}.zip`;
/** 镜像优先（国内直连 GitHub release 经常超时），失败再回退官方 */
const urls = [
  `https://npmmirror.com/mirrors/electron/${version}/${file}`,
  `https://github.com/electron/electron/releases/download/v${version}/${file}`,
];

fs.mkdirSync(destDir, { recursive: true });
const zipPath = path.join(destDir, 'ev.zip');
let ok = false;

for (const url of urls) {
  console.log(`· 下载 ${file}\n  ${url}`);
  const r = spawnSync('curl', ['-sL', '--noproxy', '*', '--max-time', '600', '-o', zipPath, url], {
    stdio: 'inherit',
  });
  // curl 退出码 0 不代表拿到的是 zip（可能是错误页），还要看体积
  if (r.status === 0 && fs.existsSync(zipPath) && fs.statSync(zipPath).size > 50 * 1024 * 1024) {
    ok = true;
    break;
  }
  console.warn('  ! 该源不可用，换下一个');
}
if (!ok) {
  fs.rmSync(destDir, { recursive: true, force: true });
  console.error('✗ 下载失败：所有源都不可用');
  process.exit(1);
}

console.log('· 解压');
const un = spawnSync('unzip', ['-q', '-o', zipPath, '-d', destDir], { stdio: 'inherit' });
fs.rmSync(zipPath, { force: true });
if (un.status !== 0) {
  console.error('✗ 解压失败');
  process.exit(1);
}

/**
 * 校验：光看文件存在不够，必须确认二进制架构对得上。
 * file 的输出里带 x86_64 / arm64，这是唯一可靠的判据。
 */
const bin = path.join(destDir, 'Electron.app', 'Contents', 'MacOS', 'Electron');
if (!fs.existsSync(bin)) {
  console.error(`✗ 解压后找不到 Electron.app/Contents/MacOS/Electron`);
  process.exit(1);
}
const f = spawnSync('file', [bin], { encoding: 'utf8' });
const desc = (f.stdout || '').trim();
const want = arch === 'x64' ? 'x86_64' : 'arm64';
if (!desc.includes(want)) {
  console.error(`✗ 架构不符，期望 ${want}：\n  ${desc}`);
  process.exit(1);
}

console.log(`✓ 就绪：build/electron-${arch}（v${version}, ${want}）`);
