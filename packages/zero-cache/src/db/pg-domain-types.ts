import type {PostgresDB} from '../types/pg.ts';

/**
 * Body of a `WITH RECURSIVE` CTE named `domain_base_type` that maps every
 * `pg_type` oid to the oid, name, and class of the base type it ultimately
 * resolves to. Non-domain types map to themselves; domain types
 * (`typtype = 'd'`) recurse through `pg_type.typbasetype` until a non-domain
 * base type is reached (handling domains-over-domains).
 *
 * Columns: `oid`, `"baseOID"`, `"baseType"`, `"baseTypeClass"`,
 * `"baseTypeArrayDims"`.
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
    typtype AS "baseTypeClass",
    0 AS "baseTypeArrayDims"
  FROM pg_catalog.pg_type
  WHERE typtype <> 'd'

  UNION ALL

  SELECT
    domain_type.oid,
    domain_base_type."baseOID",
    domain_base_type."baseType",
    domain_base_type."baseTypeClass",
    COALESCE(
      NULLIF(domain_type.typndims, 0),
      domain_base_type."baseTypeArrayDims"
    ) AS "baseTypeArrayDims"
  FROM pg_catalog.pg_type AS domain_type
  JOIN domain_base_type ON domain_base_type.oid = domain_type.typbasetype
  WHERE domain_type.typtype = 'd'
)`;

export type DomainTypeOIDMaps = {
  /**
   * Maps each domain type's oid to the oid of the base type it ultimately
   * resolves to. Only domains are included.
   */
  baseOIDs: Map<number, number>;

  /**
   * Maps array type oids whose element type is a domain to the corresponding
   * array type oid for the element domain's base type.
   */
  arrayBaseOIDs: Map<number, number>;
};

export async function getDomainTypeOIDMaps(
  db: PostgresDB,
): Promise<DomainTypeOIDMaps> {
  const rows = await db.unsafe<
    {
      oid: number | null;
      baseOID: number | null;
      arrayOID: number | null;
      baseArrayOID: number | null;
    }[]
  >(/*sql*/ `
    WITH RECURSIVE ${DOMAIN_BASE_TYPE_CTE},
    domain_base_oids AS (
      SELECT oid::int4 AS oid, "baseOID"::int4 AS "baseOID"
      FROM domain_base_type
      WHERE oid <> "baseOID"
    ),
    domain_array_base_oids AS (
      SELECT
        array_type.oid::int4 AS "arrayOID",
        base_elem_type.typarray::int4 AS "baseArrayOID"
      FROM pg_catalog.pg_type AS array_type
      JOIN domain_base_type AS elem_base
        ON elem_base.oid = array_type.typelem
      JOIN pg_catalog.pg_type AS base_elem_type
        ON base_elem_type.oid = elem_base."baseOID"
      WHERE array_type.typcategory = 'A'
        AND elem_base.oid <> elem_base."baseOID"
        AND base_elem_type.typarray <> 0
    )
    SELECT oid, "baseOID", NULL::int4 AS "arrayOID", NULL::int4 AS "baseArrayOID"
    FROM domain_base_oids
    UNION ALL
    SELECT NULL::int4 AS oid, NULL::int4 AS "baseOID", "arrayOID", "baseArrayOID"
    FROM domain_array_base_oids`);

  const baseOIDs = new Map<number, number>();
  const arrayBaseOIDs = new Map<number, number>();
  for (const {oid, baseOID, arrayOID, baseArrayOID} of rows) {
    if (oid !== null && baseOID !== null) {
      baseOIDs.set(oid, baseOID);
    }
    if (arrayOID !== null && baseArrayOID !== null) {
      arrayBaseOIDs.set(arrayOID, baseArrayOID);
    }
  }
  return {baseOIDs, arrayBaseOIDs};
}

/**
 * Returns a map from each domain type's oid to the oid of the base type it
 * ultimately resolves to. Only domains are included (entries where the base
 * type differs from the type itself).
 */
export async function getDomainBaseTypeOIDs(
  db: PostgresDB,
): Promise<Map<number, number>> {
  return (await getDomainTypeOIDMaps(db)).baseOIDs;
}
