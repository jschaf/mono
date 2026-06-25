import {beforeEach, describe, expect} from 'vitest';
import {type PgTest, test} from '../test/db.ts';
import type {PostgresDB} from '../types/pg.ts';
import {getTypeParsers} from './pg-type-parser.ts';

describe('pg-type-parser domain types', () => {
  let sql: PostgresDB;

  beforeEach<PgTest>(async ({testDBs}) => {
    sql = await testDBs.create('pg_type_parser_domain_test');
    return () => testDBs.drop(sql);
  });

  test('parses arrays whose element type is a domain using the element base type', async () => {
    await sql.unsafe(`
      CREATE DOMAIN uint AS int4 CHECK (VALUE >= 0);
      CREATE DOMAIN nested_uint AS uint;
    `);

    const [{uintArrayOID, nestedUintArrayOID}] = await sql<
      {uintArrayOID: number; nestedUintArrayOID: number}[]
    >`
      SELECT
        'uint[]'::regtype::oid::int4 AS "uintArrayOID",
        'nested_uint[]'::regtype::oid::int4 AS "nestedUintArrayOID"`;

    const parsers = await getTypeParsers(sql, {returnJsonAsString: true});

    expect(parsers.getTypeParser(uintArrayOID)('{1,2,3}')).toEqual([1, 2, 3]);
    expect(parsers.getTypeParser(nestedUintArrayOID)('{4,5,6}')).toEqual([
      4, 5, 6,
    ]);
  });

  test('parses domains over arrays using the base array type', async () => {
    await sql.unsafe(`
      CREATE DOMAIN uint AS int4 CHECK (VALUE >= 0);
      CREATE DOMAIN uints AS uint[];
      CREATE DOMAIN uints_alias AS uints;
      CREATE DOMAIN ints AS int4[];
      CREATE DOMAIN ints_alias AS ints;
    `);

    const [{uintsOID, uintsAliasOID, intsOID, intsAliasOID}] = await sql<
      {
        uintsOID: number;
        uintsAliasOID: number;
        intsOID: number;
        intsAliasOID: number;
      }[]
    >`
      SELECT
        'uints'::regtype::oid::int4 AS "uintsOID",
        'uints_alias'::regtype::oid::int4 AS "uintsAliasOID",
        'ints'::regtype::oid::int4 AS "intsOID",
        'ints_alias'::regtype::oid::int4 AS "intsAliasOID"`;

    const parsers = await getTypeParsers(sql, {returnJsonAsString: true});

    expect(parsers.getTypeParser(uintsOID)('{1,2,3}')).toEqual([1, 2, 3]);
    expect(parsers.getTypeParser(uintsAliasOID)('{4,5,6}')).toEqual([4, 5, 6]);
    expect(parsers.getTypeParser(intsOID)('{7,8,9}')).toEqual([7, 8, 9]);
    expect(parsers.getTypeParser(intsAliasOID)('{10,11,12}')).toEqual([
      10, 11, 12,
    ]);
  });
});
