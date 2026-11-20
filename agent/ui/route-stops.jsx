export function RouteStops({ details, onReplace, disabled }) {
  const locations = details.locations ?? details.points.map(point => typeof point === 'string' ? { name: point } : point);
  const diff = details.routeDiff;
  return <section className="proposal-route" aria-label="巡检路线">
    <div className="route-heading"><strong>巡检路线</strong><small>共 {locations.length} 个点位</small></div>
    <ol className="route-stops" role="list">{locations.map((point, index) => <li key={`${index}:${point.point_id ?? point.name}`}>
      <span className="route-stop-name">{point.name}{point.number && <span>（{point.number}）</span>}</span>
      {(point.skill ?? details.points[index]?.skill) && <small>{point.skill ?? details.points[index].skill}</small>}
      {point.query && !['id', 'name', 'selected'].includes(point.match_by) && <small>由「{point.query}」匹配</small>}
      {onReplace && point.alternatives?.length > 0 && <details>
        <summary>更换点位<span className="sr-only">（第 {index + 1} 站）</span></summary>
        <div className="route-alternatives">{point.alternatives.map(item => <button key={item.point_id} type="button"
          disabled={disabled} onClick={() => onReplace(index, item)}>{item.name}（{item.region}）</button>)}</div>
      </details>}
    </li>)}</ol>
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
