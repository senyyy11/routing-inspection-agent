import { catalog, catalogPoint, pointSeeds } from '../catalog.js';

export async function migratePoints(db, demo = true) {
  const { rows: [existing] } = await db.query(`SELECT to_regclass('inspection_points') IS NOT NULL AS has_table,
    EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('inspection_points')
      AND attname='default_route_order' AND NOT attisdropped) AS has_order`);
  await db.query(`CREATE TABLE IF NOT EXISTS inspection_points (
    point_id text PRIMARY KEY, number text, name text NOT NULL, aliases text[] NOT NULL DEFAULT '{}',
    region text NOT NULL, type text NOT NULL, coords jsonb NOT NULL, description text NOT NULL,
    available_on text[] NOT NULL DEFAULT '{}', status text NOT NULL CHECK(status IN ('enabled','disabled')),
    detection text NOT NULL
  )`);
  await db.query('ALTER TABLE inspection_points ADD COLUMN IF NOT EXISTS sort_order integer, ADD COLUMN IF NOT EXISTS default_route_order integer');
  if (demo && !existing.has_table) await db.query(`INSERT INTO inspection_points(point_id,number,name,aliases,region,type,coords,description,available_on,status,detection,sort_order,default_route_order)
    SELECT point_id,number,name,aliases,region,type,coords,description,available_on,status,detection,sort_order,default_route_order
    FROM jsonb_to_recordset($1::jsonb) AS p(point_id text,number text,name text,aliases text[],region text,type text,
      coords jsonb,description text,available_on text[],status text,detection text,sort_order integer,default_route_order integer)
    ON CONFLICT(point_id) DO NOTHING`, [JSON.stringify(pointSeeds.map((point, index) => ({ ...point,
      sort_order: index + 1, default_route_order: index + 1 })))]);
  if (demo && existing.has_table && !existing.has_order) await db.query(`UPDATE inspection_points AS p SET sort_order=s.ord,default_route_order=s.ord
    FROM unnest($1::text[]) WITH ORDINALITY AS s(id,ord)
    WHERE p.point_id=s.id AND p.sort_order IS NULL AND p.default_route_order IS NULL`, [catalog.defaultRoute]);
}

export async function readPointCatalog(db, baseCatalog = catalog) {
  const { rows } = await db.query('SELECT * FROM inspection_points ORDER BY sort_order NULLS LAST, point_id');
  const defaultRoute = rows.filter(point => point.default_route_order !== null)
    .sort((a, b) => a.default_route_order - b.default_route_order).map(point => point.point_id);
  return { ...baseCatalog, points: rows.map(catalogPoint), defaultRoute };
}
