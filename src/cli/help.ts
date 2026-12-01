/**
 * 帮助与版本文案（从 cli.ts 拆出，阶段⑧）。
 *
 * 单独成文件的理由：纯展示、无逻辑、改动频率独立于命令实现。
 * 放回 cli.ts 会让那个文件持续膨胀，而其实只是长字符串。
 */

import { c } from '../ui.js';
import { VERSION } from '../version.js';

export function printHelp(): void {
  const b = (s: string) => c.bold(s);
  const g = (s: string) => c.gray(s);
  process.stdout.write(`
${b('wb-switch')} ${g(`v${VERSION}`)} — 模型源切换（WorkBuddy / Codex / Claude Code）

${b('用法')}
  wb-switch                        ${g('交互式选择源并立即切换')}
  wb-switch <名称>                 ${g('直接切换到指定源（简写）')}
  wb-switch use <名称>             ${g('切换到指定源')}
  wb-switch list                   ${g('列出全部源，标记当前源')}
  wb-switch current                ${g('显示当前生效的源')}
  wb-switch show <名称>            ${g('查看某个源的模型明细')}
  wb-switch diff <名称>            ${g('对比源与当前 models.json 的差异')}

${b('目标工具（WorkBuddy / Codex / Claude Code）')}
  wb-switch targets                ${g('列出全部目标工具，标记当前项')}
  wb-switch targets use <id>       ${g('切换目标工具（workbuddy | codex | claude）')}
  wb-switch --target <id> <命令>   ${g('临时指定目标工具，不改全局设置')}

${b('源管理')}
  wb-switch init [名称]            ${g('把当前 models.json 保存为第一个源（默认名 default）')}
  wb-switch add <名称>             ${g('新增源（交互式，或配合 --url/--key 非交互）')}
  wb-switch rename <旧> <新>       ${g('重命名源')}
  wb-switch remove <名称>          ${g('删除源（默认移入 backups 以便恢复）')}
  wb-switch export [名称]          ${g('导出源为 JSON（默认输出到 stdout）')}
  wb-switch import <文件> [名称]   ${g('从 JSON 文件导入源')}
  wb-switch protocol-fill          ${g('预览：按 URL 端点补协议声明（可选优化，不做也能切换）')}
  wb-switch protocol-fill --apply  ${g('写回推断出的协议（写前自动备份）')}
  wb-switch protocol-fill --profile <源名> --set chat
                                    ${g('显式声明：给该源下协议未声明的模型统一标协议')}

${b('迁移与导入')}
  wb-switch migrate                 ${g('把旧 sources.json 批量迁移为 profiles')}
  wb-switch import-ccswitch         ${g('从 CC Switch 导入 provider 为源')}
  wb-switch ccs                     ${g('只读列出 CC Switch 里的 provider')}
  wb-switch ccswitch --app claude   ${g('筛选 app_type 导入（可逗号分隔多个）')}

${b('网关（同名模型路由）')}
  wb-switch gateway                 ${g('查看网关状态')}
  wb-switch gateway start           ${g('后台启动网关（默认端口 7533）')}
  wb-switch gateway stop            ${g('停止网关')}
  wb-switch gateway routes          ${g('查看路由表')}
  wb-switch gateway route add <别名> --profile <源> --model <模型ID> [--profile2 <源> --model2 <模型ID>]
                                    ${g('添加路由：同名模型多后端，按序失败转移')}
  wb-switch gateway route remove <别名>  ${g('删除路由')}
  wb-switch gateway lint            ${g('校验路由表引用')}
  wb-switch gateway bind [源名]     ${g('生成指向网关的 models.json 源并切换')}
  wb-switch gateway logs            ${g('查看请求日志（alias → 后端 · 状态 · 耗时）')}
  wb-switch gateway install         ${g('安装 launchd 开机自启（macOS）')}

${b('备份与自检')}
  wb-switch backup                 ${g('立即备份当前 models.json（切换时默认不自动备份）')}
  wb-switch backups                ${g('查看历史备份')}
  wb-switch restore [备份文件]     ${g('还原 models.json（缺省选最新备份）')}
  wb-switch config                 ${g('查看设置（autoBackup 等）')}
  wb-switch config autoBackup=on   ${g('开启「切换前自动备份」')}
  wb-switch doctor                 ${g('检查配置目录、文件与环境是否正常')}

${b('常用选项')}
  -d, --config-dir <目录>          ${g('指定 WorkBuddy 配置目录（默认 %USERPROFILE%\\.workbuddy）')}
  -t, --target <id>               ${g('指定目标工具：workbuddy | codex | claude（默认取既有设置）')}
  -y, --yes                        ${g('跳过确认')}
  -n, --dry-run                    ${g('只演算不写入')}
  -f, --force                      ${g('内容一致时也强制重写')}
  -v, --verbose                    ${g('输出更多细节')}
      --json                       ${g('以 JSON 输出（便于脚本调用）')}
      --backup                     ${g('本次切换前归档备份一份')}
      --no-backup                  ${g('本次切换不归档备份（默认即如此）')}
      --no-color / --ascii         ${g('禁用颜色 / 使用纯 ASCII 符号')}
  -h, --help                       ${g('显示帮助')}
  -V, --version                    ${g('显示版本')}

${b('新增源的参数形式')}
  wb-switch add <名称> --from-current           ${g('以当前配置为模板新建源')}
  wb-switch add <名称> --from <文件.json>       ${g('从文件导入模型列表')}
  wb-switch add <名称> --url <地址> --key <密钥> [--model <模型ID>] [--vendor <厂商>] [--switch]

${b('示例')}
  ${g('# 首次使用：把当前配置存成源')}
  wb-switch init work

  ${g('# 再存一份备用网关')}
  wb-switch add backup --url https://api.example.com/v1/chat/completions --key sk-xxx --model gpt-4o --switch

  ${g('# 日常切换（不带参数即出现选择器）')}
  wb-switch
`);
}

export function printVersion(): void {
  process.stdout.write(`wb-switch ${VERSION}\n`);
}
