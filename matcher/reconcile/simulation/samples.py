"""Writes the synthetic month as files a real bank/ERP would produce, for the gateway demo and manual testing:
first half of the bank lines as a Turkish-style CSV, second half as an ISO 20022 camt.053 statement, ledger as CSV."""

from __future__ import annotations

import csv
import json
from decimal import Decimal
from pathlib import Path
from xml.sax.saxutils import escape

from reconcile.simulation.scenario import CURRENCY, SimBank, build_scenario

IBAN = "TR330006100519786457841326"
OPENING = Decimal("250000.00")


def _tr_amount(value: Decimal) -> str:
    whole, frac = f"{abs(value):.2f}".split(".")
    grouped = f"{int(whole):,}".replace(",", ".")
    return f"{'-' if value < 0 else ''}{grouped},{frac}"


def write_bank_csv(path: Path, rows: list[SimBank]) -> None:
    with path.open("w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh, delimiter=";")
        w.writerow(["Tarih", "Dekont No", "Açıklama", "Karşı Taraf", "Referans", "Tutar"])
        for b in rows:
            w.writerow(
                [
                    b.day.strftime("%d.%m.%Y"),
                    b.voucher,
                    b.description,
                    b.counterparty,
                    b.reference,
                    _tr_amount(b.amount),
                ]
            )


def write_ledger_csv(path: Path, scenario_rows: list[tuple[str, str, str, str, str, str]]) -> None:
    with path.open("w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh, delimiter=",")
        w.writerow(["document_no", "date", "description", "counterparty", "reference", "amount"])
        w.writerows(scenario_rows)


def write_camt053(path: Path, rows: list[SimBank], opening: Decimal) -> Decimal:
    closing = opening + sum((b.amount for b in rows), Decimal(0))
    first, last = rows[0].day, rows[-1].day

    def bal(kind: str, amount: Decimal, day: str) -> str:
        return (
            f'<Bal><Tp><CdOrPrtry><Cd>{kind}</Cd></CdOrPrtry></Tp><Amt Ccy="{CURRENCY}">{abs(amount):.2f}</Amt>'
            f"<CdtDbtInd>{'CRDT' if amount >= 0 else 'DBIT'}</CdtDbtInd><Dt><Dt>{day}</Dt></Dt></Bal>"
        )

    entries = []
    for b in rows:
        party_tag = "Dbtr" if b.amount > 0 else "Cdtr"
        name = (
            f"<RltdPties><{party_tag}><Nm>{escape(b.counterparty)}</Nm></{party_tag}></RltdPties>"
            if b.counterparty
            else ""
        )
        e2e = (
            f"<EndToEndId>{escape(b.reference)}</EndToEndId>" if b.reference else "<EndToEndId>NOTPROVIDED</EndToEndId>"
        )
        entries.append(
            f'<Ntry><Amt Ccy="{CURRENCY}">{abs(b.amount):.2f}</Amt><CdtDbtInd>{"CRDT" if b.amount > 0 else "DBIT"}</CdtDbtInd>'
            f"<Sts>BOOK</Sts><BookgDt><Dt>{b.day}</Dt></BookgDt><ValDt><Dt>{b.day}</Dt></ValDt>"
            f"<AcctSvcrRef>{b.voucher}</AcctSvcrRef><NtryDtls><TxDtls><Refs>{e2e}</Refs>{name}"
            f"<RmtInf><Ustrd>{escape(b.description)}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>"
        )
    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt>'
        "<GrpHdr><MsgId>STMT-DEMO-2</MsgId><CreDtTm>2026-11-30T09:00:00</CreDtTm></GrpHdr>"
        f"<Stmt><Id>STMT-2026-11-B</Id><Acct><Id><IBAN>{IBAN}</IBAN></Id><Ccy>{CURRENCY}</Ccy></Acct>"
        f"{bal('OPBD', opening, str(first))}{bal('CLBD', closing, str(last))}{''.join(entries)}</Stmt>"
        "</BkToCstmrStmt></Document>\n"
    )
    path.write_text(xml, encoding="utf-8")
    return closing


def main() -> None:
    out = Path(__file__).resolve().parents[3] / "samples"
    out.mkdir(exist_ok=True)
    scenario = build_scenario()
    split = len(scenario.bank) // 2
    first, second = scenario.bank[:split], scenario.bank[split:]
    write_bank_csv(out / "bank-part1.csv", first)
    write_camt053(out / "bank-part2.camt053.xml", second, OPENING + sum((b.amount for b in first), Decimal(0)))
    write_ledger_csv(
        out / "ledger.csv",
        [
            (e.doc_no, str(e.day), e.description, e.counterparty, e.reference, f"{e.amount:.2f}")
            for e in scenario.ledger
        ],
    )
    (out / "ground-truth.json").write_text(
        json.dumps(
            {
                "note": "Synthetic data. Each group lists bank vouchers (Dekont No / AcctSvcrRef) and ledger document numbers that belong together.",
                "groups": [{"kind": t.kind, "bank": list(t.bank), "ledger": list(t.ledger)} for t in scenario.truth],
                "must_stay_unmatched": scenario.noise_kinds,
            },
            indent=2,
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    print(
        f"wrote {len(first)} CSV + {len(second)} camt.053 bank lines and {len(scenario.ledger)} ledger entries to {out}"
    )
