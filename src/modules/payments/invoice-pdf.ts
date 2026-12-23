// Minimal PDF invoice generator (no external dependency).
//
// Produces a valid single-page PDF with an uncompressed content stream —
// deliberately dependency-free and deterministic, so the document is
// exactly reproducible in tests (header, transaction id and amounts are
// greppable in the raw bytes). Text is restricted to WinAnsi-safe ASCII
// (the taka sign becomes "BDT") because standard PDF fonts cannot encode
// the ৳ glyph in single-byte strings.

export interface InvoicePdfData {
  orderId: string;
  transactionId: string;
  amountPoisha: number;
  method: string;
  paidAt: Date;
  listingTitle: string;
  buyerName: string | null;
  sellerName: string | null;
}

function sanitize(text: string): string {
  return text
    .replace(/৳/g, 'BDT ')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function formatBdtAscii(amountPoisha: number): string {
  const taka = amountPoisha / 100;
  return taka.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(taka) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function buildInvoicePdf(invoice: InvoicePdfData): Buffer {
  const lines: { text: string; size: number; gapBefore: number }[] = [
    { text: 'GRABIT', size: 22, gapBefore: 0 },
    { text: 'INVOICE', size: 16, gapBefore: 4 },
    { text: '', size: 12, gapBefore: 10 },
    { text: `Order ID: ${invoice.orderId}`, size: 12, gapBefore: 0 },
    { text: `Transaction ID: ${invoice.transactionId}`, size: 12, gapBefore: 0 },
    { text: `Paid at: ${invoice.paidAt.toISOString()}`, size: 12, gapBefore: 0 },
    { text: 'Status: PAID', size: 12, gapBefore: 0 },
    { text: '', size: 12, gapBefore: 6 },
    { text: '-'.repeat(48), size: 12, gapBefore: 0 },
    { text: `Item: ${invoice.listingTitle}`, size: 12, gapBefore: 4 },
    { text: `Buyer: ${invoice.buyerName ?? '-'}`, size: 12, gapBefore: 0 },
    { text: `Seller: ${invoice.sellerName ?? '-'}`, size: 12, gapBefore: 0 },
    { text: `Payment method: ${invoice.method}`, size: 12, gapBefore: 0 },
    {
      text: `Amount paid: BDT ${formatBdtAscii(invoice.amountPoisha)}`,
      size: 14,
      gapBefore: 8,
    },
    { text: '-'.repeat(48), size: 12, gapBefore: 8 },
    { text: 'Thank you for shopping on Grabit.', size: 12, gapBefore: 10 },
  ];

  let y = 800;
  const commands: string[] = [];
  for (const line of lines) {
    y -= line.gapBefore + (line.size === 22 ? 26 : line.size);
    if (line.text) {
      commands.push(
        `BT /F1 ${line.size} Tf 56 ${y} Td (${sanitize(line.text)}) Tj ET`,
      );
    }
  }
  const contentStream = commands.join('\n');

  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(contentStream, 'latin1')} >>\nstream\n${contentStream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  return Buffer.from(pdf, 'latin1');
}
