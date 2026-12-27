/** The smallest PDFs that show what a reader has to tell apart. */

import { createHash } from "node:crypto";

interface PdfOptions {
  /** One line on each page. A page of null shows nothing but a box, as a scan would. */
  pages: (string | null)[];
  /** Asks for a password that nobody has. */
  isLocked?: boolean;
}

export function makePdf({ pages, isLocked = false }: PdfOptions): Buffer {
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  const kids = pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ");
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pages.forEach((line, i) => {
    const content = line === null ? "20 20 200 200 re f" : `BT /F1 18 Tf 40 100 Td (${line.replace(/[()\\]/g, "\\$&")}) Tj ET`;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents ${5 + 2 * i} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  const secret = (name: string) => createHash("sha256").update(name).digest("hex");
  if (isLocked) add(`<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${secret("owner")}> /U <${secret("user")}> >>`);
  let file = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = file.length;
    file += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const start = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  const id = secret("id").slice(0, 32);
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${isLocked ? ` /Encrypt ${objects.length} 0 R` : ""} /ID [<${id}> <${id}>] >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(file, "latin1");
}
