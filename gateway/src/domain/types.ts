export interface ParsedLine {
  /** 1-based position in the file (data rows only). */
  rowNo: number;
  bookingDate: string;
  valueDate?: string;
  /** Signed decimal string: positive = money in. */
  amount: string;
  currency?: string;
  description: string;
  counterparty: string;
  reference: string;
  /** The bank's own voucher number / the ERP document number, when the file has one. */
  externalId?: string;
}

export interface ParsedStatement {
  format: 'csv' | 'camt053';
  iban?: string;
  currency?: string;
  openingBalance?: string;
  closingBalance?: string;
  lines: ParsedLine[];
  warnings: string[];
}
