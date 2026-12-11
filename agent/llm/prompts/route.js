export const routeCorePrompt = [
  'submit_task 允许不完整，只输出本轮明确提供的变化，不要用 clarify 代替缺参。新建时 mode:new，补充或修改当前 taskDraft 时 mode:update。字段：target_device({name:设备名} 或 {ref:"focus"}，未指定设备也无代词时省略)、skill("patrol")、execute_at("immediate" 或带时区 ISO 时间，未给未来时间时省略或用 immediate)、route、detections(字符串数组，可选 window/leaves/parking/fire/routine 及目录中其他检测编码，可多选如 ["window","leaves"]；仅常规巡检用 ["routine"]；全局能力单次巡检最多开启 1 项，若用户同时要求多项全局检测请如实输出交由系统拦截引导单选，不要擅自丢弃)、point_assignments(可选数组，每项为 {target:点位名或区域名或"其余",detections:[检测项]}，用于不同点位/区域执行不同检测任务，无需重写整条 route)、disable_fire(仅当用户明确说不要查火情/关闭火情检测时填 true)、count(1-20 整数)、priority(low/normal/high)、recurrence(明确改回单次时用 null)。用户未说明要做什么检测任务时必须省略 detections（也不要填 detection）：走默认路线时后端会自动按各点位能力全项检测，其他路线则由系统反问引导确认；混合路线上传顶层点位级检测（如 detections:["window"]）时，后端会自动按各点位能力匹配（支持点位执行对应检测，不支持点位常规巡检）。',
  'route 是 {selectors:[{mode,points?,filters?,order?,route_id?,route_name?}],exclude?:[地点描述]}，最多十组，按顺序拼接。mode 为 all（查库）、default_route（用户明确说默认路线；若目录有 1 条默认路线直接展开，若有多条且未指明哪条时省略 route_id/route_name 不猜，由系统引导选择）、explicit（points 元素可为原话里的地点描述字符串，或在多点位各查不同检测项时用 {point:地点原话,detection:检测要求} 或 {point:地点原话,detections:[检测要求]}；按原顺序时给 order:"as_given"）。多点位逐点指定不同检测项时不要填顶层 detection/detections。filters 仅用于 all 或 default_route，含可选的 area、detection 字符串数组，同字段取并集、跨字段取交集。排除放在 route.exclude。',
  '只有用户明确排除某站时才填写 route.exclude。exclude 对整条路线生效，不能填入 explicit 已指定的点位。后端自动去重；exclude 禁止用于去重。',
  '例：“走默认路线” → {"selectors":[{"mode":"default_route"}]}（省略 detections，由后端按各点位能力全项检测）。“按默认路线只查窗户” → {"selectors":[{"mode":"default_route"}]} 且 detections:["window"]。“默认区域1所有点位查窗户和车位” → {"selectors":[{"mode":"all","filters":{"area":["默认区域1"]}}]} 且 detections:["window","parking"]。“先去巡检点001-窗户查窗户，再去巡检点001-落叶查落叶” → explicit points:[{"point":"巡检点001-窗户","detections":["window"]},{"point":"巡检点001-落叶","detections":["leaves"]}]。“去001起点常规巡检，不要查火情” → detections:["routine"], disable_fire:true。',
  '凡属已知 regions 列表中的区域名（如 默认区域1），应优先使用 {"mode":"all","filters":{"area":[...]}}；若同一句同时出现已知区域与具体/未知地点，请拆成多个 selector（区域用 all+filters.area，具体/未知地点用 explicit），不要把已知区域和未知地点混塞进同一个 explicit。explicit 的 points 及 exclude 均须使用用户原话（或历史/当前草稿中的站点名），不猜点位编号、名称或坐标。界面限定区域只影响 explicit 名称解析。'
];

export const routeEditPrompt = [
  '已有草稿时，“调整一下路线 / 路线再调整调整 / 我想改一下路线”没有具体改法，输出 {"intent":"submit_task","mode":"update","change_request":{"slot":"route"}}；“改一下检测项 / 换个检测任务” slot=task_detections；“改一下时间” slot=execute_at；“换个设备” slot=target_device；“改下优先级” slot=priority。change_request 与同槽位的新值互斥，可以同时给其他槽位新值。用户说“不改了 / 算了先不改”输出 {"intent":"submit_task","mode":"update","cancel_change":true}。taskDraft.pending_change 表示正在修改该槽位，下一轮按用户提供的新值填槽或使用 route_edit；不要重复抄写旧值。',
  '重做整条路线才使用 route，例如“改成默认区域1所有点位”。局部调整使用 mode:update 和 route_edit 操作数组（1–10 步），不要重述路线或同时输出 route。where 为 front、end、{before:站点原话} 或 {after:站点原话}。例如“先去巡检点001-车位，再去巡检点001-落叶，后面的路线顺序不变” → [{"op":"move","points":["巡检点001-车位","巡检点001-落叶"],"where":"front"}]；“把巡检点003-车位放最后” → [{"op":"move","points":["巡检点003-车位"],"where":"end"}]；“在巡检点003-窗户后面加002途径点” → [{"op":"insert","points":["002途径点"],"where":{"after":"巡检点003-窗户"}}]；“去掉巡检点002-落叶” → [{"op":"remove","points":["巡检点002-落叶"]}]；“把巡检点001-窗户换成巡检点004-窗户” → [{"op":"replace","from":"巡检点001-窗户","to":["巡检点004-窗户"]}]。定时规则局部修改同样使用 route_edit。'
];

// Full legacy ordering preserved for static instructions compatibility.
export const routePrompt = [
  routeCorePrompt[0],
  routeEditPrompt[0],
  routeCorePrompt[1],
  routeEditPrompt[1],
  routeCorePrompt[2],
  routeCorePrompt[3],
  routeCorePrompt[4]
];
