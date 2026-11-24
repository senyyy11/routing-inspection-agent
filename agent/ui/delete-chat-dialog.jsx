import { useEffect, useRef } from 'react';

export function DeleteChatDialog({ chat, error, busy, onCancel, onConfirm }) {
  const dialogRef = useRef(null);
  const cancelRef = useRef(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    cancelRef.current.focus();
    return () => dialog.close();
  }, []);

  return <dialog ref={dialogRef} className="delete-dialog" aria-labelledby="delete-dialog-title"
    aria-describedby="delete-dialog-description" aria-busy={busy}
    onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}>
    <button type="button" className="delete-dialog-close" aria-label="关闭删除确认" disabled={busy} onClick={onCancel}>×</button>
    <h2 id="delete-dialog-title">删除会话？</h2>
    <p id="delete-dialog-description">「{chat.title || '新任务'}」将从会话列表中移除。此操作无法在页面撤销。</p>
    {error && <p className="delete-dialog-error" role="alert">{error}</p>}
    <footer>
      <button type="button" ref={cancelRef} disabled={busy} onClick={onCancel}>取消</button>
      <button type="button" className="delete-dialog-confirm" disabled={busy} onClick={onConfirm}>
        {busy ? '正在删除…' : '删除会话'}</button>
    </footer>
  </dialog>;
}
