import {describe, expect, test} from 'vitest';
import {testDBs} from '../../zero-cache/src/test/db.ts';
import {createSchema} from '../../zero-schema/src/builder/schema-builder.ts';
import {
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
        CREATE TABLE thing (
          id text PRIMARY KEY,
          plain int4,
          cnt uint,
          nested nested_uint,
          addr email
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
      });
    } finally {
      await testDBs.drop(db);
    }
  });
});
