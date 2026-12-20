import type { Database } from "bun:sqlite";

export type Selection = { root: number; reply: number };
export function sharedQueue(db: Database, author: string) {
  db.run(`CREATE TABLE IF NOT EXISTS pull_queue(
 author TEXT,repo TEXT,pr INTEGER,reply INTEGER,root INTEGER,state TEXT,
 revision INTEGER PRIMARY KEY AUTOINCREMENT, UNIQUE(author,repo,pr,reply))`);
  function read(repo: string, pr: number) {
    const rows = db
      .query<
        Selection & { state: string; revision: number },
        [string, string, number]
      >("SELECT root,reply,state,revision FROM pull_queue WHERE author=? AND repo=? AND pr=? ORDER BY revision")
      .all(author, repo, pr);
    return {
      revision: rows.at(-1)?.revision ?? 0,
      replies: rows
        .filter((r) => r.state === "queued")
        .map(({ root, reply }) => ({ root, reply })),
      states: new Map(rows.map((r) => [r.reply, r.state])),
    };
  }
  function mark(
    repo: string,
    pr: number,
    r: Selection,
    state: "queued" | "removed" | "submitted"
  ) {
    db.run(
      "INSERT OR REPLACE INTO pull_queue(author,repo,pr,reply,root,state) VALUES(?,?,?,?,?,?)",
      [author, repo, pr, r.reply, r.root, state]
    );
  }
  return { read, mark };
}
