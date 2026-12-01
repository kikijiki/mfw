/**
 * Opens a project's database as its binding's own, writes one row into it and
 * ends. For a test that must have no earlier connection in its own process:
 * `close()` leaves a SQLite connection open until it is collected.
 *
 *   bound-database.ts <home> <root> <binding id> <row>
 */
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { sql } from "drizzle-orm";
import { openBoundDatabase } from "../../src/database-binding.ts";
import { projectBinding } from "../../src/project-binding.ts";
import { openResourceStore } from "../../src/resources/store.ts";

const [home = "", root = "", id = "", row = ""] = process.argv.slice(2);
const records = await openResourceStore(home, {
	processBootId: "t",
	kernelBootId: null,
});
const bound = await openBoundDatabase({
	mfwDir: join(root, ".mfw"),
	binding: projectBinding(id, root),
	preBinding: false,
	records,
});
bound.handle.close();
records.close();
const handle = await openProjectDb(join(root, ".mfw"));
await handle.db
	.insert(engineKv)
	.values({ key: row, value: {}, updatedAt: new Date() });
// All of it in the database file: a test may take the journals away.
await handle.db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
handle.close();
process.exit(0);
