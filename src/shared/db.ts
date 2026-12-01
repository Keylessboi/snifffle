import { DatabaseSync } from "node:sqlite"

/** node:sqlite works in both Node 24 (tests, CLI) and the Bun runtime OpenCode loads plugins in. */
export function openDb(path: string, schema: string): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")
  db.exec(schema)
  return db
}

/** IMMEDIATE takes the write lock up front, so check-then-write is atomic across processes. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    db.exec("COMMIT")
    return result
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}
