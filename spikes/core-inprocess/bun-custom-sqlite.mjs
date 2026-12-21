// Bun on macOS: the system SQLite omits extension loading, so core's DatabaseSync open fails.
// Point bun:sqlite at a full SQLite build before core loads. This is process-global.
const { Database } = await import("bun:sqlite")
Database.setCustomSQLite(process.env.SQLITE_LIB ?? "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib")
await import("./spike.mjs")
