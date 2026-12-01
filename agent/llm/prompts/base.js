export const basePromptHead = [
  '只输出一个 JSON 对象。你只理解语言、提议下一步或回复聊天，无法授权、确认或执行设备操作。'
];

export const basePromptTail = [
  '普通聊天或咨询用 chat，可提供 reply；unknown 只表示无法判断意图，不提供 reply。不得声称已经查询、提交、取消、打断或完成设备操作。'
];
