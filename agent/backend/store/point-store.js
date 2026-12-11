import { catalog, catalogPoint, detectionCatalog, pointSeeds } from '../catalog.js';

const legacyPointIds = [
  'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8',
  '1-1', '2-1', '3-1', '4-1', '5-1', '6-1',
  '1-2', '2-2', '3-2',
  '1-3', '2-3', '3-3', '4-3', '5-3'
];
const currentSeedMarker = 'pt-window-001';
const pointScopedDetections = Object.values(detectionCatalog)
  .filter(item => item.scope === 'point')
  .map(item => item.code);

export async function migratePoints(db, _demo = true) {
  await db.query(`CREATE TABLE IF NOT EXISTS inspection_points (
    point_id text PRIMARY KEY,
    number text,
    name text NOT NULL,
    aliases text[] NOT NULL DEFAULT '{}',
    region text NOT NULL,
    regions text[] NOT NULL DEFAULT '{}',
    type text NOT NULL,
    coords jsonb,
    description text NOT NULL,
    available_on text[] NOT NULL DEFAULT '{}',
    status text NOT NULL CHECK(status IN ('enabled','disabled')),
    detection text NOT NULL DEFAULT '',
    capabilities text[] NOT NULL DEFAULT '{}',
    sort_order integer,
    default_route_order integer
  )`);
  await db.query(`
    ALTER TABLE inspection_points
      ADD COLUMN IF NOT EXISTS sort_order integer,
      ADD COLUMN IF NOT EXISTS default_route_order integer,
      ADD COLUMN IF NOT EXISTS regions text[] NOT NULL DEFAULT '{}',
      ADD COLUMN IF NOT EXISTS capabilities text[] NOT NULL DEFAULT '{}',
      ALTER COLUMN coords DROP NOT NULL,
      ALTER COLUMN detection SET DEFAULT ''
  `);

  const { rows: [state] } = await db.query(`
    SELECT
      COUNT(*)::int AS total,
      EXISTS (SELECT 1 FROM inspection_points WHERE point_id = ANY($1::text[])) AS has_legacy,
      EXISTS (SELECT 1 FROM inspection_points WHERE point_id = $2) AS has_real
    FROM inspection_points
  `, [legacyPointIds, currentSeedMarker]);

  if (state.has_legacy && !state.has_real) {
    await db.query('DELETE FROM inspection_points WHERE point_id = ANY($1::text[])', [legacyPointIds]);
  }

  if (state.total === 0 || !state.has_real) {
    await db.query(`INSERT INTO inspection_points(
        point_id, number, name, aliases, region, regions, type, coords, description,
        available_on, status, detection, capabilities, sort_order, default_route_order
      )
      SELECT
        point_id, number, name, aliases, region, regions, type, coords, description,
        available_on, status, detection, capabilities, sort_order, default_route_order
      FROM jsonb_to_recordset($1::jsonb) AS p(
        point_id text, number text, name text, aliases text[], region text, regions text[],
        type text, coords jsonb, description text, available_on text[], status text,
        detection text, capabilities text[], sort_order integer, default_route_order integer
      )
      ON CONFLICT(point_id) DO NOTHING`, [
      JSON.stringify(pointSeeds.map((point, index) => ({
        ...point,
        sort_order: index + 1,
        default_route_order: null
      })))
    ]);
  }

  await db.query(`
    UPDATE inspection_points
    SET regions = ARRAY[region]
    WHERE cardinality(regions) = 0 AND region <> ''
  `);
  if (pointScopedDetections.length) {
    await db.query(`
      UPDATE inspection_points
      SET capabilities = ARRAY[detection]
      WHERE cardinality(capabilities) = 0 AND detection = ANY($1::text[])
    `, [pointScopedDetections]);
  }
}

export async function readPointCatalog(db, baseCatalog = catalog) {
  const { rows } = await db.query('SELECT * FROM inspection_points ORDER BY sort_order NULLS LAST, point_id');
  const points = rows.map(catalogPoint);
  const knownIds = new Set(points.map(point => point.id));
  const configuredRoutes = Array.isArray(baseCatalog.defaultRoutes) ? baseCatalog.defaultRoutes : catalog.defaultRoutes;
  const defaultRoutes = configuredRoutes
    .map(route => ({ ...route, points: (route.points ?? []).filter(id => knownIds.has(id)) }))
    .filter(route => route.points.length > 0);
  const defaultRoute = defaultRoutes[0]?.points ?? [];
  return { ...baseCatalog, points, defaultRoutes, defaultRoute };
}
