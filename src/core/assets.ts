import fs from "node:fs";
import path from "node:path";
import { ensureStorageDirs, getPaths } from "../config.js";
import { hashFile, IMAGE_EXTENSIONS, resolveRawPath } from "../storage/raw-store.js";
import { shortHash } from "./ids.js";

export type ExtractedAsset = {
  asset_id: string;
  asset_path: string;
  absolute_asset_path: string;
  asset_sha256: string;
  source_raw_path: string;
  locator?: string;
};

function isImagePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function copyAsset(sourcePath: string, sourceRawPath: string, locator?: string): ExtractedAsset {
  const paths = ensureStorageDirs();
  const sha = hashFile(sourcePath);
  const extension = path.extname(sourcePath).toLowerCase() || ".bin";
  const assetId = `asset_${shortHash(`${sourceRawPath}:${locator ?? sourcePath}:${sha}`, 16)}`;
  const assetFileName = `${assetId}${extension}`;
  const absoluteAssetPath = path.join(paths.assetsDir, assetFileName);
  if (!fs.existsSync(absoluteAssetPath)) {
    fs.copyFileSync(sourcePath, absoluteAssetPath);
  }
  return {
    asset_id: assetId,
    asset_path: path.relative(paths.root, absoluteAssetPath),
    absolute_asset_path: absoluteAssetPath,
    asset_sha256: sha,
    source_raw_path: sourceRawPath,
    locator
  };
}

function extractLocalImageRefs(rawAbsolutePath: string, content: string): string[] {
  const refs = new Set<string>();
  const markdownImage = /!\[[^\]]*]\(([^)]+)\)/g;
  const htmlImage = /<img[^>]+src=["']([^"']+)["']/gi;
  for (const regex of [markdownImage, htmlImage]) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      const ref = match[1]?.split("#")[0]?.split("?")[0];
      if (!ref || /^[a-z]+:\/\//i.test(ref)) continue;
      refs.add(path.resolve(path.dirname(rawAbsolutePath), ref));
    }
  }
  return [...refs].filter((ref) => fs.existsSync(ref) && isImagePath(ref));
}

export function extractAssetsForRaw(rawPath: string): ExtractedAsset[] {
  const paths = getPaths();
  const rawAbsolutePath = resolveRawPath(rawPath);
  const relativeRawPath = path.relative(paths.root, rawAbsolutePath);
  if (isImagePath(rawAbsolutePath)) {
    return [copyAsset(rawAbsolutePath, relativeRawPath, "self")];
  }
  const extension = path.extname(rawAbsolutePath).toLowerCase();
  if ([".md", ".markdown", ".html", ".htm"].includes(extension)) {
    const content = fs.readFileSync(rawAbsolutePath, "utf8");
    return extractLocalImageRefs(rawAbsolutePath, content).map((imagePath, index) =>
      copyAsset(imagePath, relativeRawPath, `image_ref:${index + 1}`)
    );
  }
  return [];
}

export function describeAsset(asset: ExtractedAsset): string {
  return [
    "Fact Description:",
    `- Asset file: ${asset.asset_path}`,
    `- Source raw file: ${asset.source_raw_path}`,
    asset.locator ? `- Source locator: ${asset.locator}` : undefined,
    `- SHA256: ${asset.asset_sha256}`,
    "- No vision provider is configured, so this description only records verifiable file metadata."
  ].filter(Boolean).join("\n");
}
