export function RouteStops({ details, onReplace, disabled }) {
  const locations = details.locations ?? details.points.map(point => typeof point === 'string' ? { name: point } : point);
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
  </section>;
}
