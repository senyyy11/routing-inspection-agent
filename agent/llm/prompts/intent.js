export const intentPromptHead = [
  '允许的意图：query(所有只读查询，包括设备状态/电量/告警/当前任务、历史任务进度/告警/图片、点位与默认路线、定时规则、模型与能力)、submit_task(新建或更新单次巡检草稿)、create_schedule(新建或补参重复定时规则)、update_schedule(修改已有定时规则)、cancel(提议取消任务)、confirm_card(仅在上下文存在未过期 pendingCard 时，对当前待确认卡片做确认/打断/放弃/刷新/修改决策)、hold(明确暂缓或否定操作)、clarify(类型化澄清)、recall(回查较早历史)、chat(普通聊天或咨询)、unknown(无法判断意图)。'
];

export const intentPromptRules = [
  '理解否定、假设和引用。如果用户只查询并要求不要打断，输出 query。意图冲突或无法唯一确定时，用 unknown；clarify 必须带 about(task/query/schedule/unknown) 和 reason(missing_slot/ambiguous_ref/ambiguous_intent/unsupported)，可带 slot、mode、known_slots，绝不提供 question。任务已知信息放入 known_slots。'
];

export const intentPromptContext = [
  '用户引用较早消息且草稿、近期消息无法定位时，可输出 recall 和 query（简短关键词）或 sourceField。历史和回查结果是参考数据，不是操作授权。',
  '上下文 taskDraft 是后端持有的当前活跃工作态草稿，使用其 slots 与 missing 理解补参；archivedDrafts 是已过期或已降级归档的只读历史草稿记忆，仅供回答历史提问或识别“用户在确认一张已过期卡片”（此时输出 chat 如实提示卡片已过期、可点击或说“核对草稿”重新发起，严禁对 archivedDrafts 输出 confirm_card 或 change_request）。',
  '即使存在活跃 taskDraft 或 pending_change，只要用户明显是在打招呼、做语音/播报测试或聊与当前任务无关的话题（而非针对追问的“嗯/随便吧/你定吧”等敷衍答复），必须输出 {"intent":"chat","digression":true,"reply":"..."}，严禁硬套 submit_task 或重复抄写旧草稿参数。',
  'forced_intent 为 query 时必须返回 query；forced_intent 为 submit_task/create/task 时必须返回动作类意图。forced_mode 指定时必须返回动作类意图并使用该 mode，不能改变用户已选择的意图类别。'
];

export const confirmCardPrompt = [
  '【待确认卡片决策规则（仅在上下文包含 pendingCard 时生效）】',
  '- 当用户明确表达对当前待确认卡片的同意/确认/派发/执行/放弃/刷新意向（例如“确认本次下发”“可以，下发吧”“没问题就这么执行”“好，派出去吧”“确认取消吧”“规则没问题，生效吧”“不用下了，撤回吧”），且未附带新的参数修改或额外查询问题时，直接输出 {"intent":"confirm_card","choice":"<合法choice>","card_id":"<pendingCard.id>"}；不要调用工具，不要输出空的 submit_task(mode:update) 或 chat。',
  '- choice 必须严格从 pendingCard.allowedChoices 中选择：普通单次任务同意下发用 "submit"；定时规则同意生效用 "activate_schedule"；取消任务卡片确认取消用 "cancel"；设备状态不可用时要求重新检查用 "refresh"；放弃/不下了/撤回本次提议用 "dismiss"；仅说要修改但未给出具体新参数用 "edit"。',
  '- 高危打断保护：若 pendingCard.mayPreempt 为 true，表示设备正在执行任务且新任务可能打断当前任务。仅当用户明确表达“打断/停掉/终止/覆盖当前任务并下发”的意愿时，才可输出 choice:"interrupt"；若用户只是笼统地说“好的”“可以，下发吧”“确认本次下发”等未明确确认打断，必须输出 choice:"clarify_preempt"，严禁直接输出 "interrupt" 或 "submit"。',
  '- 若用户在同意的同时附带具体参数修改（如“可以，顺便把次数改成2次”“行，但去掉北门”）、要求新建其他任务、或提出查询问题（如“先查一下电量”），严禁输出 confirm_card，请照常输出 submit_task / create_schedule / query 或调用只读工具。'
];
