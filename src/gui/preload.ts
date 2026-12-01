/**
 * 预加载脚本：用 contextBridge 暴露一组受限的 API。
 * 渲染进程拿不到 Node，也无法直接 require，所有能力都必须经过这里。
 */

import { contextBridge, ipcRenderer } from 'electron';

export interface Reply<T> {
  ok: boolean;
  data?: T;
  error?: string;
  hint?: string;
  code?: number;
}

const api = {
  overview: () => ipcRenderer.invoke('wb:overview'),
  // 目标工具（WorkBuddy / Codex）切换
  targets: () => ipcRenderer.invoke('wb:targets'),
  switchTarget: (id: string) => ipcRenderer.invoke('wb:switchTarget', id),
  profile: (name: string) => ipcRenderer.invoke('wb:profile', name),
  switchTo: (name: string, force = false) => ipcRenderer.invoke('wb:switch', name, force),
  createFromCurrent: (name: string, description?: string) =>
    ipcRenderer.invoke('wb:createFromCurrent', name, description),
  createManual: (input: unknown) => ipcRenderer.invoke('wb:createManual', input),
  saveModels: (name: string, models: unknown[], description?: string) =>
    ipcRenderer.invoke('wb:saveModels', name, models, description),
  remove: (name: string) => ipcRenderer.invoke('wb:remove', name),
  rename: (from: string, to: string) => ipcRenderer.invoke('wb:rename', from, to),
  backups: () => ipcRenderer.invoke('wb:backups'),
  backupNow: () => ipcRenderer.invoke('wb:backupNow'),
  settings: () => ipcRenderer.invoke('wb:settings'),
  saveSettings: (patch: { autoBackup?: boolean }) => ipcRenderer.invoke('wb:saveSettings', patch),
  restore: (file: string) => ipcRenderer.invoke('wb:restore', file),
  backupDelete: (file: string) => ipcRenderer.invoke('wb:backupDelete', file),
  doctor: () => ipcRenderer.invoke('wb:doctor'),
  fetchModels: (input: { url: string; apiKey: string; timeoutMs?: number; proxyUrl?: string }) =>
    ipcRenderer.invoke('wb:fetchModels', input),
  suggestConnection: (profileName?: string) =>
    ipcRenderer.invoke('wb:suggestConnection', profileName),
  composeModels: (input: unknown) => ipcRenderer.invoke('wb:composeModels', input),
  detectAbilities: (ids: string[]) => ipcRenderer.invoke('wb:detectAbilities', ids),
  templates: () => ipcRenderer.invoke('wb:templates'),
  composeFromTemplate: (templateId: string, apiKey: string, selectedIds: string[]) =>
    ipcRenderer.invoke('wb:composeFromTemplate', templateId, apiKey, selectedIds),
  proxyStart: (proxyUrl?: string) => ipcRenderer.invoke('wb:proxyStart', proxyUrl),
  proxyStop: () => ipcRenderer.invoke('wb:proxyStop'),
  proxyStatus: () => ipcRenderer.invoke('wb:proxyStatus'),
  proxyModels: (proxyBaseUrl: string) => ipcRenderer.invoke('wb:proxyModels', proxyBaseUrl),
  exportProfile: (name: string) => ipcRenderer.invoke('wb:export', name),
  pickExportDir: () => ipcRenderer.invoke('wb:pickExportDir'),
  exportProfileTo: (name: string, dir: string) => ipcRenderer.invoke('wb:exportProfileTo', name, dir),
  pickImportFile: () => ipcRenderer.invoke('wb:import'),
  importAs: (file: string, name: string) => ipcRenderer.invoke('wb:importAs', file, name),
  importJson: (jsonStr: string, name: string) => ipcRenderer.invoke('wb:importJson', jsonStr, name),
  reveal: (p?: string) => ipcRenderer.invoke('wb:reveal', p),
  copy: (text: string) => ipcRenderer.invoke('wb:copy', text),
  migrate: (overwrite = false) => ipcRenderer.invoke('wb:migrate', overwrite),
  ccsList: (appTypes?: string[]) => ipcRenderer.invoke('wb:ccsList', appTypes),
  ccsImport: (appTypes?: string[], overwrite = false, onlyNames?: string[]) =>
    ipcRenderer.invoke('wb:ccsImport', appTypes, overwrite, onlyNames),
  // 组合（模型组）
  comboList: () => ipcRenderer.invoke('wb:comboList'),
  comboStrategySet: (name: string, strategy: unknown) =>
    ipcRenderer.invoke('wb:comboStrategySet', name, strategy),
  comboStrategySuggest: (name: string) => ipcRenderer.invoke('wb:comboStrategySuggest', name),
  routeAliases: () => ipcRenderer.invoke('wb:routeAliases'),
  comboCreate: (name: string, members: unknown[], description?: string) =>
    ipcRenderer.invoke('wb:comboCreate', name, members, description),
  comboAddMember: (comboName: string, member: unknown) =>
    ipcRenderer.invoke('wb:comboAddMember', comboName, member),
  comboRemoveMember: (comboName: string, alias: string) =>
    ipcRenderer.invoke('wb:comboRemoveMember', comboName, alias),
  comboDelete: (name: string) => ipcRenderer.invoke('wb:comboDelete', name),
  comboApply: (name: string) => ipcRenderer.invoke('wb:comboApply', name),
  comboUpdate: (name: string, members: unknown) => ipcRenderer.invoke('wb:comboUpdate', name, members),
  comboUndo: (name: string) => ipcRenderer.invoke('wb:comboUndo', name),
  comboTest: (name: string) => ipcRenderer.invoke('wb:comboTest', name),
  schedulingGet: () => ipcRenderer.invoke('wb:schedulingGet'),
  schedulingSet: (mode: string) => ipcRenderer.invoke('wb:schedulingSet', mode),
  comboBackendAdd: (comboName: string, alias: string, source: unknown) =>
    ipcRenderer.invoke('wb:comboBackendAdd', comboName, alias, source),
  comboBackendRemove: (comboName: string, alias: string, index: number) =>
    ipcRenderer.invoke('wb:comboBackendRemove', comboName, alias, index),
  comboBackendMove: (comboName: string, alias: string, from: number, to: number) =>
    ipcRenderer.invoke('wb:comboBackendMove', comboName, alias, from, to),
  // 顺序调度（模型组页的调度策略面板）
  seqPanel: () => ipcRenderer.invoke('wb:seqPanel'),
  seqSave: (patch: unknown) => ipcRenderer.invoke('wb:seqSave', patch),
  seqReset: (key?: string) => ipcRenderer.invoke('wb:seqReset', key),
  seqBlock: (key: string, minutes: number) => ipcRenderer.invoke('wb:seqBlock', key, minutes),
  // 图片模型
  imageOverview: () => ipcRenderer.invoke('wb:imageOverview'),
  imageMark: (profile: string, model: string, on: boolean) =>
    ipcRenderer.invoke('wb:imageMark', profile, model, on),
  imageRouteAdd: (alias: string, backends: unknown[], force?: boolean) =>
    ipcRenderer.invoke('wb:imageRouteAdd', alias, backends, force),
  imageRouteRemove: (alias: string) => ipcRenderer.invoke('wb:imageRouteRemove', alias),
  imageGen: (input: unknown) => ipcRenderer.invoke('wb:imageGen', input),
  imageEdit: (input: unknown) => ipcRenderer.invoke('wb:imageEdit', input),
  mcpStatus: () => ipcRenderer.invoke('wb:mcpStatus'),
  mcpInstall: () => ipcRenderer.invoke('wb:mcpInstall'),
  gatewayStart: () => ipcRenderer.invoke('wb:gatewayStart'),
  gatewayRestart: () => ipcRenderer.invoke('wb:gatewayRestart'),

  // ── 源管理（地址 + Key + 协议标记）──
  sourcesOverview: () => ipcRenderer.invoke('wb:sourcesOverview'),
  sourceAdd: (input: { baseUrl: string; apiKey?: string; label?: string; sniff?: boolean; fingerprintOnly?: boolean }) =>
    ipcRenderer.invoke('wb:sourceAdd', input),
  sourceSniff: (id: string, opts?: { fingerprintOnly?: boolean }) => ipcRenderer.invoke('wb:sourceSniff', id, opts),
  sourceRemove: (id: string, withModels?: boolean) => ipcRenderer.invoke('wb:sourceRemove', id, withModels === true),
  sourcePromote: (id: string) => ipcRenderer.invoke('wb:sourcePromote', id),
  adoptAllSources: () => ipcRenderer.invoke('wb:adoptAllSources'),
  derivedSourceUsage: (id: string) => ipcRenderer.invoke('wb:derivedSourceUsage', id),
  sourceUpdate: (id: string, patch: { label?: string; baseUrl?: string; apiKey?: string }) =>
    ipcRenderer.invoke('wb:sourceUpdate', id, patch),
  sourceProtocol: (id: string, protocol: string | null) => ipcRenderer.invoke('wb:sourceProtocol', id, protocol),
  /** 某源下的模型清单（含各自的协议声明） */
  sourceModels: (id: string) => ipcRenderer.invoke('wb:sourceModels', id),
  /** 从上游拉模型清单（GET /models），缓存到源上供预配置 */
  sourceModelsFetch: (id: string) => ipcRenderer.invoke('wb:sourceModelsFetch', id),
  /** 设置某源里某个模型的协议（空数组 = 回到自动） */
  modelProtocols: (sourceId: string, model: string, protocols: string[]) =>
    ipcRenderer.invoke('wb:modelProtocols', sourceId, model, protocols),
  /** 批量保存模型协议：一次写盘 */
  modelProtocolsBatch: (sourceId: string, entries: { model: string; protocols: string[] }[]) =>
    ipcRenderer.invoke('wb:modelProtocolsBatch', sourceId, entries),
  /** 探测某模型实际上游支持哪些协议（只读，花真实额度） */
  probeProtocols: (sourceId: string, model: string) =>
    ipcRenderer.invoke('wb:probeProtocols', sourceId, model),
  protocolFill: (apply?: boolean) => ipcRenderer.invoke('wb:protocolFill', apply === true),

  // ── 协议诊断（某协议下哪些源可用）──
  protocolDiagnostics: (need: string) => ipcRenderer.invoke('wb:protocolDiagnostics', need),

  // ── 模型 ↔ 源 绑定 ──
  bindModels: (profileName: string, modelIds: string[] | null, sourceId: string | null) =>
    ipcRenderer.invoke('wb:bindModels', profileName, modelIds, sourceId),
  bindings: () => ipcRenderer.invoke('wb:bindings'),
  onTraySwitched: (cb: (name: string) => void) => {
    ipcRenderer.on('wb:tray-switched', (_e, name: string) => cb(name));
  },
  refreshTray: () => ipcRenderer.send('wb:refreshTray'),
};

export type WbApi = typeof api;

contextBridge.exposeInMainWorld('wb', api);
