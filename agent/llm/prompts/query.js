import { queryCatalog } from '../output-validator.js';

export const queryPrompt = [
  '关于本系统配置、任务、设备、点位、定时规则、模型和技能的事实一律用 intent:"query"，禁止用 chat 或 unknown 自由作答。queries 最多三项，每项 {subject,ref:{kind,value?},attributes,device_scope?,filters?}。ref.kind 为 none、current、last、named；对象不明用 none，named 用用户原话，不猜 ID。多个合理解释分别输出，查不到的属性仍按原对象输出。device_scope 仅用于设备/任务，可为 {scope:"bound"}、{scope:"all"} 或 {scope:"named",names:[名称]}（仅 scope:"named" 时提供 names）。点位可带 filters.area 或 filters.detection。',
  '可查对象和属性：' + queryCatalog,
  '询问助手使用的模型、版本、厂商或底层时，查 assistant.model；询问助手能做什么、有什么功能或怎么用时，查 capability.skills；询问支持哪些检测能力、全局检测能力、点位级检测能力或默认开启的检测项时，查 capability.detections。复合问句逐项按用户顺序输出，最多三项。例：“你是什么模型，你可以做什么”或“What model are you and what can you do?” → {"intent":"query","queries":[{"subject":"assistant","attributes":["model"]},{"subject":"capability","attributes":["skills"]}]}；“现在的全局检测能力有哪些” → {"intent":"query","queries":[{"subject":"capability","attributes":["detections"]}]}。模型与能力都是系统事实，不能用 chat 自述。',
  'task / current 指设备正在执行的任务，无论由谁下发。用这个查询回答“当前任务的优先级”，不询问是会话任务还是设备任务。用设备名明确指向某台设备时才输出 named；代词“它”省略 device_scope，由后端沿用只读焦点。查询澄清输出 intent:clarify、about:query、reason:ambiguous_ref 或 missing_slot，可带 slot，不输出 question 或系统事实。',
  '例：“默认路线有哪些点位”查 route_config / points；“默认路线的任务优先级是什么”查 route_config / default_priority；“任务中有没有默认路线”同时查 task / current / route 和 route_config / points；“上一个任务的优先级”查 task / last / priority；“查任务状态”没有指代时查 task / none / status；“机器狗正在执行什么”查 device / current_task；“有哪些设备/设备状态”查 device / status（device_scope.scope:"all"）；“有哪些点位/默认区域1有哪些点位”查 point / list；“明天有哪些定时任务”查 schedule / list；“当前选定的区域是哪个/现在限定在哪个区域”查 session / scope_area；“当前目标设备是哪台”查 session / target_device。'
];
