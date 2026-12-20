import { Agent } from "agents";
import type { Profile, UserState } from "../../shared/types";
import { MIGRATIONS } from "./schema";

/**
 * One instance per user. The instance name is the user's normalized email.
 * The Worker derives the name from the verified Access JWT; clients never pick it.
 */
export class UserAgent extends Agent<Env, UserState> {
  initialState: UserState = { jobs: {} };

  async onStart(): Promise<void> {
    this.migrate();
  }

  /** Apply schema migrations that this object has not run yet. */
  private migrate(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL)`);
    const row = sql.exec<{ version: number }>(`SELECT version FROM schema_meta`).toArray()[0];
    const current = row?.version ?? 0;
    if (current >= MIGRATIONS.length) return;

    this.ctx.storage.transactionSync(() => {
      for (const migration of MIGRATIONS.slice(current)) {
        for (const statement of migration) sql.exec(statement);
      }
      if (row) sql.exec(`UPDATE schema_meta SET version = ?`, MIGRATIONS.length);
      else sql.exec(`INSERT INTO schema_meta (version) VALUES (?)`, MIGRATIONS.length);
    });
  }

  /** RPC from the Worker for `GET /api/me`. */
  async getProfile(): Promise<Profile> {
    const sql = this.ctx.storage.sql;
    const count = (table: "videos" | "items") =>
      sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
    return { email: this.name, videos: count("videos"), items: count("items") };
  }
}
