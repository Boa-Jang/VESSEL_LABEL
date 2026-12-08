import fs from "fs";
import path from "path";
import LabelingTool from "./components/LabelingTool";

export default function Home() {
  const dataDir = path.join(process.cwd(), "public", "data");

  const datasets = fs
    .readdirSync(dataDir)
    .filter((d) => {
      const p = path.join(dataDir, d, "image");
      return fs.existsSync(p) && fs.statSync(p).isDirectory();
    })
    .map((name) => {
      const imageDir = path.join(dataDir, name, "image");
      const files = fs
        .readdirSync(imageDir)
        .filter((f) => f.endsWith(".png"))
        .sort()
        .map((f) => f.replace(".png", ""));
      return { name, files };
    })
    .filter((d) => d.files.length > 0);

  return <LabelingTool datasets={datasets} />;
}
