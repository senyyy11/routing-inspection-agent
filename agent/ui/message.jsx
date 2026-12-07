import { terminalTask } from '../agent/task-state.js';
import { FallbackChoices, ProposalCard, SlotChoices, TaskChoices, TaskStateCard } from './proposal-card.jsx';
import { ThinkingPanel } from './thinking-panel.jsx';

export function Message({ message, pendingId, locationChoiceId, pendingRouteEditId, taskDraft, conversationDeviceId, interpretationId, debug, fallback, disabled, confirmationDisabled, archived, taskById, taskByDeviceId, onChoice, onAction, onScope, ttsEnabled = false, speakingMessageId = null, onReplay, onStopSpeaking }) {
  const user = message.role === 'user';
  const task = taskById.get(message.dispatch?.id) ?? taskByDeviceId.get(`${message.dispatch?.deviceId}/${message.dispatch?.taskId}`);
  const target = taskById.get(message.card?.localTaskId);
  const canReplay = !user && !message.streaming && Boolean(message.text?.trim()) && Boolean(ttsEnabled);
  const isSpeaking = Boolean(
    canReplay
    && speakingMessageId != null
    && (
      (message.id != null && speakingMessageId === message.id)
      || (message.clientKey != null && speakingMessageId === message.clientKey)
    )
  );
  return <article className={'message ' + (user ? 'user-message' : 'assistant-message')} data-message-role={message.role}>
    {!user && <span className="reply-mark" aria-hidden="true">✳</span>}
    <div className="message-content">
      {!user && <ThinkingPanel steps={message.thinkingSteps} thinkingText={message.thinkingText} streaming={Boolean(message.streaming)} />}
      {message.kind === 'chat' && <small>模型回复</small>}
      <div className="message-text">{message.text || <span className="working">{message.stage ?? '正在处理'}</span>}
        {message.streaming && message.text && <span className="caret" aria-hidden="true" />}
      </div>
      {message.card && <ProposalCard card={message.card} current={message.card.id === pendingId}
        disabled={confirmationDisabled || archived} targetEnded={terminalTask(target?.status)} onChoice={onChoice} onAction={onAction} />}
      {message.scopeOptions?.length > 0 && !archived && <div className="route-alternatives">
        <button type="button" disabled={disabled} onClick={() => onScope('')}>取消区域限制</button>
        {message.scopeOptions.map(name => <button type="button" key={name} disabled={disabled} onClick={() => onScope(name)}>切换到{name}</button>)}
      </div>}
      {message.locationChoice?.id === locationChoiceId && locationChoiceId && !archived &&
        <section className="proposal-card task-choices" aria-label="选择巡检点位"><footer>
          {message.locationChoice.candidates.map(point => <button key={point.point_id} type="button" disabled={disabled}
            onClick={() => onAction(`选择${point.name}`, { type: 'choose_location', id: locationChoiceId, pointId: point.point_id })}>
            {point.name}（{point.region}）</button>)}
        </footer></section>}
      {message.taskChoices && <TaskChoices choices={message.taskChoices} taskById={taskById}
        disabled={disabled || archived} onAction={onAction} />}
      {message.queryOptions?.length > 0 && !archived && <section className="proposal-card task-choices" aria-label="选择查询对象"><footer>
        {message.queryOptions.map(({ label, ...option }, index) => <button type="button" key={index} disabled={disabled}
          onClick={() => onAction(`查询${label}`, { ...option, type: 'query_selection' })}>{label}</button>)}
      </footer></section>}
      {message.slotOptions?.length > 0 && !archived && <SlotChoices options={message.slotOptions}
        taskDraft={taskDraft} pendingRouteEditId={pendingRouteEditId} conversationDeviceId={conversationDeviceId}
        disabled={disabled} onAction={onAction} />}
      {message.fallback && !archived && <FallbackChoices message={message} fallback={fallback} disabled={disabled} onAction={onAction} />}
      {message.clarificationChoice && !archived && <section className="proposal-card task-choices" aria-label="澄清请求">
        {message.clarificationChoice.id !== interpretationId ? <small>已过期</small> : <footer>
          {(message.clarificationChoice.kind === 'mode'
            ? [['update', '修改当前草稿'], ['new', '新建任务']] : [['query', '查询信息'], ['submit_task', '下发任务']]).map(([value, label]) =>
            <button type="button" key={value} disabled={disabled}
              onClick={() => onAction(label, { type: 'choose_interpretation', id: message.clarificationChoice.id,
                [message.clarificationChoice.kind === 'mode' ? 'forced_mode' : 'forced_intent']: value })}>{label}</button>)}
        </footer>}
      </section>}
      {debug && !user && message.debug && <small className="message-debug">
        {message.debug.intent ?? '—'} · {message.debug.source ?? '—'} · {message.debug.fallback_reason ?? '无兜底'} · {message.debug.retried ? '已重试' : '未重试'} · {message.debug.model_id ?? '服务商未返回模型 ID'}
      </small>}
      {task && <TaskStateCard task={task} disabled={disabled || archived} onAction={onAction} />}
      {message.images?.filter(image => /^https?:\/\/|^data:image\/svg\+xml,/.test(image.url)).map((image, index) =>
        <img key={index} src={image.url} alt={image.label ?? '巡检图片'} loading="lazy" />)}
      {canReplay && <div className="message-voice-actions">
        <button
          type="button"
          className={'quiet voice-replay' + (isSpeaking ? ' voice-replay--active' : '')}
          aria-label={isSpeaking ? '停止播报' : '重播'}
          onClick={() => isSpeaking
            ? onStopSpeaking?.()
            : onReplay?.({ ...message, card: message.card?.id === pendingId ? message.card : undefined })}
        >
          {isSpeaking ? '停止' : '重播'}
        </button>
      </div>}
    </div>
  </article>;
}
