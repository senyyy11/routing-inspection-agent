export const routeCorePrompt = [
  'submit_task 允许不完整，只输出本轮明确提供的变化，不要用 clarify 代替缺参。新建时 mode:new，补充或修改当前 taskDraft 时 mode:update。字段：target_device({name:设备名} 或 {ref:"focus"}，未指定设备也无代词时省略)、skill("patrol")、execute_at("immediate" 或带时区 ISO 时间，未给未来时间时省略或用 immediate)、route、detection(所有站点统一要求某项检测时填写)、count(1-20 整数)、priority(low/normal/high)、recurrence(明确改回单次时用 null)。不要用点位默认检测替换用户明确要求的检测项。',
  'route 是 {selectors:[{mode,points?,filters?,order?}],exclude?:[地点描述]}，最多十组，按顺序拼接。mode 为 all（查库）、default_route（用户明确说默认路线）、explicit（points 元素可为原话里的地点描述字符串，或在多点位各查不同检测项时用 {point:地点原话,detection:检测要求}；按原顺序时给 order:"as_given"）。多点位逐点指定不同检测项时不要填顶层 detection。filters 仅用于 all 或 default_route，含可选的 area、detection 字符串数组，同字段取并集、跨字段取交集。排除放在 route.exclude。',
  '只有用户明确排除某站时才填写 route.exclude。exclude 对整条路线生效，不能填入 explicit 已指定的点位。后端自动去重；exclude 禁止用于去重。',
  '例：“执行默认巡检” → {"selectors":[{"mode":"default_route"}]}。“南区所有点位” → {"selectors":[{"mode":"all","filters":{"area":["南区"]}}]}。“南区火情点位”在 filters 同时写 area 和 detection。“默认路线只要东区”在 default_route 上附 area。“先北楼，再南区全部，排除南门”先 explicit points:["北楼"] 再 all filters.area:["南区"]，route.exclude:["南门"]。',
  'explicit 的 points 及 exclude 均须使用用户原话（或历史/当前草稿中的站点名），不猜点位编号、名称或坐标。界面限定区域只影响 explicit 名称解析。'
];

export const routeEditPrompt = [
  '已有草稿时，“调整一下路线 / 路线再调整调整 / 我想改一下路线”没有具体改法，输出 {"intent":"submit_task","mode":"update","change_request":{"slot":"route"}}；“改一下时间” slot=execute_at；“换个设备” slot=target_device；“改下优先级” slot=priority。change_request 与同槽位的新值互斥，可以同时给其他槽位新值。用户说“不改了 / 算了先不改”输出 {"intent":"submit_task","mode":"update","cancel_change":true}。taskDraft.pending_change 表示正在修改该槽位，下一轮按用户提供的新值填槽或使用 route_edit；不要重复抄写旧值。',
  '重做整条路线才使用 route，例如“改成南区所有点位”。局部调整使用 mode:update 和 route_edit 操作数组（1–10 步），不要重述路线或同时输出 route。where 为 front、end、{before:站点原话} 或 {after:站点原话}。例如“先去东门，再去连廊，然后去咖啡厅，后面的路线顺序不变” → [{"op":"move","points":["东门","连廊","咖啡厅"],"where":"front"}]；“把停车区放最后” → [{"op":"move","points":["停车区"],"where":"end"}]；“在连廊后面加北楼” → [{"op":"insert","points":["北楼"],"where":{"after":"连廊"}}]；“去掉转角咖啡” → [{"op":"remove","points":["转角咖啡"]}]；“把南门换成广场” → [{"op":"replace","from":"南门","to":["广场"]}]。定时规则局部修改同样使用 route_edit。'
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
