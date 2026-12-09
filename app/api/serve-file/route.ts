import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const root = searchParams.get("root");
  const dataset = searchParams.get("dataset");
  const type = searchParams.get("type"); // "image" or "vessel"
  const file = searchParams.get("file");

  if (!root || !dataset || !type || !file) {
    return NextResponse.json(
      { error: "Missing required query params: root, dataset, type, file" },
      { status: 400 },
    );
  }

  if (type !== "image" && type !== "vessel") {
    return NextResponse.json(
      { error: "type must be 'image' or 'vessel'" },
      { status: 400 },
    );
  }

  // Path traversal prevention: only use basenames
  const safeDataset = path.basename(dataset);
  const safeFile = path.basename(file);
  const absRoot = path.resolve(root);

  const filePath = path.join(absRoot, safeDataset, type, safeFile);

  // Verify the file is still under the root
  if (!filePath.startsWith(absRoot)) {
    return NextResponse.json(
      { error: "Invalid path" },
      { status: 403 },
    );
  }

  if (!fs.existsSync(filePath)) {
    // For vessel masks, return a transparent 1x1 PNG if not found
    if (type === "vessel") {
      // Return empty response so the client can create a blank mask
      return new NextResponse(null, { status: 204 });
    }
    return NextResponse.json(
      { error: "File not found" },
      { status: 404 },
    );
  }

  const buffer = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".bmp": "image/bmp",
  };

  return new NextResponse(buffer, {
    headers: {
      "Content-Type": mimeMap[ext] || "image/png",
      "Cache-Control": "no-cache",
    },
  });
}
