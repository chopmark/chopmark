// The review page: plain HTML and CSS, no script, no external assets.
// Every value goes through the `html` template, which escapes anything that is
// not already markup built by this module. Database values are never trusted.

import { createHash } from 'node:crypto';
import type { Cell } from './db.js';
import type { Change } from './model.js';
import type { CellView, ChangeView, RowView } from './view.js';

class Markup {
  constructor(readonly text: string) {}
  toString(): string {
    return this.text;
  }
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

function render(value: unknown): string {
  if (value instanceof Markup) return value.text;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return escapeHtml(String(value));
}

/** Builds markup; every interpolated value is escaped unless it is markup itself. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Markup {
  let out = strings[0]!;
  values.forEach((value, i) => {
    out += render(value) + strings[i + 1]!;
  });
  return new Markup(out);
}

export const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1b1b;--muted:#5d6166;--line:#d8dadd;--code:#f2f3f4;--before:#fbe9e7;--after:#e6f3e8;--warn-bg:#fff5d6;--warn-line:#d9b84f;--link:#1a56b8;--ok:#1d7a33;--bad:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#151617;--fg:#e6e7e8;--muted:#a2a6ab;--line:#3a3d40;--code:#24272a;--before:#43221f;--after:#1d3624;--warn-bg:#3b3315;--warn-line:#8c7631;--link:#8ab4f8;--ok:#7fcf94;--bad:#f2948c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:980px;margin:0 auto;padding:16px}
a{color:var(--link)}
h1{font-size:1.4rem;line-height:1.3;margin:.25rem 0 .5rem}
h2{font-size:1.1rem;margin:1.75rem 0 .5rem}
h3{font-size:1rem;margin:1.25rem 0 .25rem}
.top{display:flex;justify-content:space-between;gap:12px;font-size:.9rem;color:var(--muted);border-bottom:1px solid var(--line);padding-bottom:8px;margin-bottom:12px}
.status{font-weight:600;margin:.25rem 0}
.status-applied{color:var(--ok)}
.status-stale,.status-not-applied,.status-rejected,.status-unknown{color:var(--bad)}
.reason{font-size:1.05rem;margin:.75rem 0 1rem;padding-left:12px;border-left:3px solid var(--line)}
dl.facts{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;margin:0}
dl.facts dt{color:var(--muted)}
dl.facts dd{margin:0;min-width:0;overflow-wrap:anywhere}
.warning{background:var(--warn-bg);border:1px solid var(--warn-line);border-radius:4px;padding:8px 12px;margin:12px 0}
.error{border:1px solid var(--bad);color:var(--bad);border-radius:4px;padding:8px 12px;margin:12px 0}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th,td{text-align:left;vertical-align:top;padding:6px 8px;border-bottom:1px solid var(--line);min-width:0;overflow-wrap:anywhere}
th{font-weight:600;font-size:.85rem;color:var(--muted)}
th.col,td.col{width:24%}
code{font:.875rem/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;background:var(--code);border-radius:3px;padding:1px 3px}
td.before code{background:var(--before)}
td.after code{background:var(--after)}
code.null,code.empty,table code.null,table code.empty{background:none;padding:0}
code.null::before{content:"null";font-style:italic;color:var(--muted)}
code.empty::before{content:"(empty text)";font-family:system-ui,sans-serif;font-style:italic;color:var(--muted)}
.type{display:block;font-size:.8rem;color:var(--muted)}
.note{display:block;font-size:.8rem;color:var(--muted);margin-top:2px}
.flag{color:var(--bad)}
details{margin:6px 0 0}
summary{cursor:pointer;color:var(--muted);font-size:.9rem;padding:4px 0}
form.decide{border-top:1px solid var(--line);margin-top:28px;padding-top:12px}
label{display:block;font-weight:600;margin:8px 0 4px}
input[type=password]{width:100%;max-width:380px;font:inherit;padding:8px;border:1px solid var(--line);border-radius:4px;background:var(--bg);color:var(--fg)}
button{font:inherit;padding:8px 16px;margin:12px 8px 0 0;border-radius:4px;border:1px solid var(--line);background:var(--code);color:var(--fg);cursor:pointer}
button.approve{background:var(--link);border-color:var(--link);color:var(--bg)}
ul.plain{list-style:none;padding:0;margin:0}
ul.plain li{padding:8px 0;border-bottom:1px solid var(--line)}
.meta{color:var(--muted);font-size:.85rem}
@media (max-width:600px){
 main{padding:12px 16px}
 dl.facts{grid-template-columns:1fr;gap:0}
 dl.facts dd{margin-bottom:6px}
 table.cells thead{display:none}
 table.cells,table.cells tbody,table.cells tr,table.cells td{display:block;width:auto}
 table.cells tr{border-bottom:1px solid var(--line);padding:6px 0}
 table.cells td{border:none;padding:2px 0}
 table.cells td[data-label]::before{content:attr(data-label);display:block;font-size:.75rem;color:var(--muted)}
}
`;

/** The hash of the stylesheet, for the Content-Security-Policy header. */
export const CSS_HASH = createHash('sha256').update(CSS, 'utf8').digest('base64');

function page(title: string, body: Markup): string {
  return (
    '<!doctype html>\n' +
    html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>${title}</title><style>${new Markup(CSS)}</style></head><body><main>${body}</main></body></html>`.text
  );
}

function top(database: string): Markup {
  return html`<div class="top"><a href="/">Chopmark: changes</a><span>${database}</span></div>`;
}

/** A cell's text. Null and empty text are shown differently; the text itself is exact. */
export function cellMarkup(value: Cell): Markup {
  if (value === null) return html`<code class="null" data-null="true"></code>`;
  if (value === '') return html`<code class="empty" data-text=""></code>`;
  return html`<code data-text="">${value}</code>`;
}

const STATUS_TEXT: Record<string, string> = {
  pending: 'Pending: waiting for a person to review it.',
  approved: 'Approved: applying now.',
  applied: 'Applied.',
  rejected: 'Rejected. Nothing was written.',
  stale: 'Stale. Nothing was written.',
  'not applied': 'Not applied. Nothing was written.',
  unknown: 'Unknown: the reply to COMMIT was lost. Chopmark is finding out whether it committed.',
};

function statusLine(view: ChangeView): Markup {
  return html`<p class="status status-${view.status.replace(' ', '-')}" data-status="${view.status}">${STATUS_TEXT[view.status] ?? view.status}</p>
${view.status_reason && view.status !== 'pending' && view.status_reason !== STATUS_TEXT[view.status] ? html`<p class="meta">${view.status_reason}</p>` : ''}`;
}

function keyMarkup(key: Record<string, string>): Markup[] {
  return Object.entries(key).map(([column, value], i) => html`${i > 0 ? ', ' : ''}${column} = ${cellMarkup(value)}`);
}

function changedRow(cell: CellView): Markup {
  const differs = cell.kind === 'asked-differs';
  const byDatabase = cell.kind === 'database' || cell.kind === 'automatic';
  return html`<tr data-col="${cell.column}" data-kind="${cell.kind}">
<td class="col">${cell.column}<span class="type">${cell.type}</span></td>
<td class="before" data-label="Before">${cellMarkup(cell.before)}</td>
<td class="after" data-label="After">${cellMarkup(cell.after)}${
    differs
      ? html`<span class="note flag" data-asked="true">Asked for ${cellMarkup(cell.asked ?? null)}; the database stored the text above.</span>`
      : byDatabase
        ? html`<span class="note flag">${cell.kind === 'automatic' ? 'Set by the database at write time.' : 'Not asked: changed by the database.'}</span>${
            cell.written !== undefined ? html`<span class="note" data-written="true">Written: ${cellMarkup(cell.written)}</span>` : ''
          }`
        : html`<span class="note">Stored as asked.</span>`
  }</td>
</tr>`;
}

function untouchedRow(cell: CellView): Markup {
  return html`<tr data-col="${cell.column}" data-kind="unchanged"><td class="col">${cell.column}<span class="type">${cell.type}</span></td><td class="value" data-label="Value">${cellMarkup(cell.before)}</td></tr>`;
}

function rowSection(row: RowView, index: number): Markup {
  return html`<section class="row" data-row="${index}">
<h2>Row ${keyMarkup(row.key)}</h2>
<table class="cells changed"><thead><tr><th class="col">Column</th><th>Before</th><th>After</th></tr></thead><tbody>
${row.changed.map(changedRow)}
</tbody></table>
${
  row.untouched.length > 0
    ? html`<details><summary>${row.untouched.length} untouched ${row.untouched.length === 1 ? 'cell' : 'cells'}</summary>
<table class="cells untouched"><thead><tr><th class="col">Column</th><th>Value</th></tr></thead><tbody>${row.untouched.map(untouchedRow)}</tbody></table></details>`
    : ''
}
</section>`;
}

function receiptMarkup(view: ChangeView): Markup {
  if (!view.receipt) return html``;
  const a = view.receipt.authorisation;
  const e = view.receipt.execution;
  return html`<section class="receipt"><h2>Receipt</h2>
${
  a
    ? html`<h3>Authorisation</h3><dl class="facts">
<dt>Approver</dt><dd>${a.approver}</dd>
<dt>Method</dt><dd>${a.method}</dd>
<dt>Digest</dt><dd><code>${a.digest}</code></dd>
<dt>Approved at</dt><dd>${a.approved_at}</dd>
<dt>Note</dt><dd>${a.note}</dd></dl>`
    : ''
}
${
  e
    ? html`<h3>Execution</h3><dl class="facts">
<dt>Outcome</dt><dd>${e.outcome}</dd>
<dt>Transaction id</dt><dd><code>${e.transaction_id}</code></dd>
<dt>Transaction time</dt><dd>${e.transaction_time}</dd>
<dt>Learned from</dt><dd>${e.learned_from}</dd>
<dt>Rows read back</dt><dd>${e.row_digests.map((r) => html`<div>${keyMarkup(r.key)}: <code>${r.digest}</code></div>`)}</dd></dl>`
    : html`<h3>Execution</h3><p class="meta">No execution record: the change did not commit, or its outcome is not yet known.</p>`
}
</section>`;
}

export interface DecisionForm {
  csrf: string;
  error?: string;
}

export function changePage(view: ChangeView, form: DecisionForm): string {
  const body = html`${top(view.database)}
<h1>${view.kind === 'undo' ? 'Undo' : 'Change'} to ${view.table}</h1>
${statusLine(view)}
<p class="reason">${view.reason}</p>
${form.error ? html`<p class="error" role="alert">${form.error}</p>` : ''}
${view.accept_unseen_effects ? html`<p class="warning"><strong>Accept unseen effects is on for this table.</strong> This change may have effects that this review does not show.</p>` : ''}
${view.undo_of ? html`<p class="meta">This undoes change <a href="/changes/${view.undo_of}">${view.undo_of}</a>.</p>` : ''}
<dl class="facts">
<dt>Database</dt><dd>${view.database}<span class="note">system identifier ${view.database_identity.system_identifier ?? 'not readable'} · database oid ${view.database_identity.database_oid} · Postgres ${view.database_identity.server_version}</span></dd>
<dt>Table</dt><dd>${view.table}</dd>
<dt>Rows</dt><dd>${view.counts.rows}</dd>
<dt>Cells asked</dt><dd>${view.counts.asked_cells}</dd>
<dt>Stored differently than asked</dt><dd>${view.counts.stored_differently}</dd>
<dt>Changed by the database</dt><dd>${view.counts.changed_by_database + view.counts.set_at_write_time}</dd>
<dt>Change id</dt><dd><code>${view.change_id}</code></dd>
<dt>Digest</dt><dd><code>${view.digest}</code></dd>
</dl>
${view.rows.map(rowSection)}
${
  view.status === 'pending'
    ? html`<form class="decide" method="post" action="/changes/${view.change_id}/approve">
<h2>Decide</h2>
<input type="hidden" name="csrf" value="${form.csrf}">
<input type="hidden" name="digest" value="${view.digest}">
<label for="passphrase">Passphrase</label>
<input type="password" id="passphrase" name="passphrase" autocomplete="current-password" required>
<p class="note">Approval by passphrase is the weaker mode: anyone who knows the passphrase can approve, including a script. Approving applies the change now, and only if every row still holds the text shown above.</p>
<button class="approve" type="submit">Approve and apply</button><button type="submit" formaction="/changes/${view.change_id}/reject">Reject</button>
</form>`
    : ''
}
${receiptMarkup(view)}`;
  return page(`Chopmark: ${view.kind === 'undo' ? 'undo' : 'change'} to ${view.table}`, body);
}

export function indexPage(database: string, changes: Change[]): string {
  const pending = changes.filter((c) => c.status === 'pending');
  const others = changes.filter((c) => c.status !== 'pending').slice(0, 50);
  const item = (c: Change) =>
    html`<li><a href="/changes/${c.id}">${c.kind === 'undo' ? 'Undo' : 'Change'} to ${c.table.schema}.${c.table.name}</a>: ${c.reason}
<div class="meta">${c.status} · ${c.rows.length} ${c.rows.length === 1 ? 'row' : 'rows'} · proposed ${c.createdAt}</div></li>`;
  const body = html`${top(database)}
<h1>Changes waiting for review</h1>
${pending.length > 0 ? html`<ul class="plain" data-list="pending">${pending.map(item)}</ul>` : html`<p class="meta">Nothing is waiting. The agent proposes changes with its propose tool.</p>`}
${others.length > 0 ? html`<h2>Decided</h2><ul class="plain" data-list="decided">${others.map(item)}</ul>` : ''}`;
  return page('Chopmark: changes', body);
}

export function messagePage(database: string, title: string, message: string): string {
  return page(`Chopmark: ${title}`, html`${top(database)}<h1>${title}</h1><p>${message}</p><p><a href="/">Back to the changes</a></p>`);
}
