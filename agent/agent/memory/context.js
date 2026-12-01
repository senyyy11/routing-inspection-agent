// Use UTF-8 bytes as a conservative budget with providers that do not expose a tokenizer.
const historyBudget = 12000;

export function recentContext(messages) {
  let bytes = 0;
  let start = messages.length;
  const pairs = [];
  while (start >= 2) {
    const assistant = messages[--start];
    const user = messages[start - 1];
    if (assistant.role !== 'assistant' || user.role !== 'user') continue;
    start--;
    const pair = [user, assistant].map(({ role, text }) => ({ role, text }));
    bytes += Buffer.byteLength(JSON.stringify(pair));
    if (bytes > historyBudget) break;
    pairs.unshift(...pair);
  }
  return pairs;
}
