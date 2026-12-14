import type { DisplayRect } from './types'

interface CropGeometry {
  sx: number
  sy: number
  sw: number
  sh: number
  outW: number
  outH: number
}

/**
 * 把图片显示容器坐标的矩形换算成原图像素坐标。
 * alignGrid=true 时对齐到 24px 粗网格（OCR 缓存需要），截图则不改变选区。
 */
function computeCropGeometry(
  img: HTMLImageElement,
  rect: DisplayRect,
  alignGrid: boolean,
): CropGeometry | null {
  const nw = img.naturalWidth
  const nh = img.naturalHeight
  if (!nw || !nh) return null
  const dw = img.clientWidth || nw
  const dh = img.clientHeight || nh
  const scaleX = nw / dw
  const scaleY = nh / dh

  let sx = rect.x * scaleX
  let sy = rect.y * scaleY
  let sw = rect.width * scaleX
  let sh = rect.height * scaleY

  sx = Math.max(0, sx)
  sy = Math.max(0, sy)
  sw = Math.min(nw - sx, sw)
  sh = Math.min(nh - sy, sh)

  if (sw < 8 || sh < 8) return null

  if (alignGrid) {
    // 对齐到原始图像坐标的粗网格：相近的选框会裁出完全一致的图，
    // 使感知哈希（dHash）必然命中，而不是因边界差几像素导致失配。
    const GRID = 24
    const sx2 = Math.round(sx / GRID) * GRID
    const sy2 = Math.round(sy / GRID) * GRID
    const ex2 = Math.round((sx + sw) / GRID) * GRID
    const ey2 = Math.round((sy + sh) / GRID) * GRID
    sx = Math.min(Math.max(0, sx2), nw - 1)
    sy = Math.min(Math.max(0, sy2), nh - 1)
    sw = Math.max(1, Math.min(ex2, nw) - sx)
    sh = Math.max(1, Math.min(ey2, nh) - sy)
  } else {
    // 截图按用户实际选区裁剪，不扩张 / 偏移
    sx = Math.round(sx)
    sy = Math.round(sy)
    sw = Math.min(nw - sx, Math.round(sw))
    sh = Math.min(nh - sy, Math.round(sh))
    if (sw < 1 || sh < 1) return null
  }

  // 原分辨率输出：不缩放（仅取整到整数像素，canvas 要求）
  return {
    sx,
    sy,
    sw,
    sh,
    outW: Math.max(1, Math.round(sw)),
    outH: Math.max(1, Math.round(sh)),
  }
}

function drawCrop(img: HTMLImageElement, g: CropGeometry): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas')
  canvas.width = g.outW
  canvas.height = g.outH
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(img, g.sx, g.sy, g.sw, g.sh, 0, 0, g.outW, g.outH)
  return canvas
}

/**
 * 把图片元素中某个矩形区域裁剪出来，返回 JPEG dataURL。
 * rect 为相对图片显示容器的 CSS 坐标。
 * 不限制输出尺寸（按原分辨率输出），JPEG 最高质量，保留细节提升识别。
 */
export function cropImageToDataUrl(img: HTMLImageElement, rect: DisplayRect): string | null {
  const g = computeCropGeometry(img, rect, true)
  if (!g) return null
  const canvas = drawCrop(img, g)
  if (!canvas) return null
  // JPEG 最高质量（不压缩）：保留细节提升小选区文字识别
  return canvas.toDataURL('image/jpeg', 1)
}

/**
 * 截图用：把矩形区域裁剪成原分辨率 canvas（不压缩、不对齐网格）。
 * 由调用方决定导出 PNG（剪贴板）或 JPEG（iOS 分享）。
 */
export function cropImageToCanvas(
  img: HTMLImageElement,
  rect: DisplayRect,
): HTMLCanvasElement | null {
  const g = computeCropGeometry(img, rect, false)
  if (!g) return null
  return drawCrop(img, g)
}
