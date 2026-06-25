import {describe, expect, test} from 'vitest';
import {testDBs} from '../../zero-cache/src/test/db.ts';
import {createSchema} from '../../zero-schema/src/builder/schema-builder.ts';
import {
  json,
  number,
  string,
  table,
} from '../../zero-schema/src/builder/table-builder.ts';
import type {DBTransaction} from '../../zql/src/mutate/custom.ts';
import {getServerSchema} from './schema.ts';

describe('getServerSchema with domain types', () => {
  test('resolves domains to base types, leaves others unchanged', async () => {
    const db = await testDBs.create('server_schema_domain_test');
    try {
      await db.unsafe(`
        CREATE DOMAIN uint AS int4 CHECK (VALUE >= 0);
        CREATE DOMAIN nested_uint AS uint;
        CREATE DOMAIN email AS varchar(20);
        CREATE DOMAIN uints AS uint[];
        CREATE DOMAIN uints_alias AS uints;
        CREATE DOMAIN ints AS int4[];
        CREATE DOMAIN ints_alias AS ints;
        CREATE TABLE thing (
          id text PRIMARY KEY,
          plain int4,
          cnt uint,
          nested nested_uint,
          addr email,
          counts uint[],
          domain_counts uints,
          domain_counts_alias uints_alias,
          int_counts ints,
          int_counts_alias ints_alias
        );
      `);

      const schema = createSchema({
        tables: [
          table('thing')
            .columns({
              id: string(),
              plain: number(),
              cnt: number(),
              nested: number(),
              addr: string(),
              counts: json(),
              domain_counts: json(),
              domain_counts_alias: json(),
              int_counts: json(),
              int_counts_alias: json(),
            })
            .primaryKey('id'),
        ],
        relationships: [],
      });

      const tx: DBTransaction<unknown> = {
        wrappedTransaction: null,
        query: (text: string, values: unknown[]) =>
          db.unsafe(text, values as never[]),
        runQuery: () => Promise.reject(new Error('not implemented')),
      };

      // Before the fix, the domain-over-domain column resolved to
      // 'USER-DEFINED' and getServerSchema threw an incompatibility error.
      const serverSchema = await getServerSchema(tx, schema);

      expect(serverSchema.thing).toMatchObject({
        // Non-domain and scalar-domain columns keep information_schema's
        // SQL-standard names (information_schema already resolves a scalar
        // domain's base type).
        plain: {type: 'integer', isEnum: false, isArray: false},
        cnt: {type: 'integer', isEnum: false, isArray: false},
        addr: {type: 'character varying(20)', isEnum: false, isArray: false},
        // Domain-over-domain is resolved via the recursive CTE.
        nested: {type: 'int4', isEnum: false, isArray: false},
        counts: {type: 'int4', isEnum: false, isArray: true},
        domain_counts: {type: 'int4', isEnum: false, isArray: true},
        domain_counts_alias: {type: 'int4', isEnum: false, isArray: true},
        int_counts: {type: 'int4', isEnum: false, isArray: true},
        int_counts_alias: {type: 'int4', isEnum: false, isArray: true},
      });
    } finally {
      await testDBs.drop(db);
    }
  });
});
