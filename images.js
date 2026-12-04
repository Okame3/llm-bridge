// images.js — run に添える絵の受け口【LLMBridge 内部・2026-11-13】
//
// アプリは llm.run({ prompt, images }) に、絵を一枚〜数枚渡せる。受ける形：
//   "C:\\…\\screen.png"               … 絵のファイルのパス（文字列）
//   Buffer / Uint8Array               … 絵の bytes
//   { path }                          … パス
//   { data, mediaType? }              … bytes（Buffer/Uint8Array か base64 の文字列）
// 一枚だけなら配列にしなくてよい。images を渡さない・空配列なら、今までと全く同じ（字だけ）。
//
// ここは形をそろえるだけ。パスの絵は読まずにパスのまま渡す（codex はパスを受ける口がある）。
// claude は adapter が bytes に読んで base64 にする。
// 形が分からない・見つからない絵は **黙って捨てずに** throw する（入口が ok:false で返す）。
// エラー文にパスは入れない（パソコンの利用者名が入るため）。

import fs from "node:fs";
import path from "node:path";

const BY_EXT = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

// 頭の数バイトで形式を見る。拡張子より確か（拡張子のない一時ファイルもある）。
export function sniffMediaType(head) {
  const b = head || Buffer.alloc(0);
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 4 && b.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function readHead(p, n = 16) {
  const fd = fs.openSync(p, "r");
  try { const buf = Buffer.alloc(n); const got = fs.readSync(fd, buf, 0, n, 0); return buf.subarray(0, got); }
  finally { fs.closeSync(fd); }
}

// 渡されたか（undefined・null・空配列は「渡していない」＝今までの道）
export function hasImages(images) {
  if (images == null) return false;
  if (Array.isArray(images)) return images.length > 0;
  return true;
}

export function normalizeImages(images) {
  const list = Array.isArray(images) ? images : [images];
  return list.map((x, i) => {
    const no = `絵の${i + 1}枚目`;
    let p = null, data = null, mediaType = null;
    if (typeof x === "string") p = x;
    else if (x instanceof Uint8Array) data = Buffer.from(x);
    else if (x && typeof x === "object") {
      if (typeof x.path === "string" && x.path) p = x.path;
      else if (typeof x.data === "string") data = Buffer.from(x.data, "base64");
      else if (x.data instanceof Uint8Array) data = Buffer.from(x.data);
      if (typeof x.mediaType === "string" && x.mediaType) mediaType = x.mediaType.toLowerCase();
    }
    if (!p && !data) throw new Error(`${no}の形が分かりません（絵のパスか bytes を渡してください）`);
    let head;
    if (p) {
      p = path.resolve(p);
      let st = null;
      try { st = fs.statSync(p); } catch { /* 下で断る */ }
      if (!st || !st.isFile()) throw new Error(`${no}のファイルが見つかりません`);
      if (st.size === 0) throw new Error(`${no}のファイルが空です`);
      head = readHead(p);
    } else {
      if (!data.length) throw new Error(`${no}の bytes が空です`);
      head = data.subarray(0, 16);
    }
    mediaType = mediaType || sniffMediaType(head) || (p ? BY_EXT[path.extname(p).toLowerCase()] : null) || null;
    if (!IMAGE_MEDIA_TYPES.includes(mediaType)) throw new Error(`${no}の形式が分かりません（PNG・JPEG・GIF・WebP のどれか）`);
    return p ? { path: p, mediaType } : { data, mediaType };
  });
}

// 絵の bytes（パスなら読む）
export function imageBytes(img) {
  return img.data ? img.data : fs.readFileSync(img.path);
}
