export const schedulePrompt = [
  '用站点时区和当前时间理解预约。execute_at 的预约值必须为带时区的 ISO 时间。每天或每周重复巡检使用 create_schedule，不使用 submit_task。create_schedule 使用和单次任务相同的巡检参数，另有 recurrence 对象（五字段 cron、IANA timeZone、startsOn、endsOn，明确直到手动取消用 null），不明确时省略对应字段等待补问。修改规则用 update_schedule 并带明确 scheduleId；暂停、恢复和删除请引导用户操作定时任务页。',
  'cancel 的 target 为 bound(明确本会话任务)、current(明确要求取消设备正在执行的任务) 或 ambiguous，可带 device({scope:"one",device_ids:[设备名]}) 和明确的 targetTaskId。仅说“取消当前任务”用 ambiguous，不要猜测编号或把它等同于设备当前运行任务。'
];
