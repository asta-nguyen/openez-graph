import type { WorkspaceRepository } from "../../packages/db/src/sqlite/index";

/**
 * chunks_search is contentless, so its text cannot be read back. These read what it does hold: the
 * terms indexed for each row, in order (fts5vocab), keyed by chunk id, to compare with the terms
 * the same tokenizer makes of the expected text.
 */
export async function indexedSearchTerms(
  repo: WorkspaceRepository,
): Promise<Record<string, string[]>> {
  await repo.executeRaw(
    "CREATE VIRTUAL TABLE IF NOT EXISTS temp.chunks_search_terms USING fts5vocab(main, chunks_search, instance)",
  );
  const rows = await repo.queryRaw(
    `SELECT c.id AS chunk_id, v.term AS term FROM temp.chunks_search_terms v
     JOIN chunks c ON c.fts_key = v.doc
     WHERE v.col = 'search_text' ORDER BY v.doc, v.offset`,
  );
  const terms: Record<string, string[]> = {};
  for (const row of rows) (terms[String(row.chunk_id)] ??= []).push(String(row.term));
  return terms;
}

/** The terms chunks_search's tokenizer makes of each text. */
export async function termsOf(repo: WorkspaceRepository, texts: string[]): Promise<string[][]> {
  await repo.executeRaw(
    "CREATE VIRTUAL TABLE IF NOT EXISTS temp.expected_fts USING fts5(search_text, tokenize = 'unicode61')",
  );
  await repo.executeRaw(
    "CREATE VIRTUAL TABLE IF NOT EXISTS temp.expected_fts_terms USING fts5vocab(temp, expected_fts, instance)",
  );
  await repo.executeRaw("DELETE FROM temp.expected_fts");
  for (const [index, text] of texts.entries()) {
    await repo.executeRaw("INSERT INTO temp.expected_fts (rowid, search_text) VALUES (?, ?)", [
      index + 1,
      text,
    ]);
  }
  const rows = await repo.queryRaw(
    "SELECT doc, term FROM temp.expected_fts_terms ORDER BY doc, offset",
  );
  return texts.map((_, index) =>
    rows.filter((row) => Number(row.doc) === index + 1).map((row) => String(row.term)),
  );
}
