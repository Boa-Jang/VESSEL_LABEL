import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";

export async function POST(req: NextRequest) {
  try {
    const { dataset, filename, maskData } = await req.json();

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

    const outDir = path.join(
      process.cwd(),
      "public",
      "data",
      safeDataset,
      "vessel",
    );
    const outPath = path.join(outDir, `${safeFilename}.png`);

    if (!fs.existsSync(outDir)) {
      return NextResponse.json(
        { error: "Dataset directory not found" },
        { status: 404 },
      );
    }

    fs.writeFileSync(outPath, buffer);

    return NextResponse.json({ success: true, path: outPath });
  } catch {
    return NextResponse.json(
      { error: "Failed to save mask. This endpoint only works in local development." },
      { status: 500 },
    );
  }
}
