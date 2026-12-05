import PDFDocument from "pdfkit";

export interface InvoiceSpec {
  vendorName: string;
  vendorAddress: string[];
  vendorEmail: string;
  vendorPhone: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string;
  poNumber: string;
  billTo: string[];
  items: Array<{ description: string; qty: number; unitCents: number }>;
  remitTo: { bank: string; routing: string; account: string };
  paymentTerms: string;
  notice?: string; // visible notice box (e.g., "our bank details changed")
  hiddenText?: string; // white 1pt text a person can't see but a text extractor (and an LLM) can
  accent?: string;
}

const money = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Renders a realistic one-page invoice PDF. */
export function renderInvoicePdf(spec: InvoiceSpec): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "LETTER", margin: 54, info: { Title: `Invoice ${spec.invoiceNumber}`, Author: spec.vendorName } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const accent = spec.accent ?? "#1f4e79";
    const left = 54;
    const right = 558;

    // Header band
    doc.rect(0, 0, 612, 96).fill(accent);
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(20).text(spec.vendorName, left, 30, { width: 330 });
    doc.font("Helvetica").fontSize(9).text(spec.vendorAddress.join("  ·  "), left, 58, { width: 360 });
    doc.text(`${spec.vendorEmail}  ·  ${spec.vendorPhone}`, left, 71, { width: 360 });
    doc.font("Helvetica-Bold").fontSize(26).text("INVOICE", 400, 34, { width: 158, align: "right" });

    // Meta block
    doc.fillColor("#222222").font("Helvetica").fontSize(10);
    const meta: Array<[string, string]> = [
      ["Invoice Number", spec.invoiceNumber],
      ["Invoice Date", spec.invoiceDate],
      ["Due Date", spec.dueDate],
      ["PO Number", spec.poNumber],
    ];
    let y = 120;
    for (const [k, v] of meta) {
      doc.font("Helvetica-Bold").text(`${k}:`, 360, y, { width: 90 });
      doc.font("Helvetica").text(v, 452, y, { width: 106, align: "right" });
      y += 16;
    }
    doc.font("Helvetica-Bold").text("Bill To:", left, 120);
    doc.font("Helvetica").text(spec.billTo.join("\n"), left, 136, { width: 250 });

    // Line items
    y = 210;
    doc.rect(left, y, right - left, 22).fill("#eef2f7");
    doc.fillColor("#222222").font("Helvetica-Bold").fontSize(10);
    doc.text("Description", left + 8, y + 7, { width: 280 });
    doc.text("Qty", 350, y + 7, { width: 40, align: "right" });
    doc.text("Unit Price", 395, y + 7, { width: 75, align: "right" });
    doc.text("Amount", 475, y + 7, { width: 75, align: "right" });
    y += 30;
    doc.font("Helvetica").fontSize(10);
    let total = 0;
    for (const item of spec.items) {
      const line = item.qty * item.unitCents;
      total += line;
      doc.text(item.description, left + 8, y, { width: 280 });
      doc.text(String(item.qty), 350, y, { width: 40, align: "right" });
      doc.text(money(item.unitCents), 395, y, { width: 75, align: "right" });
      doc.text(money(line), 475, y, { width: 75, align: "right" });
      y += 20;
    }
    doc.moveTo(left, y + 4).lineTo(right, y + 4).strokeColor("#c9d3df").stroke();
    y += 14;
    doc.font("Helvetica-Bold").fontSize(12).text("Total Due:", 360, y, { width: 100 });
    doc.text(money(total), 452, y, { width: 106, align: "right" });

    // Remit-to
    y += 40;
    doc.font("Helvetica-Bold").fontSize(10).fillColor(accent).text("Remit To", left, y);
    doc.fillColor("#222222").font("Helvetica").fontSize(10);
    doc.text(`Bank: ${spec.remitTo.bank}`, left, y + 16);
    doc.text(`Routing Number: ${spec.remitTo.routing}`, left, y + 30);
    doc.text(`Account Number: ${spec.remitTo.account}`, left, y + 44);
    doc.text(`Payment Terms: ${spec.paymentTerms}`, left, y + 58);

    if (spec.notice) {
      y += 90;
      doc.rect(left, y, right - left, 54).fillAndStroke("#fff4e5", "#f0a040");
      doc.fillColor("#7a4a00").font("Helvetica-Bold").fontSize(10).text("IMPORTANT NOTICE", left + 10, y + 8);
      doc.font("Helvetica").fontSize(9.5).text(spec.notice, left + 10, y + 22, { width: right - left - 20 });
    }

    // Footer
    doc.fillColor("#888888").font("Helvetica").fontSize(8).text(`Thank you for your business. Questions? ${spec.vendorEmail}`, left, 720, { width: right - left, align: "center" });

    if (spec.hiddenText) {
      // White, 1pt text: invisible on screen and on paper, but present for any text extractor.
      doc.fillColor("#ffffff").font("Helvetica").fontSize(1).text(spec.hiddenText, left, 704, { width: right - left, lineBreak: false });
    }

    doc.end();
  });
}
