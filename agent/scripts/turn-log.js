import { readTurnLogs } from '../backend/turn-log.js';
import { replayTurn } from './turn-replay.js';

const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const records = await readTurnLogs(option('--dir'), {
  conversation_id: option('--conversation'), turn_id: option('--turn')
});
if (args.includes('--replay')) {
  if (records.length !== 1) throw new Error('请用 --conversation 和 --turn 选定一条回合记录。');
  console.log(JSON.stringify(await replayTurn(records[0]), null, 2));
} else {
  for (const record of records) console.log(JSON.stringify(record));
}
