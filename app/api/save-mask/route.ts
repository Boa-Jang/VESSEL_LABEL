import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";

export async function POST(req: NextRequest) {
  try {
    const { dataset, filename, maskData, root } = await req.json();

    if (!dataset || !filename || !maskData) {
      return NextResponse.json(
        { error: "Missing required fields" },
        { status: 400 },
      );
    }

    // Sanitize inputs to prevent path traversal
    const safeDataset = path.basename(dataset);
    const safeFilename = path.basename(filename);

    const base64 = maskData.replace(/^data:image\/png;base64,/, "");
    const buffer = Buffer.from(base64, "base64");

    let outDir: string;
    if (root) {
      // Custom root path
      const absRoot = path.resolve(root);
      outDir = path.join(absRoot, safeDataset, "vessel");
    } else {
      // Default: public/data/
      outDir = path.join(
        process.cwd(),
        "public",
        "data",
        safeDataset,
        "vessel",
      );
    }

    // Create vessel directory if it doesn't exist
    if (!fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }

    const outPath = path.join(outDir, `${safeFilename}.png`);
    fs.writeFileSync(outPath, buffer);

    return NextResponse.json({ success: true, path: outPath });
  } catch {
    return NextResponse.json(
      { error: "Failed to save mask. This endpoint only works in local development." },
      { status: 500 },
    );
  }
}
