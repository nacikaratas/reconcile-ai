'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  call,
  money,
  post,
  type Account,
  type Group,
  type Line,
  type RunReport,
  type Suggestion,
  type Summary,
} from '../lib/api';

type Tab = 'review' | 'matched' | 'unmatched';

const TIER_LABEL: Record<string, string> = {
  exact: 'Exact reference',
  amount_date: 'Amount + date',
  fuzzy: 'Fuzzy text',
  split: 'Split 1-N / N-1',
  embedding: 'Embedding',
  llm: 'LLM referee',
  manual: 'Manual',
};

function LineRow({ line, side }: { line: Line; side: 'bank' | 'ledger' }) {
  return (
    <div className={`ln ${side}`}>
      <div className="ln-top">
        <span className="date">{line.date}</span>
        <b className={Number(line.amount) < 0 ? 'neg' : 'pos'}>
          {money(line.amount)} {line.currency}
        </b>
      </div>
      <div className="ln-desc">{line.description || <i className="muted">no description</i>}</div>
      <div className="ln-meta">
        {line.counterparty && <span>{line.counterparty}</span>}
        {line.reference && <code>{line.reference}</code>}
        {line.externalId && <span className="muted">{line.externalId}</span>}
      </div>
    </div>
  );
}

function Confidence({ value }: { value: number }) {
  const cls = value >= 0.85 ? 'hi' : value >= 0.7 ? 'mid' : 'lo';
  return (
    <span className="conf" title={`confidence ${value}`}>
      <i className={cls} style={{ width: `${Math.round(value * 100)}%` }} />
      <b>{Math.round(value * 100)}%</b>
    </span>
  );
}

function GroupCard({ group, onDecide }: { group: Group; onDecide?: (id: number, action: 'approve' | 'reject') => void }) {
  return (
    <article className={`card ${group.status}`}>
      <header className="card-h">
        <span className={`tier t-${group.tier}`}>{TIER_LABEL[group.tier] ?? group.tier}</span>
        <Confidence value={group.confidence} />
        <span className="muted shape">
          {group.bank.length} bank · {group.ledger.length} ledger
        </span>
        <span className={`st st-${group.status}`}>{group.status.replace('_', ' ')}</span>
        {onDecide && (
          <span className="actions">
            <button className="act ok" onClick={() => onDecide(group.id, 'approve')}>
              Approve
            </button>
            <button className="act bad" onClick={() => onDecide(group.id, 'reject')}>
              Reject
            </button>
          </span>
        )}
      </header>
      <div className="why">{group.rationale}</div>
      <div className="pair">
        <div>
          <div className="cap">Bank</div>
          {group.bank.map((l) => (
            <LineRow key={l.id} line={l} side="bank" />
          ))}
        </div>
        <div className="eq">=</div>
        <div>
          <div className="cap">Ledger</div>
          {group.ledger.map((l) => (
            <LineRow key={l.id} line={l} side="ledger" />
          ))}
        </div>
      </div>
    </article>
  );
}

export default function Page() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountId, setAccountId] = useState<number | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [tab, setTab] = useState<Tab>('review');
  const [review, setReview] = useState<Group[]>([]);
  const [matched, setMatched] = useState<Group[]>([]);
  const [openBank, setOpenBank] = useState<Line[]>([]);
  const [openLedger, setOpenLedger] = useState<Line[]>([]);
  const [pickBank, setPickBank] = useState<number[]>([]);
  const [pickLedger, setPickLedger] = useState<number[]>([]);
  const [suggestions, setSuggestions] = useState<{ for: number; items: Suggestion[] } | null>(null);
  const [run, setRun] = useState<RunReport | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const loadAccounts = useCallback(async () => {
    const list = await call<Account[]>('/accounts');
    setAccounts(list);
    setAccountId((cur) => cur ?? list[0]?.id ?? null);
  }, []);

  const refresh = useCallback(async () => {
    if (accountId === null) return;
    const [s, pending, auto, approved, ob, ol] = await Promise.all([
      call<Summary>(`/accounts/${accountId}/summary`),
      call<{ items: Group[] }>(`/accounts/${accountId}/groups?status=pending_review&limit=100`),
      call<{ items: Group[] }>(`/accounts/${accountId}/groups?status=auto_matched&limit=200`),
      call<{ items: Group[] }>(`/accounts/${accountId}/groups?status=approved&limit=200`),
      call<{ items: Line[] }>(`/accounts/${accountId}/unmatched?side=bank&limit=200`),
      call<{ items: Line[] }>(`/accounts/${accountId}/unmatched?side=ledger&limit=200`),
    ]);
    setSummary(s);
    setReview(pending.items);
    setMatched([...auto.items, ...approved.items].sort((a, b) => b.confidence - a.confidence));
    setOpenBank(ob.items);
    setOpenLedger(ol.items);
  }, [accountId]);

  useEffect(() => {
    loadAccounts().catch((e: Error) => setMessage({ kind: 'err', text: e.message }));
  }, [loadAccounts]);
  useEffect(() => {
    refresh().catch((e: Error) => setMessage({ kind: 'err', text: e.message }));
  }, [refresh]);

  async function act<T>(label: string, fn: () => Promise<T>, okText?: (r: T) => string) {
    setBusy(label);
    setMessage(null);
    try {
      const result = await fn();
      if (okText) setMessage({ kind: 'ok', text: okText(result) });
      await loadAccounts();
      await refresh();
      return result;
    } catch (e) {
      setMessage({ kind: 'err', text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  const seed = () =>
    act(
      'Loading the sample month…',
      async () => {
        const r = await post<{ account: Account }>('/demo/seed?reconcile=false');
        setAccountId(r.account.id);
        setRun(null);
        return r;
      },
      () => 'Sample month loaded: 68 CSV lines + 68 camt.053 lines + 143 ledger entries. Now run the reconciliation.',
    );

  const reconcile = () =>
    accountId === null
      ? undefined
      : act(
          'Matching…',
          async () => {
            const r = await post<RunReport>(`/accounts/${accountId}/reconcile`);
            setRun(r);
            return r;
          },
          (r) => `Run ${r.run_id} finished: ${r.unmatched_bank} bank lines and ${r.unmatched_ledger} ledger entries left open.`,
        );

  const decide = (id: number, action: 'approve' | 'reject') =>
    act(`${action}…`, () => post(`/groups/${id}/${action}`, { by: 'ayse' }));

  async function upload(kind: 'statements' | 'ledger', file: File | undefined) {
    if (!file || accountId === null) return;
    const text = await file.text();
    const type = file.name.toLowerCase().endsWith('.xml') ? 'application/xml' : 'text/csv';
    await act(
      `Importing ${file.name}…`,
      () =>
        call<{ inserted: number; duplicateLines: number; warnings: string[] }>(
          `/accounts/${accountId}/${kind}?filename=${encodeURIComponent(file.name)}`,
          { method: 'POST', headers: { 'content-type': `${type}; charset=utf-8` }, body: text },
        ),
      (r) => `${file.name}: ${r.inserted} new lines, ${r.duplicateLines} already known.${r.warnings.length ? ' ' + r.warnings.join(' ') : ''}`,
    );
  }

  const toggle = (list: number[], id: number) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const pickedSum = (lines: Line[], ids: number[]) =>
    lines.filter((l) => ids.includes(l.id)).reduce((acc, l) => acc + Math.round(Number(l.amount) * 10000), 0) / 10000;
  const balanced = pickBank.length > 0 && pickLedger.length > 0 && pickedSum(openBank, pickBank) === pickedSum(openLedger, pickLedger);

  async function manualMatch() {
    if (accountId === null) return;
    await act('Matching by hand…', () => post(`/accounts/${accountId}/manual-match`, { bankIds: pickBank, ledgerIds: pickLedger, by: 'ayse' }), () => 'Matched by hand.');
    setPickBank([]);
    setPickLedger([]);
    setSuggestions(null);
  }

  async function suggest(id: number) {
    try {
      setSuggestions({ for: id, items: await call<Suggestion[]>(`/bank-transactions/${id}/suggestions`) });
    } catch (e) {
      setMessage({ kind: 'err', text: (e as Error).message });
    }
  }

  const pct = (a: number, b: number) => (b === 0 ? 0 : Math.round((a / b) * 100));

  return (
    <main>
      <header className="top">
        <h1>reconcile-ai</h1>
        <span className="sub">bank statement ↔ ledger, tiered matching with a human in the loop</span>
        <span className="right">
          <select value={accountId ?? ''} onChange={(e) => setAccountId(Number(e.target.value))} aria-label="account">
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.currency})
              </option>
            ))}
          </select>
        </span>
      </header>

      <section className="toolbar">
        <button className="act" onClick={seed} disabled={!!busy}>
          Load sample month
        </button>
        <label className="file">
          Import bank statement (CSV / camt.053)
          <input type="file" accept=".csv,.xml,.txt" disabled={!!busy || accountId === null} onChange={(e) => upload('statements', e.target.files?.[0])} />
        </label>
        <label className="file">
          Import ledger (CSV)
          <input type="file" accept=".csv,.txt" disabled={!!busy || accountId === null} onChange={(e) => upload('ledger', e.target.files?.[0])} />
        </label>
        <button className="act primary" onClick={reconcile} disabled={!!busy || accountId === null}>
          Run reconciliation
        </button>
        {busy && <span className="muted">{busy}</span>}
      </section>

      {message && <div className={`banner ${message.kind}`}>{message.text}</div>}

      {summary && (
        <section className="stats-grid">
          <div className="stat">
            <small>Bank lines matched</small>
            <b>
              {summary.bank.matched}/{summary.bank.total}
            </b>
            <div className="bar">
              <i style={{ width: `${pct(summary.bank.matched, summary.bank.total)}%` }} />
            </div>
          </div>
          <div className="stat">
            <small>Ledger entries matched</small>
            <b>
              {summary.ledger.matched}/{summary.ledger.total}
            </b>
            <div className="bar">
              <i style={{ width: `${pct(summary.ledger.matched, summary.ledger.total)}%` }} />
            </div>
          </div>
          <div className="stat">
            <small>Auto-matched</small>
            <b className="pos">{summary.groups.auto_matched}</b>
          </div>
          <div className="stat">
            <small>Waiting for review</small>
            <b className="warnc">{summary.groups.pending_review}</b>
          </div>
          <div className="stat">
            <small>Open bank amount</small>
            <b>{money(summary.bank.unmatchedAmount)}</b>
          </div>
          <div className="stat">
            <small>Open ledger amount</small>
            <b>{money(summary.ledger.unmatchedAmount)}</b>
          </div>
        </section>
      )}

      {run && (
        <section>
          <h2>Last run — what each tier contributed</h2>
          <table>
            <thead>
              <tr>
                <th>Tier</th>
                <th className="num">Proposed</th>
                <th className="num">Auto-matched</th>
                <th className="num">To review</th>
                <th className="num">Skipped</th>
              </tr>
            </thead>
            <tbody>
              {run.tiers.map((t) => (
                <tr key={t.tier}>
                  <td>
                    <span className={`tier t-${t.tier}`}>{TIER_LABEL[t.tier] ?? t.tier}</span>
                  </td>
                  <td className="num">{t.proposed}</td>
                  <td className="num">{t.auto_matched}</td>
                  <td className="num">{t.pending_review}</td>
                  <td className="num">{t.skipped}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <nav className="tabs">
        <button className={tab === 'review' ? 'on' : ''} onClick={() => setTab('review')}>
          Review queue <b>{review.length}</b>
        </button>
        <button className={tab === 'matched' ? 'on' : ''} onClick={() => setTab('matched')}>
          Matched <b>{matched.length}</b>
        </button>
        <button className={tab === 'unmatched' ? 'on' : ''} onClick={() => setTab('unmatched')}>
          Unmatched <b>{openBank.length + openLedger.length}</b>
        </button>
      </nav>

      {tab === 'review' && (
        <div>
          {review.length === 0 && <p className="muted">Nothing waiting for review. Load the sample month and run the reconciliation.</p>}
          {review.map((g) => (
            <GroupCard key={g.id} group={g} onDecide={decide} />
          ))}
        </div>
      )}

      {tab === 'matched' && (
        <div>
          {matched.length === 0 && <p className="muted">No matches yet.</p>}
          {matched.map((g) => (
            <GroupCard key={g.id} group={g} onDecide={(id, a) => a === 'reject' && decide(id, 'reject')} />
          ))}
        </div>
      )}

      {tab === 'unmatched' && (
        <div>
          <div className="manual">
            <span>
              Selected: {pickBank.length} bank ({pickedSum(openBank, pickBank).toFixed(2)}) · {pickLedger.length} ledger ({pickedSum(openLedger, pickLedger).toFixed(2)})
            </span>
            <button className="act primary" disabled={!balanced || !!busy} onClick={manualMatch}>
              {balanced ? 'Match selected' : 'Amounts must balance'}
            </button>
          </div>
          <div className="cols">
            <div>
              <h2>Bank lines without a ledger entry</h2>
              {openBank.map((l) => (
                <label key={l.id} className={`pick ${pickBank.includes(l.id) ? 'sel' : ''}`}>
                  <input type="checkbox" checked={pickBank.includes(l.id)} onChange={() => setPickBank(toggle(pickBank, l.id))} />
                  <LineRow line={l} side="bank" />
                  <button className="link" onClick={(e) => { e.preventDefault(); void suggest(l.id); }}>
                    similar ↗
                  </button>
                </label>
              ))}
            </div>
            <div>
              <h2>Ledger entries without a bank line</h2>
              {suggestions && (
                <div className="suggest">
                  <div className="cap">Nearest by embedding for bank line {suggestions.for} (pgvector)</div>
                  {suggestions.items.map((s) => (
                    <div key={s.id} className="sug">
                      <span className="conf-s">{Math.round(s.cosine * 100)}%</span>
                      <LineRow line={s} side="ledger" />
                      <button className="link" onClick={() => setPickLedger(toggle(pickLedger, s.id))}>
                        {pickLedger.includes(s.id) ? 'unselect' : 'select'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {openLedger.map((l) => (
                <label key={l.id} className={`pick ${pickLedger.includes(l.id) ? 'sel' : ''}`}>
                  <input type="checkbox" checked={pickLedger.includes(l.id)} onChange={() => setPickLedger(toggle(pickLedger, l.id))} />
                  <LineRow line={l} side="ledger" />
                </label>
              ))}
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
