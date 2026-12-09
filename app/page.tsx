import fs from "fs";
import path from "path";
import LabelingTool from "./components/LabelingTool";

export default function Home() {
  const dataDir = path.join(process.cwd(), "public", "data");

  const datasets = fs
    .readdirSync(dataDir)
    .filter((d) => fs.statSync(path.join(dataDir, d)).isDirectory())
    .flatMap((name) => {
      const dirPath = path.join(dataDir, name);
      // Direct: name/image/
      const directImg = path.join(dirPath, "image");
      if (fs.existsSync(directImg) && fs.statSync(directImg).isDirectory()) {
        const files = fs.readdirSync(directImg).filter((f) => f.endsWith(".png")).sort().map((f) => f.replace(".png", ""));
        if (files.length > 0) return [{ name, subPath: [] as string[], files }];
      }
      // One level deeper: name/xxx/image/
      const results: { name: string; subPath: string[]; files: string[] }[] = [];
      for (const sub of fs.readdirSync(dirPath)) {
        const subImg = path.join(dirPath, sub, "image");
        if (fs.existsSync(subImg) && fs.statSync(subImg).isDirectory()) {
          const files = fs.readdirSync(subImg).filter((f) => f.endsWith(".png")).sort().map((f) => f.replace(".png", ""));
          if (files.length > 0) results.push({ name, subPath: [sub], files });
        }
      }
      return results;
    });

  return <LabelingTool datasets={datasets} />;
}
