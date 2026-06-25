import {assert} from '../../shared/src/asserts.ts';
import type {Enum} from '../../shared/src/enum.ts';
import {must} from '../../shared/src/must.ts';
import {formatPg, sql} from '../../z2s/src/sql.ts';
import {DOMAIN_BASE_TYPE_CTE} from '../../zero-cache/src/db/pg-domain-types.ts';
import * as PostgresTypeClass from '../../zero-cache/src/db/postgres-type-class-enum.ts';
import {dataTypeToZqlValueType} from '../../zero-cache/src/types/pg-data-type.ts';
import type {Schema} from '../../zero-types/src/schema.ts';
import type {ServerSchema} from '../../zero-types/src/server-schema.ts';
import type {DBTransaction} from '../../zql/src/mutate/custom.ts';

type PostgresTypeClass = Enum<typeof PostgresTypeClass>;

type ServerSchemaRow = {
  schema: string;
  table: string;
  column: string;
  dataType: string;
  length: string | null;
  precision: string | null;
  scale: string | null;
  typtype: PostgresTypeClass;
  typename: string;
  elemTyptype: PostgresTypeClass | null;
  elemTypname: string | null;
};

export async function getServerSchema<S extends Schema>(
  dbTransaction: DBTransaction<unknown>,
  schema: S,
): Promise<ServerSchema> {
  const schemaTablePairs: [string, string][] = Object.values(schema.tables).map(
    ({name, serverName}) => {
      let schemaTablePair: [string, string] = ['public', serverName ?? name];
      if (serverName) {
        const firstPeriod = serverName.indexOf('.');
        if (firstPeriod > -1) {
          schemaTablePair = [
            serverName.substring(0, firstPeriod),
            serverName.substring(firstPeriod + 1, serverName.length),
          ];
        }
      }
      return schemaTablePair;
    },
  );

  if (schemaTablePairs.length === 0) {
    return {}; // No pairs to query for
  }

  // Cast all inputs to text and all outputs to text to avoid
  // any conversions customer's DBTransaction impl has on other types.
  const inClause = sql.join(
    schemaTablePairs.map(
      ([schema, table]) => sql`(${schema}::text, ${table}::text)`,
    ),
    ',',
  );
  const query = sql`
      WITH RECURSIVE ${sql.__dangerous__rawValue(DOMAIN_BASE_TYPE_CTE)}
      SELECT
          c.table_schema::text AS schema,
          c.table_name::text AS table,
          c.column_name::text AS column,
          -- information_schema already resolves a column's scalar domain to its
          -- base type (data_type/udt_name report the base). The only case it
          -- leaves unresolved is a domain over a domain, where t itself is still
          -- a domain (typtype = 'd'); resolve that via the recursive CTE. All
          -- other columns keep their original information_schema output.
          CASE WHEN t.typtype = 'd'
               THEN CASE WHEN resolved_t."baseTypeArrayDims" > 0
                         THEN 'ARRAY'
                         ELSE resolved_t."baseType"::text
                    END
               ELSE c.data_type::text
          END AS "dataType",
          c.character_maximum_length AS length,
          c.numeric_precision AS precision,
          c.numeric_scale AS scale,
          CASE WHEN t.typtype = 'd' THEN resolved_t."baseTypeClass"::text ELSE t.typtype::text END AS typtype,
          CASE WHEN t.typtype = 'd' THEN resolved_t."baseType"::text ELSE t.typname::text END AS typename,
          CASE WHEN et.oid IS NOT NULL
               THEN resolved_et."baseTypeClass"::text
               ELSE NULL END AS "elemTyptype",
          CASE WHEN et.oid IS NOT NULL
               THEN resolved_et."baseType"::text
               ELSE NULL END AS "elemTypname"
      FROM
          information_schema.columns c
      JOIN
          pg_catalog.pg_namespace n ON c.udt_schema = n.nspname
      JOIN
          pg_catalog.pg_type t ON c.udt_name = t.typname AND t.typnamespace = n.oid
      JOIN
          domain_base_type AS resolved_t ON resolved_t.oid = t.oid
      JOIN
          pg_catalog.pg_type base_t ON base_t.oid = resolved_t."baseOID"
      LEFT JOIN
          pg_catalog.pg_type et ON et.oid = COALESCE(
            NULLIF(t.typelem, 0),
            CASE WHEN resolved_t."baseTypeArrayDims" > 0
                 THEN NULLIF(base_t.typelem, 0)
                 ELSE NULL
            END
          )
      LEFT JOIN
          domain_base_type AS resolved_et ON resolved_et.oid = et.oid
      WHERE
          (c.table_schema, c.table_name) IN (${inClause})
    `;
  const {text, values} = formatPg(query);
  const results: Iterable<ServerSchemaRow> = (await dbTransaction.query(
    text,
    values,
  )) as Iterable<ServerSchemaRow>;

  const serverSchema: ServerSchema = {};

  for (const row of results) {
    const tableName =
      row.schema === 'public' ? row.table : `${row.schema}.${row.table}`;
    let tableSchema = serverSchema[tableName];
    if (!tableSchema) {
      tableSchema = {};
      serverSchema[tableName] = tableSchema;
    }
    const isArray = row.elemTyptype !== null;
    const isEnum = (row.elemTyptype ?? row.typtype) === PostgresTypeClass.Enum;
    let type = row.dataType.toLowerCase();
    if (isArray) {
      type = must(
        row.elemTypname,
        `Array column "${row.column}" in table "${tableName}" is missing element type name`,
      );
    } else if (isEnum) {
      type = row.typename;
    } else if (
      type === 'user-defined' &&
      dataTypeToZqlValueType(row.typename, false, false) !== undefined
    ) {
      type = row.typename;
    }
    if (
      (type === 'bpchar' ||
        type === 'character' ||
        type === 'character varying' ||
        type === 'varchar') &&
      row.length
    ) {
      type = `${type}(${row.length})`;
    }
    if (
      (type === 'numeric' || type === 'decimal') &&
      row.precision !== null &&
      row.scale !== null
    ) {
      type = `${type}(${row.precision}, ${row.scale})`;
    }
    tableSchema[row.column] = {
      type,
      isEnum,
      isArray,
    };
  }

  const errors = checkSchemasAreCompatible(schema, serverSchema);
  assert(errors.length === 0, () => makeSchemaIncompatibleErrorMessage(errors));

  return serverSchema;
}

function makeSchemaIncompatibleErrorMessage(
  errors: SchemaIncompatibilityError[],
) {
  if (errors.length === 0) {
    return 'No schema incompatibilities found.';
  }

  const messages: string[] = [];

  for (const error of errors) {
    switch (error.type) {
      case 'missingTable':
        messages.push(
          `Table "${error.table}" is defined in your zero schema but does not exist in the database.`,
        );
        break;
      case 'missingColumn':
        messages.push(
          `Column "${error.column}" in table "${error.table}" is defined in your zero schema but does not exist in the database.`,
        );
        break;
      case 'typeError':
        messages.push(
          `Type mismatch for column "${error.column}" in table "${error.table}": ${error.requiredType === undefined ? `${error.pgType} is currently unsupported in Zero. Please file a bug at https://bugs.rocicorp.dev/` : `${error.pgType} should be mapped to ${error.requiredType} in Zero not ${error.declaredType}.`}`,
        );
        break;
    }
  }

  return [
    'Schema incompatibility detected between your zero schema definition and the database:',
    '',
    ...messages.map(msg => `  - ${msg}`),
    '',
    'Please update your schema definition to match the database or migrate your database to match the schema.',
  ].join('\n');
}

export type SchemaIncompatibilityError =
  | {
      type: 'typeError';
      table: string;
      column: string;
      pgType: string;
      declaredType: string;
      requiredType: string | undefined;
    }
  | {
      type: 'missingColumn';
      table: string;
      column: string;
    }
  | {
      type: 'missingTable';
      table: string;
    };

export function checkSchemasAreCompatible(
  schema: Schema,
  serverSchema: ServerSchema,
): SchemaIncompatibilityError[] {
  const errors: SchemaIncompatibilityError[] = [];
  // Check that all tables in schema exist in serverSchema
  for (const table of Object.values(schema.tables)) {
    const serverTableName = table.serverName ?? table.name;

    if (!serverSchema[serverTableName]) {
      errors.push({
        type: 'missingTable',
        table: serverTableName,
      });
      continue;
    }

    // Check that all columns in the table exist in serverSchema
    for (const [columnName, column] of Object.entries(table.columns)) {
      const serverColumnName = column.serverName ?? columnName;

      if (!serverSchema[serverTableName][serverColumnName]) {
        errors.push({
          type: 'missingColumn',
          table: serverTableName,
          column: serverColumnName,
        });
        continue;
      }

      // Check type compatibility
      const serverColumn = serverSchema[serverTableName][serverColumnName];
      const declaredType = column.type;
      const pgType = serverColumn.type;
      const requiredType = dataTypeToZqlValueType(
        pgType,
        serverColumn.isEnum,
        serverColumn.isArray,
      );
      if (requiredType !== declaredType) {
        errors.push({
          type: 'typeError',
          table: serverTableName,
          column: serverColumnName,
          pgType,
          declaredType,
          requiredType,
        });
      }
    }
  }

  return errors;
}
