"""Synthetic but realistic month of bank statement + ledger with ground truth.

Every kind of case the engine claims to handle is generated on purpose, including traps (equal amounts between
unrelated parties) and noise (bank fees, uncleared ledger items) that must stay unmatched. Everything is seeded, so
the benchmark and the sample files are reproducible. The data is synthetic: the benchmark measures this engine on
these patterns, not on a real bank's data."""

from __future__ import annotations

import random
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import Decimal

PARTIES = [
    "Acme Yazılım A.Ş.", "Boreas Lojistik Ltd. Şti.", "Çınar Gıda San. Tic. A.Ş.", "Delta Mühendislik Ltd.",
    "Ege Tekstil A.Ş.", "Fenix Elektronik Ltd. Şti.", "Gökova Turizm A.Ş.", "Hera Danışmanlık Ltd.",
    "İpek Mobilya San. A.Ş.", "Jüpiter Otomotiv A.Ş.", "Kuzey Enerji Ltd. Şti.", "Lidya Medya A.Ş.",
    "Marmara Kimya San. Tic. A.Ş.", "Nova Bilişim Ltd.", "Olimpos Seramik A.Ş.", "Pınar Ambalaj Ltd. Şti.",
    "Rüzgar Makina San. A.Ş.", "Selçuk Ticaret Ltd.", "Toros Yapı A.Ş.", "Umut Gıda Ltd. Şti.",
    "Vega Yazılım A.Ş.", "Yıldız Plastik San. A.Ş.", "Zeytin Organik Ltd.", "Anka Sigorta Aracılık A.Ş.",
    "Bora Reklam Ltd. Şti.", "Cevher Madencilik A.Ş.", "Dörtyol Nakliyat Ltd.", "Efes Cam San. A.Ş.",
    "Fırat Su Ürünleri Ltd.", "Güneş Tarım A.Ş.", "Hitit Savunma Sistemleri A.Ş.", "Işık Aydınlatma Ltd. Şti.",
]  # fmt: skip
START, END = date(2026, 11, 2), date(2026, 11, 27)
CURRENCY = "TRY"

ABBREVIATIONS = {
    "fatura": "ft",
    "faturasi": "ft",
    "odeme": "odm",
    "elektrik": "elk",
    "havale": "hvl",
    "abonelik": "abn",
}
UTILITIES = [
    ("Elektrik faturası", "ELK FT ODM"), ("Doğalgaz faturası", "DGZ FT ODM"), ("Su faturası", "SU FT ODM"),
    ("İnternet aboneliği", "NET ABN ODM"), ("Telefon faturası", "TEL FT ODM"), ("Kira ödemesi", "KIRA ODM"),
]  # fmt: skip


@dataclass(eq=False)
class SimBank:
    day: date
    amount: Decimal
    description: str
    counterparty: str
    reference: str = ""
    voucher: str = ""


@dataclass(eq=False)
class SimLedger:
    day: date
    amount: Decimal
    description: str
    counterparty: str
    reference: str = ""
    doc_no: str = ""


@dataclass(frozen=True)
class TruthGroup:
    kind: str
    bank: tuple[str, ...]  # vouchers
    ledger: tuple[str, ...]  # doc numbers


@dataclass
class Scenario:
    bank: list[SimBank]
    ledger: list[SimLedger]
    truth: list[TruthGroup]
    noise_kinds: dict[str, str] = field(default_factory=dict)  # voucher/doc_no -> why it must stay unmatched


class _Builder:
    def __init__(self, seed: int) -> None:
        self.rng = random.Random(seed)
        self.bank: list[SimBank] = []
        self.ledger: list[SimLedger] = []
        self.groups: list[tuple[str, list[SimBank], list[SimLedger]]] = []
        self.noise: list[tuple[str, SimBank | SimLedger]] = []
        self._amounts: set[Decimal] = set()
        self._invoice = 100

    # -- primitives --------------------------------------------------------------------------------------------------
    def amount(self, low: int, high: int) -> Decimal:
        while True:
            value = Decimal(self.rng.randint(low * 100, high * 100 + 99)) / 100
            if value not in self._amounts and value % 1 != 0:  # no round amounts: those collide in real life
                self._amounts.add(value)
                return value

    def day(self, low: date = START, high: date = END) -> date:
        return low + timedelta(days=self.rng.randint(0, (high - low).days))

    def party(self) -> str:
        return self.rng.choice(PARTIES)

    def invoice_no(self) -> str:
        self._invoice += self.rng.randint(1, 9)
        return f"FT2026{self._invoice:04d}"

    @staticmethod
    def short(party: str) -> str:
        return " ".join(party.replace(".", "").split()[:2])

    def sign(self, value: Decimal, outgoing_share: float = 0.3) -> Decimal:
        return -value if self.rng.random() < outgoing_share else value

    def bank_narrative(self, party: str, memo: str) -> str:
        style = self.rng.randint(0, 3)
        who = self.short(party).upper()
        return (
            f"HAVALE {who} {memo}",
            f"EFT-GELEN {who} {memo}",
            f"FAST {party.upper()} {memo}",
            f"{who} {memo} ODEMESI",
        )[style]

    def record(self, kind: str, banks: list[SimBank], ledgers: list[SimLedger]) -> None:
        self.bank.extend(banks)
        self.ledger.extend(ledgers)
        self.groups.append((kind, banks, ledgers))

    # -- kinds -------------------------------------------------------------------------------------------------------
    def exact(self, n: int) -> None:
        for _ in range(n):
            party, ref, d = self.party(), self.invoice_no(), self.day()
            amount = self.sign(self.amount(300, 90000))
            self.record(
                "exact",
                [
                    SimBank(
                        d + timedelta(days=self.rng.randint(0, 2)), amount, self.bank_narrative(party, ref), party, ref
                    )
                ],
                [SimLedger(d, amount, f"{party} - Satış faturası {ref}", party, ref)],
            )

    def unique(self, n: int) -> None:
        for _ in range(n):
            party, d = self.party(), self.day()
            amount = self.sign(self.amount(120, 70000))
            memo = self.rng.choice(["danışmanlık hizmeti", "ürün satışı", "aylık hizmet bedeli", "malzeme alımı"])
            self.record(
                "unique",
                [
                    SimBank(
                        d + timedelta(days=self.rng.randint(0, 3)),
                        amount,
                        self.bank_narrative(party, memo.split()[0]),
                        party,
                    )
                ],
                [SimLedger(d, amount, f"{party} {memo}", party)],
            )

    def same_amount_groups(self, groups: int, size: int = 3) -> None:
        for _ in range(groups):
            amount = self.amount(1000, 9000)
            base = self.day()
            parties = self.rng.sample(PARTIES, size)
            for party in parties:
                skew = self.rng.randint(0, 2)
                memo = self.rng.choice(["aylık abonelik", "bakım sözleşmesi", "kira katkı payı"])
                self.record(
                    "same_amount",
                    [SimBank(base + timedelta(days=skew), amount, self.bank_narrative(party, memo.split()[0]), party)],
                    [SimLedger(base + timedelta(days=self.rng.randint(0, 1)), amount, f"{party} {memo}", party)],
                )

    def ambiguous(self, groups: int) -> None:
        """Equal amounts, equal dates, and narratives that name nobody: no tier should be able to tell them apart.
        The honest outcome is "left for a human"; they are in the ground truth so recall reports that limit."""
        for _ in range(groups):
            amount, d = self.amount(2000, 8000), self.day()
            for _i in range(2):
                self.record(
                    "ambiguous",
                    [SimBank(d, amount, "HAVALE ODEME", "")],
                    [SimLedger(d, amount, "Tahsilat", self.party())],
                )

    def split_1n(self, n: int) -> None:
        for _ in range(n):
            party, d = self.party(), self.day()
            parts = [self.amount(400, 20000) for _ in range(self.rng.randint(2, 4))]
            ledgers = [
                SimLedger(
                    d + timedelta(days=self.rng.randint(0, 4)),
                    p,
                    f"{party} - Satış faturası {(ref := self.invoice_no())}",
                    party,
                    ref,
                )
                for p in parts
            ]
            bank = SimBank(d + timedelta(days=5), sum(parts, Decimal(0)), self.bank_narrative(party, "TOPLU"), party)
            self.record("split_1n", [bank], ledgers)

    def merge_n1(self, n: int) -> None:
        for _ in range(n):
            d = self.day(START, END - timedelta(days=6))
            parts = [self.amount(800, 12000) for _ in range(self.rng.randint(2, 3))]
            banks = [
                SimBank(d + timedelta(days=i), p, "POS HESABA GECIS SANAL POS", "Sanal POS Takas")
                for i, p in enumerate(parts)
            ]
            ledger = SimLedger(
                d + timedelta(days=1), sum(parts, Decimal(0)), "Sanal POS tahsilat toplamı", "Sanal POS Takas"
            )
            self.record("merge_n1", banks, [ledger])

    def late(self, n: int) -> None:
        for i in range(n):
            ledger_desc, bank_abbr = UTILITIES[i % len(UTILITIES)]
            party = self.party()
            d = self.day(date(2026, 10, 1), date(2026, 10, 20))
            amount = -self.amount(200, 15000)
            self.record(
                "late",
                [
                    SimBank(
                        d + timedelta(days=self.rng.randint(18, 38)),
                        amount,
                        f"{self.short(party).upper()} {bank_abbr}",
                        party,
                    )
                ],
                [SimLedger(d, amount, f"{party} {ledger_desc}", party)],
            )

    def referee_cases(self, n: int) -> None:
        for _ in range(n):
            party = self.party()
            d = self.day(date(2026, 10, 1), date(2026, 10, 25))
            amount = self.amount(500, 40000)
            self.record(
                "referee",
                [
                    SimBank(
                        d + timedelta(days=self.rng.randint(14, 30)),
                        amount,
                        f"TAHSILAT {self.short(party).split()[0].upper()}",
                        "",
                    )
                ],
                [SimLedger(d, amount, f"Avans mahsubu {self.short(party)}", party)],
            )

    def traps(self, n: int) -> None:
        for _ in range(n):
            amount = self.amount(300, 30000)
            d = self.day()
            p1, p2 = self.rng.sample(PARTIES, 2)
            bank = SimBank(d, amount, self.bank_narrative(p1, "ODEME"), p1)
            ledger = SimLedger(d + timedelta(days=1), amount, f"{p2} - Satış faturası {self.invoice_no()}", p2)
            self.bank.append(bank)
            self.ledger.append(ledger)
            self.noise.append(("trap: same amount and date, different party", bank))
            self.noise.append(("trap: same amount and date, different party", ledger))

    def bank_only(self, n: int) -> None:
        names = ["KOMISYON", "HESAP ISLETIM UCRETI", "FAIZ GELIRI", "BSMV", "EFT MASRAFI"]
        for i in range(n):
            amount = -self.amount(3, 90) if i % 5 != 2 else self.amount(10, 400)
            bank = SimBank(self.day(), amount, names[i % len(names)], "")
            self.bank.append(bank)
            self.noise.append(("bank-only: fee or interest, no ledger entry yet", bank))

    def ledger_only(self, n: int) -> None:
        for _ in range(n):
            party = self.party()
            ledger = SimLedger(
                self.day(),
                -self.amount(500, 25000),
                f"{party} - çek #{self.rng.randint(1000, 9999)} (tahsil edilmedi)",
                party,
            )
            self.ledger.append(ledger)
            self.noise.append(("ledger-only: outstanding cheque, not cleared by the bank", ledger))

    # -- finish ------------------------------------------------------------------------------------------------------
    def build(self) -> Scenario:
        self.bank.sort(key=lambda b: (b.day, b.amount))
        self.ledger.sort(key=lambda entry: (entry.day, entry.amount))
        for i, b in enumerate(self.bank, start=1):
            b.voucher = f"BK-{i:04d}"
        for i, entry in enumerate(self.ledger, start=1):
            entry.doc_no = f"GL-{i:04d}"
        truth = [
            TruthGroup(k, tuple(b.voucher for b in bs), tuple(entry.doc_no for entry in ls))
            for k, bs, ls in self.groups
        ]
        noise = {(item.voucher if isinstance(item, SimBank) else item.doc_no): why for why, item in self.noise}
        return Scenario(self.bank, self.ledger, truth, noise)


def build_scenario(seed: int = 2026) -> Scenario:
    b = _Builder(seed)
    b.exact(36)
    b.unique(28)
    b.same_amount_groups(5)
    b.ambiguous(3)
    b.split_1n(7)
    b.merge_n1(4)
    b.late(10)
    b.referee_cases(6)
    b.traps(8)
    b.bank_only(10)
    b.ledger_only(8)
    return b.build()
