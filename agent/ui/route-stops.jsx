const DETECTION_LABELS = {
  window: '开关窗',
  leaves: '落叶',
  fire: '火情',
  illegal_parking: '车辆违停'
};

const GLOBAL_DETECTION_LABELS = {
  leaves: '落叶检测（全程）',
  illegal_parking: '车辆违停检测（全程）'
};

export function formatGlobalDetections(details = {}) {
  if (typeof details.globalDetectionLabels === 'string' && details.globalDetectionLabels.trim()) {
    return details.globalDetectionLabels.trim();
  }
  if (Array.isArray(details.globalDetectionLabels) && details.globalDetectionLabels.length) {
    const joined = details.globalDetectionLabels.map(item => String(item ?? '').trim()).filter(Boolean).join(' · ');
    if (joined) return joined;
  }
  const globals = Array.isArray(details.global_detections) ? details.global_detections : [];
  const labels = globals
    .filter(code => code && code !== 'fire')
    .map(code => GLOBAL_DETECTION_LABELS[code] ?? `${code}（全程）`);
  labels.push('火情检测（默认全程开启）');
  return [...new Set(labels)].join(' · ');
}

function stopDetectionLabel(point, fallbackPoint) {
  const skill = point.skill ?? fallbackPoint?.skill;
  if (typeof skill === 'string' && skill.trim()) return skill.trim();
  const detections = Array.isArray(point.detections)
    ? point.detections
    : Array.isArray(fallbackPoint?.detections) ? fallbackPoint.detections : [];
  if (!detections.length) return '';
  return detections
    .map(code => DETECTION_LABELS[code] ?? (typeof code === 'string' ? code.trim() : ''))
    .filter(Boolean)
    .join('、');
}

export function RouteStops({ details, onReplace, disabled }) {
  const locations = details.locations ?? details.points.map(point => typeof point === 'string' ? { name: point } : point);
  const diff = details.routeDiff;
  return <section className="proposal-route" aria-label="巡检路线">
    <div className="route-heading"><strong>巡检路线</strong><small>共 {locations.length} 个点位</small></div>
    <ol className="route-stops" role="list">{locations.map((point, index) => {
      const detectionLabel = stopDetectionLabel(point, details.points?.[index]);
      const matchedRegions = Array.isArray(point.matched_regions)
        ? point.matched_regions.filter(region => region && !String(point.name ?? '').includes(region))
        : [];
      return <li key={`${index}:${point.point_id ?? point.name}`}>
        <span className="route-stop-name">{point.name}</span>
        {matchedRegions.length > 0 && <small>{matchedRegions.join('、')}区域</small>}
        {detectionLabel && <small>{detectionLabel}</small>}
        {point.query && !['id', 'name', 'selected'].includes(point.match_by) && <small>由「{point.query}」匹配</small>}
        {onReplace && point.alternatives?.length > 0 && <details>
          <summary>更换点位<span className="sr-only">（第 {index + 1} 站）</span></summary>
          <div className="route-alternatives">{point.alternatives.map(item => {
            const region = item.region || (Array.isArray(item.regions) ? item.regions.join('、') : '');
            return <button key={item.point_id} type="button"
              disabled={disabled} onClick={() => onReplace(index, item)}>{item.name}{region ? `（${region}）` : ''}</button>;
          })}</div>
        </details>}
      </li>;
    })}</ol>
    {diff && <section className={diff.warn ? 'route-difference route-difference--warning' : 'route-difference'} aria-label="与上一版相比">
      <strong>与上一版相比</strong>
      <div>{diff.beforeCount} 个点位 → {diff.afterCount} 个点位</div>
      {diff.reordered?.length > 0 && <div>已调整顺序：{diff.reordered.join('、')}{diff.movedToFront && ' 移到最前'}</div>}
      {diff.added.length > 0 && <div>新增：{diff.added.join('、')}</div>}
      {diff.removed.length > 0 && <div>移除：{diff.removed.join('、')}</div>}
      {diff.warn && <div>本次修改使路线从 {diff.beforeCount} 个点位减少为 {diff.afterCount} 个，请确认。</div>}
    </section>}
    {details.fixedRoute && <p className="proposal-hint">该规则将变为固定点位列表，之后新增的点位不会自动加入。</p>}
  </section>;
}
