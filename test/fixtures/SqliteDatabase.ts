import { DatabaseSync } from "node:sqlite";
import type { SqliteDatabase, SqliteValue } from "@earendil-works/chord/sqlite";

/**
 * A portable SQLite facade over `node:sqlite` for host seam tests.
 *
 * `close()` is deliberately a no-op: a seam test simulates a process crash by
 * closing the Harness and reopening it over the same database. The test owns
 * the `DatabaseSync` and closes it when the scenario ends.
 */
export const sqliteDatabase = (database: DatabaseSync): SqliteDatabase => {
  const statement = (sql: string) => database.prepare(sql);

  return {
    exec: (sql) => {
      database.exec(sql);

      return Promise.resolve();
    },
    run: (sql, ...params) => {
      statement(sql).run(...params);

      return Promise.resolve();
    },
    runCounted: (sql, ...params) => Promise.resolve(Number(statement(sql).run(...params).changes)),
    get: <T extends object>(sql: string, ...params: SqliteValue[]) =>
      // SAFETY: rows read back through pi-durable's own schema are the record shape its caller wrote.
      // oxlint-disable-next-line enfect/prefer-option-over-null -- `SqliteExecutor.get` answers `undefined` for no row, so this adapter must too.
      Promise.resolve(statement(sql).get(...params)) as Promise<T | undefined>,
    all: <T extends object>(sql: string, ...params: SqliteValue[]) =>
      // SAFETY: rows read back through pi-durable's own schema are the record shape its caller wrote.
      Promise.resolve(statement(sql).all(...params)) as Promise<T[]>,
    transaction: async (callback) => {
      database.exec("BEGIN");

      try {
        const result = await callback({
          exec: (sql) => {
            database.exec(sql);

            return Promise.resolve();
          },
          run: (sql, ...params) => {
            statement(sql).run(...params);

            return Promise.resolve();
          },
          runCounted: (sql, ...params) =>
            Promise.resolve(Number(statement(sql).run(...params).changes)),
          get: <T extends object>(sql: string, ...params: SqliteValue[]) =>
            // SAFETY: rows read back through pi-durable's own schema are the record shape its caller wrote.
            // oxlint-disable-next-line enfect/prefer-option-over-null -- `SqliteExecutor.get` answers `undefined` for no row, so this adapter must too.
            Promise.resolve(statement(sql).get(...params)) as Promise<T | undefined>,
          all: <T extends object>(sql: string, ...params: SqliteValue[]) =>
            // SAFETY: rows read back through pi-durable's own schema are the record shape its caller wrote.
            Promise.resolve(statement(sql).all(...params)) as Promise<T[]>,
        });

        database.exec("COMMIT");

        return result;
      } catch (cause) {
        database.exec("ROLLBACK");
        throw cause;
      }
    },
    close: () => Promise.resolve(),
  };
};
