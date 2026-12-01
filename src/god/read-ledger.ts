// Runs in its own short-lived process: the database was written by an untrusted agent, and a crafted
// one (for example a view that recurses forever) must not be able to hang the harness.
import { DatabaseSync } from "node:sqlite"

const db = new DatabaseSync(process.argv[2]!, { readOnly: true })
const kind = db.prepare("SELECT type FROM sqlite_master WHERE name = 'ledger'").get() as { type?: string } | undefined
if (kind?.type !== "table") process.exit(2)
const rows = db.prepare("SELECT session_id, provider, model, input, output, reasoning, cache_read, cache_write, at, request_id FROM ledger WHERE at >= ? AND request_id IS NOT NULL LIMIT 20000").all(Number(process.argv[3]))
process.stdout.write(JSON.stringify(rows))
