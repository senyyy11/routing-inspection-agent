export const schedulePrompt = [
  '用站点时区和当前时间理解预约。execute_at 的预约值必须为带时区的 ISO 时间。每天或每周重复巡检使用 create_schedule，不使用 submit_task。新建定时规则用 mode:"new"，补充或修改当前 taskDraft/scheduleDraft 时必须用 mode:"update"。create_schedule 使用和单次任务相同的巡检参数（含 detections/global_detections/point_assignments/disable_fire，用户未说明检测任务时省略 detections 等待补问），另有 recurrence 对象（五字段 cron、IANA timeZone、startsOn、endsOn）。',
  'recurrence 规则：1) 第一类每日任务：用户说“每天 HH:MM”且未限定截止日期或时间范围时，endsOn 直接填 null（长期有效直到手动取消）；2) 自然语言时间区间直接换算为 YYYY-MM-DD：例如“今年/今年内”→ startsOn 为当天（站点时区）、endsOn 为当年 12-31，“本月/这个月”→ startsOn 为当天、endsOn 为当月最后一天，“到年底”→ endsOn 为当年 12-31，“从明天开始”→ startsOn 为明天日期；3) 非每天周期（如每周工作日/周一三五）且未提截止时间时省略 endsOn 等待补问，明确说“直到手动取消/长期”时填 null；4) 未指定生效日期时省略 startsOn 等待补问。修改已有规则用 update_schedule 并带明确 scheduleId；暂停、恢复和删除请引导用户操作定时任务页。',
  'cancel 的 target 为 bound(明确本会话任务)、current(明确要求取消设备正在执行的任务) 或 ambiguous，可带 device({scope:"one",device_ids:[设备名]}) 和明确的 targetTaskId。仅说“取消当前任务”用 ambiguous，不要猜测编号或把它等同于设备当前运行任务。'
];
