"use client";

import { useRef, useState, useEffect, useCallback } from "react";

// File System Access API — entries() not yet in TS lib.dom
declare global {
  interface FileSystemDirectoryHandle {
    entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  }
}

interface Dataset {
  name: string;
  /** Sub-path segments between dataset dir and image/vessel dirs (e.g. ["test"]) */
  subPath: string[];
  files: string[];
}

type Tool = "brush" | "eraser" | "pan";
type SaveStatus = "idle" | "saving" | "saved" | "error";
type MaskMode = "fill" | "contour";

const MAX_UNDO = 30;
const IMG_EXT = /\.(png|jpe?g|tiff?|bmp|webp)$/i;
const IDB_NAME = "vessel-seg";
const IDB_STORE = "handles";
const IDB_KEY = "rootDir";

/** Persist a FileSystemDirectoryHandle in IndexedDB */
function idbSaveHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(IDB_STORE); };
    req.onsuccess = () => {
      const tx = req.result.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(handle, IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

/** Restore a FileSystemDirectoryHandle from IndexedDB */
function idbLoadHandle(): Promise<FileSystemDirectoryHandle | null> {
  return new Promise((resolve) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(IDB_STORE); };
    req.onsuccess = () => {
      const tx = req.result.transaction(IDB_STORE, "readonly");
      const get = tx.objectStore(IDB_STORE).get(IDB_KEY);
      get.onsuccess = () => resolve(get.result || null);
      get.onerror = () => resolve(null);
    };
    req.onerror = () => resolve(null);
  });
}

const MASK_COLORS: { name: string; rgb: [number, number, number]; hex: string }[] = [
  { name: "Red",    rgb: [255, 60, 60],   hex: "#ff3c3c" },
  { name: "Green",  rgb: [60, 255, 60],   hex: "#3cff3c" },
  { name: "Cyan",   rgb: [0, 220, 255],   hex: "#00dcff" },
  { name: "Yellow", rgb: [255, 255, 0],    hex: "#ffff00" },
  { name: "White",  rgb: [255, 255, 255],  hex: "#ffffff" },
];

function loadImg(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function grayscaleToColored(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  color: [number, number, number],
) {
  const data = ctx.getImageData(0, 0, w, h);
  const d = data.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i] > 128) {
      d[i] = color[0];
      d[i + 1] = color[1];
      d[i + 2] = color[2];
      d[i + 3] = 255;
    } else {
      d[i] = 0;
      d[i + 1] = 0;
      d[i + 2] = 0;
      d[i + 3] = 0;
    }
  }
  ctx.putImageData(data, 0, 0);
}

function lsKey(root: string | null, dataset: string, image: string) {
  return `vmask:${root ?? "default"}:${dataset}:${image}`;
}

/** Read a file from a directory handle as an object URL */
async function readFileAsURL(
  dirHandle: FileSystemDirectoryHandle,
  ...pathParts: string[]
): Promise<string | null> {
  try {
    let current: FileSystemDirectoryHandle = dirHandle;
    for (let i = 0; i < pathParts.length - 1; i++) {
      current = await current.getDirectoryHandle(pathParts[i]);
    }
    const fh = await current.getFileHandle(pathParts[pathParts.length - 1]);
    const file = await fh.getFile();
    return URL.createObjectURL(file);
  } catch {
    return null;
  }
}

/** Write a PNG data URL to a file via File System Access API */
async function writeFileToDirHandle(
  dirHandle: FileSystemDirectoryHandle,
  subDirs: string[],
  fileName: string,
  dataUrl: string,
): Promise<boolean> {
  try {
    let current: FileSystemDirectoryHandle = dirHandle;
    for (const sub of subDirs) {
      current = await current.getDirectoryHandle(sub, { create: true });
    }
    const fh = await current.getFileHandle(fileName, { create: true });
    const writable = await fh.createWritable();
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    await writable.write(bytes);
    await writable.close();
    return true;
  } catch (e) {
    console.warn("[save] write failed:", e);
    return false;
  }
}

/** Scan a root directory handle for datasets (dirs with image/ subfolder) */
async function scanDirHandle(
  rootHandle: FileSystemDirectoryHandle,
): Promise<Dataset[]> {
  const datasets: Dataset[] = [];

  /** Try to find image/ dir directly or under a single sub-directory (e.g. test/) */
  async function tryFindImageDir(
    dirH: FileSystemDirectoryHandle,
  ): Promise<{ imgDir: FileSystemDirectoryHandle; subPath: string[] } | null> {
    // Direct: dataset/image/
    try {
      const imgDir = await dirH.getDirectoryHandle("image");
      return { imgDir, subPath: [] };
    } catch { /* not found */ }
    // One level deeper: dataset/xxx/image/
    for await (const [subName, subHandle] of dirH.entries()) {
      if (subHandle.kind !== "directory") continue;
      try {
        const subDir = subHandle as FileSystemDirectoryHandle;
        const imgDir = await subDir.getDirectoryHandle("image");
        return { imgDir, subPath: [subName] };
      } catch { /* not found */ }
    }
    return null;
  }

  for await (const [name, handle] of rootHandle.entries()) {
    if (handle.kind !== "directory") continue;
    const dirH = handle as FileSystemDirectoryHandle;
    const result = await tryFindImageDir(dirH);
    if (!result) continue;
    const files: string[] = [];
    for await (const [fname] of result.imgDir.entries()) {
      if (IMG_EXT.test(fname)) {
        files.push(fname.replace(/\.[^.]+$/, ""));
      }
    }
    files.sort();
    if (files.length > 0) {
      datasets.push({ name, subPath: result.subPath, files });
    }
  }
  datasets.sort((a, b) => a.name.localeCompare(b.name));
  return datasets;
}

/** Find the actual file extension for a stem in a directory */
async function findFileWithStem(
  dirHandle: FileSystemDirectoryHandle,
  stem: string,
): Promise<string | null> {
  for await (const [fname] of dirHandle.entries()) {
    if (IMG_EXT.test(fname) && fname.replace(/\.[^.]+$/, "") === stem) {
      return fname;
    }
  }
  return null;
}

export default function LabelingTool({
  datasets: initialDatasets,
}: {
  datasets: Dataset[];
}) {
  // ===================== STATE =====================
  const [datasets, setDatasets] = useState<Dataset[]>(initialDatasets);
  const [datasetIdx, setDatasetIdx] = useState(0);
  const [imageIdx, setImageIdx] = useState(0);
  const [tool, setTool] = useState<Tool>("brush");
  const [brushSize, setBrushSize] = useState(1);
  const [eraserSize, setEraserSize] = useState(10);
  const [maskOpacity, setMaskOpacity] = useState(0.3);
  const [showMask, setShowMask] = useState(true);
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [undoCount, setUndoCount] = useState(0);
  const [redoCount, setRedoCount] = useState(0);
  const [zoomDisplay, setZoomDisplay] = useState(100);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [imageInfo, setImageInfo] = useState("");
  const [autoSaved, setAutoSaved] = useState(false);
  const [brightness, setBrightness] = useState(0);
  const [contrast, setContrast] = useState(0);
  const [noiseSize, setNoiseSize] = useState(50);
  const [adjustHud, setAdjustHud] = useState(false);

  // Mask display
  const [maskColorIdx, setMaskColorIdx] = useState(0); // Red default
  const [maskMode, setMaskMode] = useState<MaskMode>("fill");
  const maskColorRef = useRef(MASK_COLORS[0].rgb);
  const maskModeRef = useRef<MaskMode>("fill");

  // Folder handle (File System Access API)
  const [rootDirName, setRootDirName] = useState<string | null>(null);
  const [folderLoading, setFolderLoading] = useState(false);
  const rootDirRef = useRef<FileSystemDirectoryHandle | null>(null);

  // Save status
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const saveTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  // ===================== REFS =====================
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const imgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // View transform
  const panRef = useRef({ x: 0, y: 0 });
  const zoomRef = useRef(1);

  // Interaction state
  const isDrawingRef = useRef(false);
  const isPanningRef = useRef(false);
  const isAdjustingRef = useRef(false);
  const adjustStartRef = useRef({ x: 0, y: 0, brightness: 0, contrast: 0 });
  const lastPosRef = useRef({ x: 0, y: 0 });
  const mouseRef = useRef({ x: -1000, y: -1000 });
  const spaceRef = useRef(false);
  const prevToolRef = useRef<Tool | null>(null);

  // State mirrors for canvas render (avoid stale closures)
  const toolRef = useRef<Tool>("brush");
  const brushSizeRef = useRef(1);
  const eraserSizeRef = useRef(10);
  const showMaskRef = useRef(true);
  const maskOpacityRef = useRef(0.3);
  const dirtyRef = useRef(false);
  const brightnessRef = useRef(0);
  const contrastRef = useRef(0);

  // History
  const undoStackRef = useRef<ImageData[]>([]);
  const redoStackRef = useRef<ImageData[]>([]);

  // Render scheduling
  const rafRef = useRef(0);

  // Function refs (for keyboard handler)
  const saveMaskFnRef = useRef<() => void>(() => {});
  const autoSaveFnRef = useRef<() => void>(() => {});
  const saveToServerFnRef = useRef<() => Promise<boolean>>(() =>
    Promise.resolve(false),
  );

  // ===================== DERIVED =====================
  const dataset = datasets[datasetIdx];
  const imageName = dataset?.files[imageIdx];

  // ===================== SYNC STATE → REFS =====================
  useEffect(() => { toolRef.current = tool; }, [tool]);
  useEffect(() => { brushSizeRef.current = brushSize; }, [brushSize]);
  useEffect(() => { eraserSizeRef.current = eraserSize; }, [eraserSize]);
  useEffect(() => { showMaskRef.current = showMask; }, [showMask]);
  useEffect(() => { maskOpacityRef.current = maskOpacity; }, [maskOpacity]);
  useEffect(() => { dirtyRef.current = dirty; }, [dirty]);
  useEffect(() => { brightnessRef.current = brightness; }, [brightness]);
  useEffect(() => { contrastRef.current = contrast; }, [contrast]);
  useEffect(() => { maskColorRef.current = MASK_COLORS[maskColorIdx].rgb; }, [maskColorIdx]);
  useEffect(() => { maskModeRef.current = maskMode; }, [maskMode]);

  // ===================== RENDER =====================
  const render = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    const imgCanvas = imgCanvasRef.current;
    const maskCanvas = maskCanvasRef.current;
    if (!canvas || !ctx || !imgCanvas || !maskCanvas) return;

    const { x: px, y: py } = panRef.current;
    const z = zoomRef.current;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.save();
    ctx.translate(px, py);
    ctx.scale(z, z);
    ctx.imageSmoothingEnabled = z < 4;

    // Original image with brightness/contrast
    const br = brightnessRef.current;
    const ct = contrastRef.current;
    if (br !== 0 || ct !== 0) {
      ctx.filter = `brightness(${1 + br / 100}) contrast(${1 + ct / 100})`;
    }
    ctx.drawImage(imgCanvas, 0, 0);
    ctx.filter = "none";

    // Mask overlay
    if (showMaskRef.current) {
      ctx.globalAlpha = maskOpacityRef.current;
      if (maskModeRef.current === "contour") {
        // Draw contour: extract edges from mask alpha channel
        const mw = maskCanvas.width, mh = maskCanvas.height;
        const mData = maskCanvas.getContext("2d")!.getImageData(0, 0, mw, mh).data;
        const contourCanvas = document.createElement("canvas");
        contourCanvas.width = mw;
        contourCanvas.height = mh;
        const cc = contourCanvas.getContext("2d")!;
        const out = cc.createImageData(mw, mh);
        const od = out.data;
        const [cr, cg, cb] = maskColorRef.current;
        for (let y = 0; y < mh; y++) {
          for (let x = 0; x < mw; x++) {
            const i = (y * mw + x) * 4;
            const a = mData[i + 3] > 128;
            if (!a) continue;
            // Check if any neighbor is background → edge pixel
            let edge = false;
            for (let dy = -1; dy <= 1 && !edge; dy++) {
              for (let dx = -1; dx <= 1 && !edge; dx++) {
                if (dx === 0 && dy === 0) continue;
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || nx >= mw || ny < 0 || ny >= mh) { edge = true; break; }
                if (mData[(ny * mw + nx) * 4 + 3] <= 128) edge = true;
              }
            }
            if (edge) {
              od[i] = cr; od[i + 1] = cg; od[i + 2] = cb; od[i + 3] = 255;
            }
          }
        }
        cc.putImageData(out, 0, 0);
        ctx.drawImage(contourCanvas, 0, 0);
      } else {
        // Fill mode: tint mask with selected color
        const mw = maskCanvas.width, mh = maskCanvas.height;
        const tintCanvas = document.createElement("canvas");
        tintCanvas.width = mw;
        tintCanvas.height = mh;
        const tc = tintCanvas.getContext("2d")!;
        tc.drawImage(maskCanvas, 0, 0);
        const tData = tc.getImageData(0, 0, mw, mh);
        const td = tData.data;
        const [cr, cg, cb] = maskColorRef.current;
        for (let i = 0; i < td.length; i += 4) {
          if (td[i + 3] > 0) {
            td[i] = cr; td[i + 1] = cg; td[i + 2] = cb;
          }
        }
        tc.putImageData(tData, 0, 0);
        ctx.drawImage(tintCanvas, 0, 0);
      }
      ctx.globalAlpha = 1;
    }

    // Image border
    ctx.strokeStyle = "rgba(255,255,255,0.15)";
    ctx.lineWidth = 1 / z;
    ctx.strokeRect(0, 0, imgCanvas.width, imgCanvas.height);

    ctx.restore();

    // Brush cursor
    const { x: mx, y: my } = mouseRef.current;
    if (mx >= 0 && my >= 0 && !isPanningRef.current) {
      const activeTool = spaceRef.current ? "pan" : toolRef.current;
      if (activeTool !== "pan") {
        const cursorSize = activeTool === "eraser" ? eraserSizeRef.current : brushSizeRef.current;
        const realR = (cursorSize / 2) * z;
        const displayR = Math.max(3, realR);

        ctx.beginPath();
        ctx.arc(mx, my, displayR, 0, Math.PI * 2);
        ctx.strokeStyle =
          activeTool === "eraser"
            ? "rgba(255,120,120,0.9)"
            : "rgba(120,255,120,0.9)";
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(mx, my, displayR + 1, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(0,0,0,0.4)";
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(mx, my, 1.5, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(255,255,255,0.8)";
        ctx.fill();
      }
    }
  }, []);

  const requestRender = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(render);
  }, [render]);

  // ===================== COORDINATE CONVERSION =====================
  const screenToImage = useCallback((sx: number, sy: number) => {
    const { x: px, y: py } = panRef.current;
    const z = zoomRef.current;
    return { x: (sx - px) / z, y: (sy - py) / z };
  }, []);

  // ===================== DRAWING =====================
  const drawStroke = useCallback(
    (x0: number, y0: number, x1: number, y1: number) => {
      const maskCanvas = maskCanvasRef.current;
      if (!maskCanvas) return;
      const ctx = maskCanvas.getContext("2d")!;
      const currentTool = toolRef.current;
      const size = currentTool === "eraser" ? eraserSizeRef.current : brushSizeRef.current;

      if (currentTool === "eraser") {
        ctx.globalCompositeOperation = "destination-out";
        ctx.fillStyle = "rgba(0,0,0,1)";
      } else {
        ctx.globalCompositeOperation = "source-over";
        ctx.fillStyle = "rgba(255,255,255,1)";
      }

      const dist = Math.sqrt((x1 - x0) ** 2 + (y1 - y0) ** 2);
      const steps = Math.max(1, Math.ceil(dist / (size * 0.25)));

      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = x0 + (x1 - x0) * t;
        const y = y0 + (y1 - y0) * t;
        ctx.beginPath();
        ctx.arc(x, y, size / 2, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.globalCompositeOperation = "source-over";
    },
    [],
  );

  // ===================== HISTORY =====================
  const pushUndo = useCallback(() => {
    const mc = maskCanvasRef.current;
    if (!mc) return;
    const ctx = mc.getContext("2d")!;
    undoStackRef.current.push(ctx.getImageData(0, 0, mc.width, mc.height));
    if (undoStackRef.current.length > MAX_UNDO) undoStackRef.current.shift();
    redoStackRef.current = [];
    setUndoCount(undoStackRef.current.length);
    setRedoCount(0);
  }, []);

  const undo = useCallback(() => {
    const mc = maskCanvasRef.current;
    if (!mc || !undoStackRef.current.length) return;
    const ctx = mc.getContext("2d")!;
    redoStackRef.current.push(ctx.getImageData(0, 0, mc.width, mc.height));
    ctx.putImageData(undoStackRef.current.pop()!, 0, 0);
    setUndoCount(undoStackRef.current.length);
    setRedoCount(redoStackRef.current.length);
    setDirty(true);
    requestRender();
    setTimeout(() => {
      autoSaveFnRef.current();
      saveToServerFnRef.current();
    }, 0);
  }, [requestRender]);

  const redo = useCallback(() => {
    const mc = maskCanvasRef.current;
    if (!mc || !redoStackRef.current.length) return;
    const ctx = mc.getContext("2d")!;
    undoStackRef.current.push(ctx.getImageData(0, 0, mc.width, mc.height));
    ctx.putImageData(redoStackRef.current.pop()!, 0, 0);
    setUndoCount(undoStackRef.current.length);
    setRedoCount(redoStackRef.current.length);
    setDirty(true);
    requestRender();
    setTimeout(() => {
      autoSaveFnRef.current();
      saveToServerFnRef.current();
    }, 0);
  }, [requestRender]);

  // ===================== FIT VIEW =====================
  const fitToView = useCallback(() => {
    const canvas = canvasRef.current;
    const ic = imgCanvasRef.current;
    if (!canvas || !ic) return;
    const scale =
      Math.min(canvas.width / ic.width, canvas.height / ic.height) * 0.95;
    zoomRef.current = scale;
    setZoomDisplay(Math.round(scale * 100));
    panRef.current = {
      x: (canvas.width - ic.width * scale) / 2,
      y: (canvas.height - ic.height * scale) / 2,
    };
    requestRender();
  }, [requestRender]);

  // ===================== AUTO-SAVE (localStorage) =====================
  const autoSave = useCallback(() => {
    const mc = maskCanvasRef.current;
    if (!mc || !dataset || !imageName) return;
    try {
      const key = lsKey(rootDirName, dataset.name, imageName);
      localStorage.setItem(key, mc.toDataURL("image/png"));
      setAutoSaved(true);
    } catch {
      // localStorage full
    }
  }, [rootDirName, dataset?.name, imageName]);

  useEffect(() => { autoSaveFnRef.current = autoSave; }, [autoSave]);

  const clearAutoSave = useCallback(() => {
    if (!dataset || !imageName) return;
    try {
      localStorage.removeItem(lsKey(rootDirName, dataset.name, imageName));
      setAutoSaved(false);
    } catch { /* ignore */ }
  }, [rootDirName, dataset?.name, imageName]);

  // ===================== MASK → DATA URL (binary black/white) =====================
  const maskToDataUrl = useCallback(() => {
    const mc = maskCanvasRef.current;
    if (!mc) return null;
    const out = document.createElement("canvas");
    out.width = mc.width;
    out.height = mc.height;
    const ctx = out.getContext("2d")!;
    const src = mc.getContext("2d")!.getImageData(0, 0, mc.width, mc.height);
    const dst = ctx.createImageData(mc.width, mc.height);
    for (let i = 0; i < src.data.length; i += 4) {
      const val = src.data[i + 3] > 128 ? 255 : 0;
      dst.data[i] = val;
      dst.data[i + 1] = val;
      dst.data[i + 2] = val;
      dst.data[i + 3] = 255;
    }
    ctx.putImageData(dst, 0, 0);
    return out.toDataURL("image/png");
  }, []);

  // ===================== SAVE MASK (download) =====================
  const saveMask = useCallback(() => {
    const dataUrl = maskToDataUrl();
    if (!dataUrl) return;
    const link = document.createElement("a");
    link.download = `${imageName}.png`;
    link.href = dataUrl;
    link.click();
    setDirty(false);
  }, [imageName, maskToDataUrl]);

  useEffect(() => { saveMaskFnRef.current = saveMask; }, [saveMask]);

  // ===================== SAVE TO DISK =====================
  const saveToServer = useCallback(async () => {
    const dataUrl = maskToDataUrl();
    if (!dataUrl || !dataset || !imageName) return false;

    setSaveStatus("saving");
    clearTimeout(saveTimerRef.current);

    let ok = false;

    // Try File System Access API first (browser-side save)
    const rootDir = rootDirRef.current;
    if (rootDir) {
      const sub = dataset.subPath ?? [];
      ok = await writeFileToDirHandle(
        rootDir,
        [dataset.name, ...sub, "vessel"],
        imageName + ".png",
        dataUrl,
      );
    } else {
      // Fallback: server API for default public/data/
      try {
        const res = await fetch("/api/save-mask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dataset: dataset.name,
            filename: imageName,
            maskData: dataUrl,
          }),
        });
        ok = res.ok;
      } catch { /* network error */ }
    }

    if (ok) {
      setDirty(false);
      setSaveStatus("saved");
      saveTimerRef.current = setTimeout(() => setSaveStatus("idle"), 2000);
    } else {
      setSaveStatus("error");
      saveTimerRef.current = setTimeout(() => setSaveStatus("idle"), 3000);
    }
    return ok;
  }, [dataset?.name, imageName, maskToDataUrl]);

  useEffect(() => { saveToServerFnRef.current = saveToServer; }, [saveToServer]);

  // ===================== OPEN FOLDER (showDirectoryPicker) =====================
  const openFolder = useCallback(async () => {
    if (!("showDirectoryPicker" in window)) {
      alert("This browser does not support folder picker. Use Chrome or Edge.");
      return;
    }
    try {
      setFolderLoading(true);
      const dirHandle = await (window as unknown as { showDirectoryPicker: (opts?: object) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({ mode: "readwrite" });
      const scanned = await scanDirHandle(dirHandle);
      if (scanned.length === 0) {
        alert("No datasets found. Need subdirectories with image/ folder.\n\nExpected:\n  root/\n    dataset_name/\n      image/\n        *.png");
        setFolderLoading(false);
        return;
      }
      rootDirRef.current = dirHandle;
      setRootDirName(dirHandle.name);
      setDatasets(scanned);
      setDatasetIdx(0);
      setImageIdx(0);
      // Persist handle to IndexedDB for page refresh
      idbSaveHandle(dirHandle).catch(() => {});
    } catch (e) {
      if ((e as DOMException).name !== "AbortError") {
        console.error("Folder open failed:", e);
      }
    } finally {
      setFolderLoading(false);
    }
  }, []);

  // Reset to default public/data
  const resetToDefault = useCallback(() => {
    rootDirRef.current = null;
    setRootDirName(null);
    setDatasets(initialDatasets);
    setDatasetIdx(0);
    setImageIdx(0);
  }, [initialDatasets]);

  // Restore folder handle from IndexedDB on mount
  useEffect(() => {
    (async () => {
      try {
        const handle = await idbLoadHandle();
        if (!handle) return;
        // Request permission (browser will prompt if needed)
        const perm = await (handle as unknown as { queryPermission(d: object): Promise<string> }).queryPermission({ mode: "readwrite" });
        if (perm === "granted" || (await (handle as unknown as { requestPermission(d: object): Promise<string> }).requestPermission({ mode: "readwrite" })) === "granted") {
          const scanned = await scanDirHandle(handle);
          if (scanned.length > 0) {
            rootDirRef.current = handle;
            setRootDirName(handle.name);
            setDatasets(scanned);
            setDatasetIdx(0);
            setImageIdx(0);
          }
        }
      } catch (e) {
        console.warn("[idb] Failed to restore folder handle:", e);
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ===================== LOAD MASK FROM FILE =====================
  const loadMaskFile = useCallback(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png";
    input.onchange = async (ev) => {
      const file = (ev.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const img = await loadImg(URL.createObjectURL(file));
      const mc = maskCanvasRef.current;
      if (!mc) return;
      pushUndo();
      const ctx = mc.getContext("2d")!;
      ctx.clearRect(0, 0, mc.width, mc.height);
      ctx.drawImage(img, 0, 0, mc.width, mc.height);
      grayscaleToColored(ctx, mc.width, mc.height, [255, 255, 255]);
      setDirty(true);
      requestRender();
      autoSaveFnRef.current();
    };
    input.click();
  }, [pushUndo, requestRender]);

  // ===================== RESET MASK =====================
  const resetMask = useCallback(async () => {
    if (!confirm("Reset to original mask? Current changes will be lost.")) return;
    if (!dataset || !imageName) return;

    const mc = maskCanvasRef.current;
    if (!mc) return;
    pushUndo();
    const ctx = mc.getContext("2d")!;
    ctx.clearRect(0, 0, mc.width, mc.height);

    // Try loading original mask
    const rootDir = rootDirRef.current;
    if (rootDir) {
      try {
        const dsDir = await rootDir.getDirectoryHandle(dataset.name);
        const vesselDir = await dsDir.getDirectoryHandle("vessel");
        const fname = await findFileWithStem(vesselDir, imageName);
        if (fname) {
          const url = await readFileAsURL(rootDir, dataset.name, "vessel", fname);
          if (url) {
            const msk = await loadImg(url);
            ctx.drawImage(msk, 0, 0);
            grayscaleToColored(ctx, mc.width, mc.height, [255, 255, 255]);
            URL.revokeObjectURL(url);
          }
        }
      } catch { /* no vessel file */ }
    } else {
      try {
        const msk = await loadImg(`/data/${dataset.name}/vessel/${imageName}.png`);
        ctx.drawImage(msk, 0, 0);
        grayscaleToColored(ctx, mc.width, mc.height, [255, 255, 255]);
      } catch { /* no vessel file */ }
    }

    setDirty(false);
    requestRender();
    clearAutoSave();
  }, [dataset?.name, imageName, pushUndo, requestRender, clearAutoSave]);

  // ===================== CLEAN NOISE =====================
  const cleanNoise = useCallback(
    (minSize: number) => {
      const mc = maskCanvasRef.current;
      if (!mc) return;
      pushUndo();

      const ctx = mc.getContext("2d")!;
      const data = ctx.getImageData(0, 0, mc.width, mc.height);
      const w = mc.width, h = mc.height, n = w * h;

      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        mask[i] = data.data[i * 4 + 3] > 128 ? 1 : 0;
      }

      const labels = new Int32Array(n).fill(-1);
      const sizes: number[] = [];
      let numLabels = 0;

      for (let i = 0; i < n; i++) {
        if (mask[i] === 0 || labels[i] !== -1) continue;
        const label = numLabels++;
        let size = 0;
        const stack: number[] = [i];
        labels[i] = label;
        while (stack.length > 0) {
          const cur = stack.pop()!;
          size++;
          const cx = cur % w, cy = (cur / w) | 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = cx + dx, ny = cy + dy;
              if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
              const ni = ny * w + nx;
              if (mask[ni] === 1 && labels[ni] === -1) {
                labels[ni] = label;
                stack.push(ni);
              }
            }
          }
        }
        sizes.push(size);
      }

      let removed = 0;
      for (let i = 0; i < n; i++) {
        if (labels[i] >= 0 && sizes[labels[i]] < minSize) {
          data.data[i * 4] = 0;
          data.data[i * 4 + 1] = 0;
          data.data[i * 4 + 2] = 0;
          data.data[i * 4 + 3] = 0;
          removed++;
        }
      }

      ctx.putImageData(data, 0, 0);
      setDirty(true);
      requestRender();
      autoSaveFnRef.current();
      saveToServerFnRef.current();

      console.log(
        `Cleaned ${removed} noise pixels (${sizes.filter((s) => s < minSize).length} components removed)`,
      );
    },
    [pushUndo, requestRender],
  );

  // ===================== MOUSE HANDLERS =====================
  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current!;
      canvas.setPointerCapture(e.pointerId);
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (e.button === 2) {
        e.preventDefault();
        prevToolRef.current = toolRef.current;
        toolRef.current = "eraser";
        pushUndo();
        isDrawingRef.current = true;
        const p = screenToImage(x, y);
        lastPosRef.current = p;
        drawStroke(p.x, p.y, p.x, p.y);
        setDirty(true);
        requestRender();
        return;
      }

      if (e.shiftKey && e.button === 0) {
        isAdjustingRef.current = true;
        adjustStartRef.current = {
          x, y,
          brightness: brightnessRef.current,
          contrast: contrastRef.current,
        };
        setAdjustHud(true);
        return;
      }

      if (spaceRef.current || toolRef.current === "pan" || e.button === 1) {
        isPanningRef.current = true;
        lastPosRef.current = { x, y };
        return;
      }

      if (toolRef.current === "brush" || toolRef.current === "eraser") {
        pushUndo();
        isDrawingRef.current = true;
        const p = screenToImage(x, y);
        lastPosRef.current = p;
        drawStroke(p.x, p.y, p.x, p.y);
        setDirty(true);
        requestRender();
      }
    },
    [pushUndo, screenToImage, drawStroke, requestRender],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const rect = canvasRef.current!.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      mouseRef.current = { x, y };

      const imgPos = screenToImage(x, y);
      const ic = imgCanvasRef.current;
      if (ic) {
        const ix = Math.round(imgPos.x);
        const iy = Math.round(imgPos.y);
        if (ix >= 0 && ix < ic.width && iy >= 0 && iy < ic.height) {
          setImageInfo(`(${ix}, ${iy}) | ${ic.width}x${ic.height}`);
        }
      }

      if (isAdjustingRef.current) {
        const dx = x - adjustStartRef.current.x;
        const dy = y - adjustStartRef.current.y;
        const newBr = Math.max(-80, Math.min(80, adjustStartRef.current.brightness + Math.round(dx * 0.5)));
        const newCt = Math.max(-80, Math.min(80, adjustStartRef.current.contrast - Math.round(dy * 0.5)));
        setBrightness(newBr);
        setContrast(newCt);
        requestRender();
        return;
      }

      if (isPanningRef.current) {
        panRef.current.x += x - lastPosRef.current.x;
        panRef.current.y += y - lastPosRef.current.y;
        lastPosRef.current = { x, y };
        requestRender();
        return;
      }

      if (isDrawingRef.current) {
        const p = screenToImage(x, y);
        drawStroke(lastPosRef.current.x, lastPosRef.current.y, p.x, p.y);
        lastPosRef.current = p;
        requestRender();
        return;
      }

      requestRender();
    },
    [screenToImage, drawStroke, requestRender],
  );

  const handlePointerUp = useCallback(() => {
    const wasDrawing = isDrawingRef.current;
    isDrawingRef.current = false;
    isPanningRef.current = false;

    if (isAdjustingRef.current) {
      isAdjustingRef.current = false;
      setAdjustHud(false);
    }

    if (prevToolRef.current !== null) {
      toolRef.current = prevToolRef.current;
      setTool(prevToolRef.current);
      prevToolRef.current = null;
    }

    // Auto-save after each stroke
    if (wasDrawing) {
      autoSaveFnRef.current();
      saveToServerFnRef.current();
    }
  }, []);

  const handlePointerLeave = useCallback(() => {
    mouseRef.current = { x: -1000, y: -1000 };
    setImageInfo("");
    requestRender();
  }, [requestRender]);

  // ===================== WHEEL (zoom) =====================
  const handleWheel = useCallback(
    (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvasRef.current!.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;

      if (e.altKey) {
        const delta = e.deltaY > 0 ? -1 : 1;
        if (toolRef.current === "eraser") {
          setEraserSize((p) => Math.max(1, Math.min(100, p + delta)));
        } else {
          setBrushSize((p) => Math.max(1, Math.min(100, p + delta)));
        }
        requestRender();
        return;
      }

      const factor = e.deltaY > 0 ? 0.9 : 1.1;
      const oldZ = zoomRef.current;
      const newZ = Math.max(0.05, Math.min(30, oldZ * factor));

      panRef.current.x = mx - (mx - panRef.current.x) * (newZ / oldZ);
      panRef.current.y = my - (my - panRef.current.y) * (newZ / oldZ);
      zoomRef.current = newZ;
      setZoomDisplay(Math.round(newZ * 100));
      requestRender();
    },
    [requestRender],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.addEventListener("wheel", handleWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", handleWheel);
  }, [handleWheel]);

  // ===================== LOAD IMAGE =====================
  useEffect(() => {
    if (!dataset || !imageName) return;
    let cancelled = false;

    async function load() {
      setLoading(true);

      const dsName = dataset.name;
      const imgName = imageName;
      const rootDir = rootDirRef.current;

      let imgUrl: string | null = null;
      let mskUrl: string | null = null;
      let revokeImg = false;
      let revokeMsk = false;

      if (rootDir) {
        // Browser File System Access API
        const sub = dataset.subPath ?? [];
        try {
          let dsDir: FileSystemDirectoryHandle = await rootDir.getDirectoryHandle(dsName);
          for (const s of sub) dsDir = await dsDir.getDirectoryHandle(s);
          const imgDir = await dsDir.getDirectoryHandle("image");
          const imgFname = await findFileWithStem(imgDir, imgName);
          if (imgFname) {
            imgUrl = await readFileAsURL(rootDir, dsName, ...sub, "image", imgFname);
            revokeImg = true;
          }
        } catch { /* missing dir */ }

        try {
          let dsDir: FileSystemDirectoryHandle = await rootDir.getDirectoryHandle(dsName);
          for (const s of sub) dsDir = await dsDir.getDirectoryHandle(s);
          const vesselDir = await dsDir.getDirectoryHandle("vessel");
          const mskFname = await findFileWithStem(vesselDir, imgName);
          if (mskFname) {
            mskUrl = await readFileAsURL(rootDir, dsName, ...sub, "vessel", mskFname);
            revokeMsk = true;
          }
        } catch { /* no vessel dir or file */ }
      } else {
        // Default: static public/data/
        const subJoin = (dataset.subPath ?? []).map(s => `/${s}`).join("");
        imgUrl = `/data/${dsName}${subJoin}/image/${imgName}.png`;
        mskUrl = `/data/${dsName}${subJoin}/vessel/${imgName}.png`;
      }

      if (!imgUrl) {
        setLoading(false);
        return;
      }

      const img = await loadImg(imgUrl);
      if (cancelled) { if (revokeImg && imgUrl) URL.revokeObjectURL(imgUrl); return; }

      let msk: HTMLImageElement | null = null;
      if (mskUrl) {
        try { msk = await loadImg(mskUrl); } catch { /* no mask */ }
      }
      if (cancelled) {
        if (revokeImg && imgUrl) URL.revokeObjectURL(imgUrl);
        if (revokeMsk && mskUrl) URL.revokeObjectURL(mskUrl);
        return;
      }

      if (!imgCanvasRef.current) imgCanvasRef.current = document.createElement("canvas");
      if (!maskCanvasRef.current) maskCanvasRef.current = document.createElement("canvas");

      const ic = imgCanvasRef.current;
      const mc = maskCanvasRef.current;

      ic.width = img.width;
      ic.height = img.height;
      mc.width = img.width;
      mc.height = img.height;

      ic.getContext("2d")!.drawImage(img, 0, 0);

      const mctx = mc.getContext("2d")!;
      mctx.clearRect(0, 0, mc.width, mc.height);

      // Try loading auto-saved mask from localStorage
      let loaded = false;
      try {
        const saved = localStorage.getItem(lsKey(rootDirName, dsName, imgName));
        if (saved) {
          const savedImg = await loadImg(saved);
          if (!cancelled) {
            mctx.drawImage(savedImg, 0, 0);
            loaded = true;
            setAutoSaved(true);
          }
        }
      } catch { /* localStorage unavailable */ }

      // Fall back to original mask
      if (!loaded) {
        if (msk) {
          mctx.drawImage(msk, 0, 0);
          grayscaleToColored(mctx, mc.width, mc.height, [255, 255, 255]);
        }
        setAutoSaved(false);
      }

      // Clean up blob URLs
      if (revokeImg && imgUrl) URL.revokeObjectURL(imgUrl);
      if (revokeMsk && mskUrl) URL.revokeObjectURL(mskUrl);

      undoStackRef.current = [];
      redoStackRef.current = [];
      setUndoCount(0);
      setRedoCount(0);
      setDirty(false);
      setSaveStatus("idle");
      setLoading(false);

      requestAnimationFrame(() => {
        if (!cancelled) fitToView();
      });
    }

    load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datasetIdx, imageIdx, rootDirName, datasets]);

  // ===================== CANVAS RESIZE =====================
  useEffect(() => {
    const onResize = () => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;
      canvas.width = container.clientWidth;
      canvas.height = container.clientHeight;
      requestRender();
    };
    onResize();
    window.addEventListener("resize", onResize);
    const ro = new ResizeObserver(onResize);
    if (containerRef.current) ro.observe(containerRef.current);
    return () => {
      window.removeEventListener("resize", onResize);
      ro.disconnect();
    };
  }, [requestRender]);

  // ===================== KEYBOARD =====================
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === "INPUT") return;

      if (e.key === " ") {
        e.preventDefault();
        spaceRef.current = true;
        setSpaceHeld(true);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        e.preventDefault();
        e.shiftKey ? redo() : undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "y") {
        e.preventDefault();
        redo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        saveMaskFnRef.current();
        return;
      }

      switch (e.key) {
        case "b": setTool("brush"); break;
        case "e": setTool("eraser"); break;
        case "h": setTool("pan"); break;
        case "v":
        case "m": setShowMask((p) => !p); break;
        case "[":
          if (toolRef.current === "eraser") setEraserSize((p) => Math.max(1, p - 1));
          else setBrushSize((p) => Math.max(1, p - 1));
          break;
        case "]":
          if (toolRef.current === "eraser") setEraserSize((p) => Math.min(100, p + 1));
          else setBrushSize((p) => Math.min(100, p + 1));
          break;
        case "f": fitToView(); break;
        case "ArrowRight":
          if (imageIdx < datasets[datasetIdx].files.length - 1) {
            if (dirtyRef.current && !confirm("Unsaved changes. Continue?")) return;
            setImageIdx((i) => i + 1);
          }
          break;
        case "ArrowLeft":
          if (imageIdx > 0) {
            if (dirtyRef.current && !confirm("Unsaved changes. Continue?")) return;
            setImageIdx((i) => i - 1);
          }
          break;
      }
    };

    const up = (e: KeyboardEvent) => {
      if (e.key === " ") {
        spaceRef.current = false;
        setSpaceHeld(false);
      }
    };

    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [undo, redo, fitToView, imageIdx, datasetIdx, datasets]);

  useEffect(() => {
    requestRender();
  }, [showMask, maskOpacity, brushSize, eraserSize, tool, brightness, contrast, maskColorIdx, maskMode, requestRender]);

  // ===================== CURSOR STYLE =====================
  const cursorStyle =
    spaceHeld || tool === "pan"
      ? isPanningRef.current ? "grabbing" : "grab"
      : "none";

  // ===================== NAVIGATION HELPERS =====================
  const confirmAndNav = (cb: () => void) => {
    if (dirtyRef.current && !confirm("Unsaved changes. Continue?")) return;
    cb();
  };

  if (!dataset) {
    return (
      <div className="h-screen flex items-center justify-center bg-gray-900 text-gray-100 font-mono">
        No datasets loaded.
      </div>
    );
  }

  // ===================== JSX =====================
  return (
    <div className="h-screen flex flex-col bg-gray-900 text-gray-100 select-none font-mono text-sm">
      {/* Toolbar Row 1 */}
      <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 bg-gray-800 border-b border-gray-700">
        {/* Open Folder */}
        <button
          onClick={openFolder}
          disabled={folderLoading}
          className="px-2.5 py-1 bg-indigo-700 rounded border border-indigo-600 hover:bg-indigo-600 transition-colors text-xs"
        >
          {folderLoading ? "Scanning..." : "Open Folder"}
        </button>
        {rootDirName && (
          <>
            <span className="text-green-400/80 text-xs truncate max-w-[200px]" title={rootDirName}>
              {rootDirName}/
            </span>
            <button
              onClick={resetToDefault}
              className="px-1.5 py-0.5 bg-gray-700 rounded border border-gray-600 hover:bg-gray-600 transition-colors text-[10px]"
            >
              Default
            </button>
          </>
        )}

        <div className="w-px h-5 bg-gray-600 mx-1" />

        {/* Dataset */}
        <select
          value={datasetIdx}
          onChange={(e) =>
            confirmAndNav(() => {
              setDatasetIdx(Number(e.target.value));
              setImageIdx(0);
            })
          }
          className="bg-gray-700 text-gray-100 px-2 py-1 rounded text-xs border border-gray-600 focus:outline-none focus:border-blue-500"
        >
          {datasets.map((d, i) => (
            <option key={d.name} value={i}>
              {d.name}
            </option>
          ))}
        </select>

        {/* Navigation */}
        <div className="flex items-center gap-0.5">
          <button
            onClick={() => confirmAndNav(() => setImageIdx((i) => Math.max(0, i - 1)))}
            disabled={imageIdx === 0}
            className="px-2 py-1 bg-gray-700 rounded-l border border-gray-600 disabled:opacity-30 hover:bg-gray-600 transition-colors"
          >
            ◀
          </button>
          <span className="px-3 py-1 bg-gray-700 border-y border-gray-600 tabular-nums">
            {imageIdx + 1} / {dataset.files.length}
          </span>
          <button
            onClick={() =>
              confirmAndNav(() => setImageIdx((i) => Math.min(dataset.files.length - 1, i + 1)))
            }
            disabled={imageIdx === dataset.files.length - 1}
            className="px-2 py-1 bg-gray-700 rounded-r border border-gray-600 disabled:opacity-30 hover:bg-gray-600 transition-colors"
          >
            ▶
          </button>
        </div>

        <span className="text-gray-400 text-xs truncate max-w-[180px]" title={imageName}>
          {imageName}
        </span>

        <div className="w-px h-5 bg-gray-600 mx-1" />

        {/* Tools */}
        {(["brush", "eraser", "pan"] as Tool[]).map((t) => (
          <button
            key={t}
            onClick={() => setTool(t)}
            className={`px-2.5 py-1 rounded transition-colors ${
              tool === t
                ? "bg-blue-600 text-white"
                : "bg-gray-700 border border-gray-600 hover:bg-gray-600"
            }`}
            title={`${t === "brush" ? "B" : t === "eraser" ? "E" : "H"}`}
          >
            {t === "brush" ? "Brush (B)" : t === "eraser" ? "Eraser (E)" : "Pan (H)"}
          </button>
        ))}

        <div className="w-px h-5 bg-gray-600 mx-1" />

        {/* Brush Size */}
        <label className="flex items-center gap-1.5">
          <span className={`text-xs ${tool === "brush" ? "text-green-400" : "text-gray-400"}`}>Brush:</span>
          <input type="range" min={1} max={50} value={brushSize}
            onChange={(e) => setBrushSize(Number(e.target.value))} className="w-16" />
          <span className="w-6 tabular-nums text-right">{brushSize}</span>
        </label>

        {/* Eraser Size */}
        <label className="flex items-center gap-1.5">
          <span className={`text-xs ${tool === "eraser" ? "text-red-400" : "text-gray-400"}`}>Eraser:</span>
          <input type="range" min={1} max={50} value={eraserSize}
            onChange={(e) => setEraserSize(Number(e.target.value))} className="w-16" />
          <span className="w-6 tabular-nums text-right">{eraserSize}</span>
        </label>

        {/* Opacity */}
        <label className="flex items-center gap-1.5">
          <span className="text-gray-400">Opacity:</span>
          <input type="range" min={5} max={100} value={Math.round(maskOpacity * 100)}
            onChange={(e) => setMaskOpacity(Number(e.target.value) / 100)} className="w-20" />
          <span className="w-8 tabular-nums text-right">{Math.round(maskOpacity * 100)}%</span>
        </label>

        <button
          onClick={() => setShowMask((p) => !p)}
          className={`px-2 py-1 rounded transition-colors ${
            showMask ? "bg-blue-600 text-white" : "bg-gray-700 border border-gray-600"
          }`}
          title="V to toggle"
        >
          {showMask ? "Mask ON" : "Mask OFF"}
        </button>

        {/* Mask Color */}
        <div className="flex items-center gap-1">
          {MASK_COLORS.map((c, i) => (
            <button
              key={c.name}
              onClick={() => setMaskColorIdx(i)}
              className={`w-5 h-5 rounded-full border-2 transition-colors ${
                maskColorIdx === i ? "border-white scale-110" : "border-gray-600"
              }`}
              style={{ background: c.hex }}
              title={c.name}
            />
          ))}
        </div>

        {/* Mask Mode: Fill / Contour */}
        <button
          onClick={() => setMaskMode((m) => m === "fill" ? "contour" : "fill")}
          className={`px-2 py-1 rounded transition-colors text-xs ${
            maskMode === "contour"
              ? "bg-purple-600 text-white"
              : "bg-gray-700 border border-gray-600 hover:bg-gray-600"
          }`}
          title="Toggle contour/fill mode"
        >
          {maskMode === "contour" ? "Contour" : "Fill"}
        </button>

        <div className="w-px h-5 bg-gray-600 mx-1" />

        {/* Brightness */}
        <label className="flex items-center gap-1.5">
          <span className="text-gray-400">Bright:</span>
          <input type="range" min={-80} max={80} value={brightness}
            onChange={(e) => setBrightness(Number(e.target.value))} className="w-16" />
          <span className="w-8 tabular-nums text-right">{brightness}</span>
        </label>

        {/* Contrast */}
        <label className="flex items-center gap-1.5">
          <span className="text-gray-400">Contrast:</span>
          <input type="range" min={-80} max={80} value={contrast}
            onChange={(e) => setContrast(Number(e.target.value))} className="w-16" />
          <span className="w-8 tabular-nums text-right">{contrast}</span>
        </label>

        {(brightness !== 0 || contrast !== 0) && (
          <button
            onClick={() => { setBrightness(0); setContrast(0); }}
            className="px-1.5 py-0.5 bg-gray-700 rounded border border-gray-600 hover:bg-gray-600 transition-colors text-xs"
          >
            Reset
          </button>
        )}
      </div>

      {/* Toolbar Row 2 */}
      <div className="flex flex-wrap items-center gap-2 px-3 py-1 bg-gray-800/80 border-b border-gray-700">
        <button onClick={undo} disabled={undoCount === 0}
          className="px-2 py-0.5 bg-gray-700 rounded border border-gray-600 disabled:opacity-30 hover:bg-gray-600 transition-colors">
          Undo
        </button>
        <button onClick={redo} disabled={redoCount === 0}
          className="px-2 py-0.5 bg-gray-700 rounded border border-gray-600 disabled:opacity-30 hover:bg-gray-600 transition-colors">
          Redo
        </button>

        <div className="w-px h-5 bg-gray-600 mx-1" />

        <button
          onClick={async () => {
            const saved = await saveToServer();
            if (!saved) saveMask();
          }}
          className="px-2.5 py-0.5 bg-green-700 rounded border border-green-600 hover:bg-green-600 transition-colors"
          title="Ctrl+S"
        >
          Save Mask
        </button>
        <button onClick={saveMask}
          className="px-2 py-0.5 bg-gray-700 rounded border border-gray-600 hover:bg-gray-600 transition-colors">
          Download
        </button>
        <button onClick={loadMaskFile}
          className="px-2 py-0.5 bg-gray-700 rounded border border-gray-600 hover:bg-gray-600 transition-colors">
          Load File
        </button>
        <button onClick={resetMask}
          className="px-2 py-0.5 bg-gray-700 rounded border border-gray-600 hover:bg-gray-600 transition-colors">
          Reset
        </button>

        <div className="w-px h-5 bg-gray-600 mx-1" />

        <button onClick={fitToView}
          className="px-2 py-0.5 bg-gray-700 rounded border border-gray-600 hover:bg-gray-600 transition-colors"
          title="F">
          Fit
        </button>
        <span className="tabular-nums text-gray-400">Zoom: {zoomDisplay}%</span>

        <div className="w-px h-5 bg-gray-600 mx-1" />

        {/* Clean Noise */}
        <button onClick={() => cleanNoise(noiseSize)}
          className="px-2 py-0.5 bg-orange-700 rounded border border-orange-600 hover:bg-orange-600 transition-colors"
          title="Remove small isolated mask regions">
          Clean Noise
        </button>
        <label className="flex items-center gap-1">
          <span className="text-gray-400 text-xs">min:</span>
          <input type="range" min={5} max={500} value={noiseSize}
            onChange={(e) => setNoiseSize(Number(e.target.value))} className="w-14" />
          <span className="w-8 tabular-nums text-xs text-right">{noiseSize}px</span>
        </label>

        {dirty && (
          <span className="text-yellow-400 ml-1 animate-pulse">* Unsaved</span>
        )}

        {saveStatus === "saving" && (
          <span className="text-blue-400 ml-1 text-xs flex items-center gap-1">
            <span className="w-3 h-3 border-2 border-blue-400 border-t-transparent rounded-full animate-spin inline-block" />
            Saving...
          </span>
        )}
        {saveStatus === "saved" && (
          <span className="text-green-400 ml-1 text-xs">Saved to disk</span>
        )}
        {saveStatus === "error" && (
          <span className="text-red-400 ml-1 text-xs">Save failed</span>
        )}

        {autoSaved && saveStatus === "idle" && (
          <span className="text-green-400/70 ml-1 text-xs">Auto-saved</span>
        )}

        <div className="flex-1" />

        <span className="text-gray-500 text-xs hidden lg:block">
          B:Brush E:Eraser H:Pan Space:Pan V:Toggle []:Size F:Fit
          Ctrl+Z:Undo Ctrl+Y:Redo M/V:Mask Shift+Drag:Bright/Contrast RClick:Erase
        </span>
      </div>

      {/* Canvas Area */}
      <div ref={containerRef} className="flex-1 relative overflow-hidden">
        {loading && (
          <div className="absolute inset-0 flex items-center justify-center bg-gray-900/80 z-10">
            <div className="flex items-center gap-3 text-lg text-gray-300">
              <div className="w-5 h-5 border-2 border-blue-400 border-t-transparent rounded-full animate-spin" />
              Loading...
            </div>
          </div>
        )}
        <canvas
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          onContextMenu={(e) => e.preventDefault()}
          style={{ cursor: isAdjustingRef.current ? "crosshair" : cursorStyle }}
          className="block w-full h-full touch-none"
        />
        {adjustHud && (
          <div className="absolute top-4 left-1/2 -translate-x-1/2 bg-black/75 text-white px-4 py-2 rounded-lg text-sm font-mono pointer-events-none z-20 flex gap-6">
            <span>Brightness: <span className="tabular-nums font-bold">{brightness}</span></span>
            <span>Contrast: <span className="tabular-nums font-bold">{contrast}</span></span>
            <span className="text-gray-400 text-xs self-center">Shift+Drag: ← → Bright | ↑ ↓ Contrast</span>
          </div>
        )}
      </div>

      {/* Status Bar */}
      <div className="flex items-center gap-4 px-3 py-1 bg-gray-800 border-t border-gray-700 text-xs text-gray-400">
        <span>{imageInfo || "Move cursor over image"}</span>
        <div className="flex-1" />
        {rootDirName && (
          <span className="text-blue-400/60">{rootDirName}/</span>
        )}
        <span>
          Dataset: {dataset.name} | Image {imageIdx + 1}/{dataset.files.length}
        </span>
      </div>
    </div>
  );
}
