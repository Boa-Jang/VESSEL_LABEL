import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";

export async function POST(req: NextRequest) {
  try {
    const { root } = await req.json();

    if (!root || typeof root !== "string") {
      return NextResponse.json(
        { error: "Missing 'root' field (absolute path)" },
        { status: 400 },
      );
    }

    // Resolve and validate root path
    const absRoot = path.resolve(root);

    if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
      return NextResponse.json(
        { error: `Directory not found: ${absRoot}` },
        { status: 404 },
      );
    }

    // Scan for datasets: directories that have image/ subfolder
    const entries = fs.readdirSync(absRoot, { withFileTypes: true });
    const datasets: { name: string; files: string[] }[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const imageDir = path.join(absRoot, entry.name, "image");
      if (!fs.existsSync(imageDir) || !fs.statSync(imageDir).isDirectory())
        continue;

      // Ensure vessel/ dir exists (create if not)
      const vesselDir = path.join(absRoot, entry.name, "vessel");
      if (!fs.existsSync(vesselDir)) {
        fs.mkdirSync(vesselDir, { recursive: true });
      }

      const files = fs
        .readdirSync(imageDir)
        .filter((f) => /\.(png|jpg|jpeg|tif|tiff|bmp)$/i.test(f))
        .sort()
        .map((f) => f.replace(/\.[^.]+$/, ""));

      if (files.length > 0) {
        datasets.push({ name: entry.name, files });
      }
    }

    return NextResponse.json({ root: absRoot, datasets });
  } catch (err) {
    return NextResponse.json(
      { error: `Failed to scan directory: ${err}` },
      { status: 500 },
    );
  }
}
