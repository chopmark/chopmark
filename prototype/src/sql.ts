// Identifiers in SQL.
//
// Schema, table and column names placed in SQL come only from the catalog.
// The `Ident` brand marks a name read from the catalog; `quoteIdent` accepts
// nothing else, so text sent by the agent cannot reach SQL as an identifier
// without a type error. Agent text is only ever compared with catalog names.

declare const fromCatalog: unique symbol;

/** A name as read from the Postgres catalog. */
export type Ident = string & { readonly [fromCatalog]: true };

/** Marks a string as read from the catalog. Use only on values returned by catalog queries. */
export function catalogName(value: string): Ident {
  return value as Ident;
}

/** Quotes a catalog name for SQL. */
export function quoteIdent(name: Ident): string {
  if (name.length === 0 || name.includes('\u0000')) {
    throw new Error('A catalog name was empty or contained a NUL byte.');
  }
  return '"' + name.replaceAll('"', '""') + '"';
}

export function qualifiedName(schema: Ident, name: Ident): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

/** Quotes a name chosen by Chopmark itself (role names), after checking it is plain. */
export function quoteOwnName(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new Error(`Chopmark names must be lower-case letters, digits and underscores: ${JSON.stringify(name)}`);
  }
  return '"' + name + '"';
}
