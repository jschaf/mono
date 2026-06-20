import type {PostgresDB} from '../types/pg.ts';

/**
 * Body of a `WITH RECURSIVE` CTE named `domain_base_type` that maps every
 * `pg_type` oid to the oid, name, and class of the base type it ultimately
 * resolves to. Non-domain types map to themselves; domain types
 * (`typtype = 'd'`) recurse through `pg_type.typbasetype` until a non-domain
 * base type is reached (handling domains-over-domains).
 *
 * Columns: `oid`, `"baseOID"`, `"baseType"`, `"baseTypeClass"`.
 *
 * Embed it as the leading CTE of a larger query, e.g.
 * ``WITH RECURSIVE ${DOMAIN_BASE_TYPE_CTE}, other AS (...) SELECT ...``.
 * Postgres `DOMAIN` columns must be decoded/parsed using their base type
 * because that is the wire format Postgres sends them in.
 */
export const DOMAIN_BASE_TYPE_CTE = /*sql*/ `domain_base_type AS (
  SELECT
    oid,
    oid AS "baseOID",
    typname AS "baseType",
    typtype AS "baseTypeClass"
  FROM pg_catalog.pg_type
  WHERE typtype <> 'd'

  UNION ALL

  SELECT
    domain_type.oid,
    domain_base_type."baseOID",
    domain_base_type."baseType",
    domain_base_type."baseTypeClass"
  FROM pg_catalog.pg_type AS domain_type
  JOIN domain_base_type ON domain_base_type.oid = domain_type.typbasetype
  WHERE domain_type.typtype = 'd'
)`;

/**
 * Returns a map from each domain type's oid to the oid of the base type it
 * ultimately resolves to. Only domains are included (entries where the base
 * type differs from the type itself).
 */
export async function getDomainBaseTypeOIDs(
  db: PostgresDB,
): Promise<Map<number, number>> {
  const rows = await db.unsafe<{oid: number; baseOID: number}[]>(/*sql*/ `
    WITH RECURSIVE ${DOMAIN_BASE_TYPE_CTE}
    SELECT oid::int4 AS oid, "baseOID"::int4 AS "baseOID"
    FROM domain_base_type
    WHERE oid <> "baseOID"`);
  return new Map(rows.map(({oid, baseOID}) => [oid, baseOID]));
}
