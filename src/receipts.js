import { extname } from "node:path";
import multer from "multer";
import sharp from "sharp";
import { InputError } from "./audit.js";

const maxSize = 2 * 1024 * 1024;
export const maxReceipts = 3;
export const receiptUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: maxSize,
    files: maxReceipts,
    fields: 540,
    parts: 544,
    fieldSize: 8192,
  },
}).array("receipts", maxReceipts);

function pdfIsAllowed(buffer) {
  const text = buffer.toString("latin1");
  const trailer = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(text);
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(text) || !trailer) return false;
  const offset = Number(trailer[1]);
  if (
    !Number.isSafeInteger(offset) ||
    text.slice(offset, offset + 4) !== "xref"
  )
    return false;
  if (
    !/^xref\s+\d+\s+\d+\s+\d{10}\s+\d{5}\s+[fn]\b/.test(text.slice(offset)) ||
    !/\btrailer\s*<<[\s\S]*?\/Root\s+\d+\s+\d+\s+R\b/.test(text.slice(offset))
  )
    return false;
  const names = text.replace(/#([\da-f]{2})/gi, (_match, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
  return (
    /\/Type\s*\/Catalog\b/.test(names) &&
    /\/Type\s*\/Page\b/.test(names) &&
    !/\/(?:Encrypt|ObjStm|Prev|XRefStm|JavaScript|JS|Launch|EmbeddedFile|EmbeddedFiles|Filespec|OpenAction|AA|RichMedia|XFA|AcroForm|SubmitForm|ImportData|URI|GoToR|GoToE)\b/i.test(
      names,
    )
  );
}

async function sanitizeReceipt(file) {
  const name = file.originalname.replace(/[/\\\p{Cc}]/gu, "_").trim();
  const extension = extname(name).toLowerCase();
  const input = file.buffer;
  if (!name || name.length > 160 || !input.length)
    throw new InputError("receiptError");
  if (
    extension === ".pdf" &&
    file.mimetype === "application/pdf" &&
    pdfIsAllowed(input)
  ) {
    return { name, mime: "application/pdf", content: input };
  }
  const png = input
    .subarray(0, 8)
    .equals(Buffer.from("89504e470d0a1a0a", "hex"));
  const jpeg = input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff;
  const webp =
    input.toString("ascii", 0, 4) === "RIFF" &&
    input.toString("ascii", 8, 12) === "WEBP";
  const supported =
    (png && extension === ".png" && file.mimetype === "image/png") ||
    (jpeg &&
      [".jpg", ".jpeg"].includes(extension) &&
      file.mimetype === "image/jpeg") ||
    (webp && extension === ".webp" && file.mimetype === "image/webp");
  if (!supported) throw new InputError("receiptError");
  try {
    const image = sharp(input, {
      limitInputPixels: 16_000_000,
      failOn: "warning",
    });
    if (((await image.metadata()).pages ?? 1) !== 1) throw new Error();
    const content = await image
      .rotate()
      .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
    if (content.length > maxSize) throw new Error();
    return { name, mime: "image/webp", content };
  } catch {
    throw new InputError("receiptError");
  }
}

export async function sanitizeReceipts(files) {
  const results = [];
  for (const file of files) results.push(await sanitizeReceipt(file));
  return results;
}
