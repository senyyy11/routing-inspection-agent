import { useEffect, useState } from 'react';

const empty = { version: null, tasks: [] };

export function useTaskFeed(chatId) {
  const [feed, setFeed] = useState(empty);
  const [reconnecting, setReconnecting] = useState(false);
  function applySnapshot(version, tasks) {
    if (version == null) return;
    setFeed(previous => previous.version !== null && BigInt(version) < BigInt(previous.version)
      ? previous : { version, tasks });
  }
  useEffect(() => {
    if (!chatId) return;
    const source = new EventSource(`/api/chats/${chatId}/task/events`);
    source.onopen = () => setReconnecting(false);
    source.onerror = () => setReconnecting(true);
    source.addEventListener('task_snapshot', event => {
      const { version, tasks } = JSON.parse(event.data);
      applySnapshot(version, tasks);
    });
    source.addEventListener('task_changed', event => {
      const { version, task } = JSON.parse(event.data);
      setFeed(previous => {
        if (previous.version !== null && BigInt(version) <= BigInt(previous.version)) return previous;
        const exists = previous.tasks.some(item => item.id === task.id);
        return { version, tasks: exists ? previous.tasks.map(item => item.id === task.id ? task : item) : [task, ...previous.tasks] };
      });
    });
    return () => source.close();
  }, [chatId]);
  return { ...feed, reconnecting, applySnapshot };
}
