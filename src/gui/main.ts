/**
 * Electron 主进程。
 *
 * 只做三件事：
 *  1. 创建窗口并加载界面
 *  2. 把 IPC 请求转发给 src/gui/service.ts
 *  3. 提供文件对话框 / 打开目录等系统能力
 *
 * 所有业务逻辑都在 service.ts，主进程保持薄壳，便于单独测试。
 */

import path from 'node:path';
import fs from 'node:fs';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, shell, Tray } from 'electron';
import { getMcpStatus, installCliFromBundle, installMcpConfig } from './cli-install.js';
import { WbError } from '../errors.js';
import {
  composeModelsFromRemote,
  composeModelsFromTemplate,
  createFromCurrent,
  createManual,
  exportProfile,
  fetchRemoteModels,
  getOverview,
  listTargetTools,
  switchTargetTool,
  getProfile,
  getRoot,
  importProfile,
  listBackups,
  backupNow,
  getSettings,
  saveSettings,
  listTemplates,
  removeProfile,
  renameProfileTo,
  restoreBackup,
  deleteBackup,
  runDoctor,
  saveProfileModels,
  startProtocolProxy,
  stopProtocolProxy,
  getProxyStatus,
  getProxiedModelsJson,
  suggestConnection,
  switchProfile,
  migrateLegacy,
  listCcSwitch,
  importCcSwitch,
  type ComposeModelsInput,
  type ComboMemberInput,
  type ConnectionSuggestion,
  type DoctorReport,
  type ImageEditInput,
  type ImageGenInput,
  type ManualProfileInput,
  type ModelView,
  type Overview,
  type ProfileDetail,
  type SwitchReport,
} from './service.js';
import { detectAbilitiesBatch } from './abilities.js';
import {
  addComboBackend,
  addComboMemberGui,
  addImageRoute,
  applyCombo,
  createComboGui,
  deleteCombo,
  editImage,
  generateImage,
  getImageOverview,
  getSequencePanel,
  listCombos,
  listRouteAliases,
  setComboStrategyGui,
  suggestComboStrategyGui,
  markImageModel,
  moveComboBackend,
  removeComboBackend,
  removeComboMemberGui,
  removeImageRoute,
  resetSequenceState,
  blockSequenceBackend,
  restartGateway,
  saveSequenceConfig,
  startGateway,
  testCombo,
  getSchedulingGui,
  setSchedulingGui,
  updateComboGui,
  undoAppendGui,
  getSourcesOverview,
  addSourceGui,
  sniffSourceGui,
  removeSourceGui,
  promoteSourceGui,
  adoptAllSourcesGui,
  setSourceProtocolGui,
  sourceModelsGui,
  fetchSourceModelsGui,
  setModelProtocolsGui,
  setModelProtocolsBatchGui,
  probeSourceProtocolsGui,
  fillProtocolsGui,
  updateSourceGui,
  protocolDiagnostics,
  bindModelsGui,
  getBindingsGui,
  derivedSourceUsageGui,
  type ComboSourceView,
} from './service.js';
import type { SeqConfig } from '../gateway/sequence.js';
import type { VendorTemplate } from './templates.js';
import { listProfileNames } from '../profiles.js';
import { readState } from '../state.js';
import { VERSION } from '../version.js';

/**
 * 界面显示的版本号。
 *
 * 不用 `app.getVersion()`：它在「以单个 js 文件启动」（`electron build/app/main.cjs`，
 * 截图回归和本地调试就是这种）时返回的是 **Electron 自己的版本**（v45.0.0），
 * 而不是产品版本。以 src/version.ts 为准 —— 那里与 package.json 一起升级。
 */
const APP_VERSION = VERSION;

interface Ok<T> {
  ok: true;
  data: T;
}
interface Err {
  ok: false;
  error: string;
  hint?: string;
  code?: number;
}
type Reply<T> = Ok<T> | Err;

function handle<T>(fn: () => T): Reply<T> {
  try {
    return { ok: true, data: fn() };
  } catch (err) {
    const e = err as WbError;
    return {
      ok: false,
      error: e?.message ? e.message : String(err),
      hint: e?.hint,
      code: e?.code,
    };
  }
}

async function handleAsync<T>(fn: () => Promise<T>): Promise<Reply<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    const e = err as WbError;
    return {
      ok: false,
      error: e?.message ? e.message : String(err),
      hint: e?.hint,
      code: e?.code,
    };
  }
}

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 720,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#f6f7f9',
    title: 'wb-switch',
    icon: path.join(__dirname, 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  // 开发辅助：设置 WB_GUI_SHOT=<png 路径> 时截图后自动退出，用于界面回归。
  // 可选 WB_GUI_SCRIPT 在截图前注入一段 JS（点击按钮、切换页面等）。
  // 可选 WB_GUI_SIZE="宽x高" 调整截图时的窗口尺寸（只为出图好看，产品默认尺寸不变）。
  const shotPath = process.env.WB_GUI_SHOT;
  if (shotPath) {
    const size = /^(\d+)x(\d+)$/.exec(process.env.WB_GUI_SIZE || '');
    if (size) {
      mainWindow.setContentSize(Number(size[1]), Number(size[2]));
    }
    mainWindow.webContents.on('console-message', (...args: unknown[]) => {
      const detail = args[1];
      const text =
        detail && typeof detail === 'object' && 'message' in detail
          ? String((detail as { message: unknown }).message)
          : String(args[2] ?? '');
      if (text) console.log('[renderer]', text);
    });

    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const script = process.env.WB_GUI_SCRIPT;
          if (script) {
            // 包成 async IIFE，脚本里就能用 await 等待 IPC 往返
            await mainWindow!.webContents.executeJavaScript(`(async () => {${script}})()`, true);
            await new Promise((r) => setTimeout(r, 800));
          }
          const img = await mainWindow!.webContents.capturePage();
          fs.writeFileSync(shotPath, img.toPNG());
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error('截图失败：', err);
        } finally {
          app.exit(0);
        }
      }, 1500);
    });
  }

  // 开发辅助：WB_GUI_QUIT_MS=<毫秒> 时到点触发一次 app.quit()（等同托盘菜单「退出」），
  // 用于验证「退出后进程真的没了」而不是被 close 拦截悄悄取消。
  const quitMs = Number(process.env.WB_GUI_QUIT_MS || 0);
  if (quitMs > 0) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        // eslint-disable-next-line no-console
        console.log(`[test] app.quit() @${quitMs}ms`);
        app.quit();
      }, quitMs);
    });
  }

  // 关闭窗口时最小化到托盘而不是退出。
  // 但如果正在退出（Cmd+Q / 菜单退出 / 托盘退出），必须放行——
  // app.quit() 会先关窗口，这里若再 preventDefault 就会把退出整个取消掉。
  mainWindow.on('close', (e) => {
    if (isQuitting) return;
    if (!tray || tray.isDestroyed()) return;
    e.preventDefault();
    mainWindow?.hide();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 外部链接交给系统浏览器，绝不在应用内导航
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

function buildMenu(): void {
  // 保留最小菜单：编辑类快捷键（复制/粘贴/全选）依赖菜单角色才能在 Windows 上稳定生效
  const template: Electron.MenuItemConstructorOptions[] = [];

  // macOS 必须有应用菜单，否则「关于 / 隐藏 / 退出」和 Cmd+Q 全都没有着落
  if (process.platform === 'darwin') {
    template.push({ role: 'appMenu' });
  }

  template.push({
    label: '文件',
    submenu: [
      {
        label: '重新加载界面',
        accelerator: 'F5',
        click: () => mainWindow?.reload(),
      },
      { type: 'separator' },
      { label: '退出', role: 'quit' },
    ],
  });
  template.push(
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'toggleDevTools', label: '开发者工具' },
      ],
    },
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ─────────────────────────── 系统托盘 ───────────────────────────

let tray: Tray | null = null;

/**
 * 托盘图标。
 * macOS / Linux 只认 PNG（nativeImage 在 macOS 上不解析 ICO），
 * Windows 优先 ICO。macOS 菜单栏是 22pt，用 16px 更清爽。
 */
function loadTrayIcon(): Electron.NativeImage {
  const order = process.platform === 'win32' ? ['icon.ico', 'icon.png'] : ['icon.png', 'icon.ico'];
  for (const name of order) {
    try {
      const img = nativeImage.createFromPath(path.join(__dirname, name));
      if (!img.isEmpty()) {
        return process.platform === 'darwin' ? img.resize({ width: 16, height: 16 }) : img;
      }
    } catch {
      /* 继续试下一个 */
    }
  }
  return nativeImage.createEmpty();
}

function buildTray(): void {
  const icon = loadTrayIcon();
  // 图标加载不出来就别建托盘：否则关窗口会藏进一个看不见的托盘，用户以为程序退不掉
  if (icon.isEmpty()) {
    // eslint-disable-next-line no-console
    console.warn('托盘图标加载失败，跳过系统托盘（关窗口即退出）');
    return;
  }
  tray = new Tray(icon);
  tray.setToolTip('wb-switch · 模型源切换');

  // 托盘菜单：显示窗口 + 源列表（点击切源）+ 退出
  function refreshTrayMenu(): void {
    if (!tray) return;
    const root = getRoot();
    const names = (() => {
      try {
        return listProfileNames(root).map((n) => {
          const state = readState(root);
          const isActive = state.active?.toLowerCase() === n.toLowerCase();
          return { name: n, active: isActive };
        });
      } catch {
        return [];
      }
    })();

    const items: Electron.MenuItemConstructorOptions[] = [
      { label: '显示主窗口', click: () => showMainWindow() },
      { type: 'separator' },
    ];

    if (names.length) {
      for (const p of names) {
        items.push({
          label: `${p.active ? '● ' : '  '}${p.name}`,
          click: () => {
            try {
              switchProfile(p.name);
              showMainWindow();
              mainWindow?.webContents.send('wb:tray-switched', p.name);
            } catch {
              /* 忽略切换失败 */
            }
          },
        });
      }
      items.push({ type: 'separator' });
    }

    items.push({ label: '退出', click: () => app.quit() });

    tray!.setContextMenu(Menu.buildFromTemplate(items));
  }

  // 双击托盘图标显示窗口
  tray.on('double-click', () => showMainWindow());

  // 初始构建菜单，之后每次切换/增删源后刷新
  refreshTrayMenu();

  // 监听渲染进程的刷新请求
  ipcMain.on('wb:refreshTray', () => refreshTrayMenu());
}

function showMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

// ─────────────────────────── IPC ───────────────────────────

function registerIpc(): void {
  ipcMain.handle('wb:overview', (): Reply<Overview> => handle(() => getOverview(APP_VERSION)));

  // 目标工具（WorkBuddy / Codex）切换
  ipcMain.handle('wb:targets', () => handle(() => listTargetTools()));
  ipcMain.handle('wb:switchTarget', (_e, id: string) =>
    handle(() => switchTargetTool(id)),
  );

  ipcMain.handle('wb:profile', (_e, name: string): Reply<ProfileDetail> =>
    handle(() => getProfile(name)),
  );

  ipcMain.handle('wb:switch', (_e, name: string, force?: boolean): Reply<SwitchReport> =>
    handle(() => switchProfile(name, force === true)),
  );

  ipcMain.handle(
    'wb:createFromCurrent',
    (_e, name: string, description?: string) => handle(() => createFromCurrent(name, description)),
  );

  ipcMain.handle('wb:createManual', (_e, input: ManualProfileInput) =>
    handle(() => createManual(input)),
  );

  ipcMain.handle(
    'wb:saveModels',
    (_e, name: string, models: ModelView[], description?: string) =>
      handle(() => saveProfileModels(name, models, description)),
  );

  ipcMain.handle('wb:remove', (_e, name: string) => handle(() => removeProfile(name)));

  ipcMain.handle('wb:rename', (_e, from: string, to: string) =>
    handle(() => renameProfileTo(from, to)),
  );

  ipcMain.handle('wb:backups', () => handle(() => listBackups()));

  ipcMain.handle('wb:backupNow', () => handle(() => backupNow()));

  ipcMain.handle('wb:settings', () => handle(() => getSettings()));

  ipcMain.handle('wb:saveSettings', (_e, patch: { autoBackup?: boolean }) =>
    handle(() => saveSettings(patch)),
  );

  ipcMain.handle('wb:restore', (_e, file: string) => handle(() => restoreBackup(file)));
  ipcMain.handle('wb:backupDelete', (_e, file: string) => handle(() => deleteBackup(file)));

  ipcMain.handle('wb:doctor', (): Reply<DoctorReport> => handle(() => runDoctor()));

  // 从网关拉模型列表（「新建源」用）
  ipcMain.handle(
    'wb:fetchModels',
    (_e, input: { url: string; apiKey: string; timeoutMs?: number; proxyUrl?: string }) =>
      handleAsync(() => fetchRemoteModels(input)),
  );

  ipcMain.handle('wb:suggestConnection', (_e, profileName?: string): Reply<ConnectionSuggestion | null> =>
    handle(() => suggestConnection(profileName)),
  );

  ipcMain.handle('wb:composeModels', (_e, input: ComposeModelsInput): Reply<ModelView[]> =>
    handle(() => composeModelsFromRemote(input)),
  );

  // 模型能力自动识别（拉取面板预览用，与 composeModels 同一套规则）
  ipcMain.handle('wb:detectAbilities', (_e, ids: string[]): Reply<Record<string, unknown>> =>
    handle(() => detectAbilitiesBatch(ids)),
  );

  // 模板列表 + 从模板组装模型
  ipcMain.handle('wb:templates', (): Reply<VendorTemplate[]> =>
    handle(() => listTemplates()),
  );

  ipcMain.handle(
    'wb:composeFromTemplate',
    (_e, templateId: string, apiKey: string, selectedIds: string[]): Reply<ModelView[]> =>
      handle(() => composeModelsFromTemplate(templateId, apiKey, selectedIds)),
  );

  // ── 协议转换代理 ──
  ipcMain.handle('wb:proxyStart', async (_e, proxyUrl?: string) =>
    handleAsync(async () => startProtocolProxy(proxyUrl)),
  );

  ipcMain.handle('wb:proxyStop', () => handle(() => { stopProtocolProxy(); return null; }));

  ipcMain.handle('wb:proxyStatus', () => handle(() => getProxyStatus()));

  ipcMain.handle('wb:proxyModels', (_e, proxyBaseUrl: string) =>
    handle(() => getProxiedModelsJson(proxyBaseUrl)),
  );

  ipcMain.handle('wb:export', async (_e, name: string) =>
    handleAsync(async () => {
      if (!mainWindow) throw new Error('窗口不可用');
      const res = await dialog.showSaveDialog(mainWindow, {
        title: '导出源配置',
        defaultPath: `${name}-models.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePath) return null;
      return exportProfile(name, res.filePath);
    }),
  );

  // 批量导出：选文件夹
  ipcMain.handle('wb:pickExportDir', async () =>
    handleAsync(async () => {
      if (!mainWindow) throw new Error('窗口不可用');
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '选择导出文件夹',
        properties: ['openDirectory'],
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      return res.filePaths[0]!;
    }),
  );

  ipcMain.handle('wb:exportProfileTo', async (_e, name: string, dir: string) =>
    handleAsync(async () => {
      const safeName = name.replace(/[<>:"/\\|?*]/g, '_');
      const dest = path.join(dir, `${safeName}-models.json`);
      return exportProfile(name, dest);
    }),
  );

  ipcMain.handle('wb:import', async () =>
    handleAsync(async () => {
      if (!mainWindow) throw new Error('窗口不可用');
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '选择要导入的 models.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
        properties: ['openFile'],
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      return res.filePaths[0]!;
    }),
  );

  ipcMain.handle('wb:importAs', (_e, file: string, name: string) =>
    handle(() => importProfile(file, name)),
  );

  // 拖拽导入：渲染进程传 JSON 字符串，主进程写临时文件再导入
  ipcMain.handle('wb:importJson', async (_e, jsonStr: string, name: string) => {
    return handleAsync(async () => {
      const tmp = path.join(app.getPath('temp'), `wb-import-${Date.now()}.json`);
      fs.writeFileSync(tmp, jsonStr, 'utf8');
      const result = importProfile(tmp, name);
      try { fs.unlinkSync(tmp); } catch { /* 临时文件不删也无所谓 */ }
      return result;
    });
  });

  ipcMain.handle('wb:reveal', async (_e, p?: string) =>
    handleAsync(async () => {
      const target = p || getRoot();
      const err = await shell.openPath(target);
      if (err) throw new Error(err);
      return target;
    }),
  );

  ipcMain.handle('wb:copy', (_e, text: string) => {
    clipboard.writeText(String(text ?? ''));
    return { ok: true, data: true };
  });

  // 迁移旧 sources.json
  ipcMain.handle('wb:migrate', (_e, overwrite?: boolean) =>
    handle(() => migrateLegacy(overwrite === true)),
  );

  // CC Switch：列出 provider
  ipcMain.handle('wb:ccsList', (_e, appTypes?: string[]) =>
    handle(() => listCcSwitch(appTypes)),
  );

  // CC Switch：导入
  ipcMain.handle('wb:ccsImport', (_e, appTypes?: string[], overwrite?: boolean, onlyNames?: string[]) =>
    handle(() => importCcSwitch(appTypes, overwrite === true, onlyNames)),
  );

  // ── 组合（模型组） ──
  ipcMain.handle('wb:comboList', () => handle(() => listCombos()));
  ipcMain.handle('wb:comboStrategySet', (_e, name: string, strategy: unknown) =>
    handle(() => setComboStrategyGui(name, (strategy ?? null) as import('../types.js').ComboStrategy | null)),
  );
  ipcMain.handle('wb:comboStrategySuggest', (_e, name: string) => handle(() => suggestComboStrategyGui(name)));
  ipcMain.handle('wb:routeAliases', () => handle(() => listRouteAliases()));
  ipcMain.handle(
    'wb:comboCreate',
    (_e, name: string, members: ComboMemberInput[], description?: string) =>
      handle(() => createComboGui(name, members, description)),
  );
  ipcMain.handle('wb:comboAddMember', (_e, comboName: string, member: ComboMemberInput) =>
    handle(() => addComboMemberGui(comboName, member)),
  );
  ipcMain.handle('wb:comboRemoveMember', (_e, comboName: string, alias: string) =>
    handle(() => removeComboMemberGui(comboName, alias)),
  );
  ipcMain.handle('wb:comboDelete', (_e, name: string) => handle(() => deleteCombo(name)));
  ipcMain.handle('wb:comboApply', (_e, name: string) => handle(() => applyCombo(name)));
  ipcMain.handle(
    'wb:comboUpdate',
    (_e, name: string, members: ComboMemberInput[]) => handle(() => updateComboGui(name, members)),
  );
  ipcMain.handle('wb:comboUndo', (_e, name: string) => handle(() => undoAppendGui(name)));
  // 试跑：经网关发一次最小请求，回答「现在切过去会不会挂」
  ipcMain.handle('wb:comboTest', (_e, name: string) => handleAsync(() => testCombo(name)));
  // 调度策略（priority / round-robin）：写 routes.json，网关热加载生效
  ipcMain.handle('wb:schedulingGet', () => handle(() => getSchedulingGui()));
  ipcMain.handle('wb:schedulingSet', (_e, mode: string) => handle(() => setSchedulingGui(mode as never)));
  // 成员备用链（一个模型名 → 多个后端，按顺序 fallback）
  ipcMain.handle('wb:comboBackendAdd', (_e, comboName: string, alias: string, source: ComboSourceView) =>
    handle(() => addComboBackend(comboName, alias, source)),
  );
  ipcMain.handle('wb:comboBackendRemove', (_e, comboName: string, alias: string, index: number) =>
    handle(() => removeComboBackend(comboName, alias, index)),
  );
  ipcMain.handle('wb:comboBackendMove', (_e, comboName: string, alias: string, from: number, to: number) =>
    handle(() => moveComboBackend(comboName, alias, from, to)),
  );

  // ── 顺序调度（模型组页的「调度策略」面板） ──
  ipcMain.handle('wb:seqPanel', () => handleAsync(() => getSequencePanel()));
  ipcMain.handle('wb:seqSave', (_e, patch: unknown) =>
    handle(() => saveSequenceConfig((patch ?? {}) as Partial<SeqConfig>)),
  );
  ipcMain.handle('wb:seqReset', (_e, key?: string) => handleAsync(() => resetSequenceState(key || undefined)));
  ipcMain.handle('wb:seqBlock', (_e, key: string, minutes: number) =>
    handleAsync(() => blockSequenceBackend(key, Number(minutes) || 0)),
  );

  // ── 图片模型 ──
  ipcMain.handle('wb:imageOverview', () => handleAsync(() => getImageOverview()));
  ipcMain.handle('wb:imageMark', (_e, profile: string, model: string, on: boolean) =>
    handle(() => markImageModel(profile, model, on === true)),
  );
  ipcMain.handle(
    'wb:imageRouteAdd',
    (_e, alias: string, backends: ComboMemberInput[], force?: boolean) =>
      handle(() => addImageRoute(alias, backends, { force: force === true })),
  );
  ipcMain.handle('wb:imageRouteRemove', (_e, alias: string) => handle(() => removeImageRoute(alias)));
  ipcMain.handle('wb:imageGen', (_e, input: ImageGenInput) => handleAsync(() => generateImage(input)));
  ipcMain.handle('wb:imageEdit', (_e, input: ImageEditInput) => handleAsync(() => editImage(input)));

  // MCP 接入：状态查询 / 一键写入 mcp.json
  ipcMain.handle('wb:mcpStatus', () => handle(() => getMcpStatus()));
  ipcMain.handle('wb:mcpInstall', () => handle(() => installMcpConfig()));

  // 网关手动启动 / 重启（图片页兜底操作）
  ipcMain.handle('wb:gatewayStart', () => handle(() => startGateway()));
  ipcMain.handle('wb:gatewayRestart', () => handleAsync(() => restartGateway()));

  // ── 源管理（地址 + Key + 协议标记）──
  ipcMain.handle('wb:sourcesOverview', () => handle(() => getSourcesOverview()));
  ipcMain.handle('wb:sourceAdd', (_e, input: { baseUrl: string; apiKey?: string; label?: string; sniff?: boolean; fingerprintOnly?: boolean }) =>
    handleAsync(() => addSourceGui(input)),
  );
  ipcMain.handle('wb:sourceSniff', (_e, id: string, opts?: { fingerprintOnly?: boolean }) =>
    handleAsync(() => sniffSourceGui(id, opts)),
  );
  ipcMain.handle('wb:sourceRemove', (_e, id: string, withModels?: boolean) =>
    handle(() => removeSourceGui(id, { withModels: withModels === true })),
  );
  // 推导源（anon-*）不能删，只能固化：转成实名源后才可独立管理
  ipcMain.handle('wb:sourcePromote', (_e, id: string) => handle(() => promoteSourceGui(id)));
  ipcMain.handle('wb:adoptAllSources', () => handle(() => adoptAllSourcesGui()));
  ipcMain.handle('wb:sourceUpdate', (_e, id: string, patch: { label?: string; baseUrl?: string; apiKey?: string }) =>
    handle(() => updateSourceGui(id, patch)),
  );
  ipcMain.handle('wb:sourceProtocol', (_e, id: string, protocol: string | null) =>
    handle(() => setSourceProtocolGui(id, protocol as never)),
  );
  // ── 模型级协议（同一源里各模型协议可能不同）──
  ipcMain.handle('wb:sourceModels', (_e, id: string) => handle(() => sourceModelsGui(id)));
  // 从上游 GET /models 拉清单并缓存：新源还没绑模型时也能先标协议
  ipcMain.handle('wb:sourceModelsFetch', (_e, id: string) => handleAsync(() => fetchSourceModelsGui(id)));
  ipcMain.handle('wb:modelProtocols', (_e, sourceId: string, model: string, protocols: string[]) =>
    handle(() => setModelProtocolsGui(sourceId, model, protocols)),
  );
  // 批量保存：一次写盘，避免改十个模型写十次（中途失败会留下半新半旧）
  ipcMain.handle(
    'wb:modelProtocolsBatch',
    (_e, sourceId: string, entries: { model: string; protocols: string[] }[]) =>
      handle(() => setModelProtocolsBatchGui(sourceId, entries)),
  );
  // 探测：逐个协议打一次最小请求，问上游到底吃哪个（只读，不写盘）
  ipcMain.handle('wb:probeProtocols', (_e, sourceId: string, model: string) =>
    handleAsync(() => probeSourceProtocolsGui(sourceId, model)),
  );
  // 按 URL 端点推断补全协议声明（可选优化：声明只用于告诉网关该转换什么）
  ipcMain.handle('wb:protocolFill', (_e, apply?: boolean) => handle(() => fillProtocolsGui(apply === true)));

  // ── 协议诊断（某协议下哪些源可用）──
  ipcMain.handle('wb:protocolDiagnostics', (_e, need: string) => handle(() => protocolDiagnostics(need as never)));

  // ── 模型 ↔ 源 绑定 ──
  ipcMain.handle('wb:bindModels', (_e, profileName: string, modelIds: string[] | null, sourceId: string | null) =>
    handle(() => bindModelsGui(profileName, modelIds, sourceId)),
  );
  ipcMain.handle('wb:bindings', () => handle(() => getBindingsGui()));
  ipcMain.handle('wb:derivedSourceUsage', (_e, id: string) => handle(() => derivedSourceUsageGui(id)));
}

// ─────────────────────────── 生命周期 ───────────────────────────

/** 是否正在退出。退出时窗口的 close 不能再被托盘逻辑拦下，否则 app.quit() 会被取消。 */
let isQuitting = false;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  // 任何退出路径（Cmd+Q / 菜单退出 / 托盘退出 / 系统注销）都从这里先走一遍
  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.wbswitch.app');
    // 传 app 根目录（打包后是 app.asar），由 installCliFromBundle 自己去里面找 cli/wb-switch，
    // 避免这里硬拼一层目录、拼错就静默失败
    const cliPath = installCliFromBundle(app.getAppPath());
    if (cliPath) console.log(`[wb-switch] 命令行工具已就绪：${cliPath}`);
    buildMenu();
    registerIpc();
    buildTray();
    createWindow();

    app.on('activate', () => {
      showMainWindow();
    });
  });

  // 窗口全关后：退出中就不管；有托盘则留在托盘；否则退出
  app.on('window-all-closed', () => {
    if (isQuitting) return;
    if (tray && !tray.isDestroyed()) return;
    app.quit();
  });
}
