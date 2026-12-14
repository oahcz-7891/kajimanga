const IOS_UA = /iPad|iPhone|iPod/

/**
 * iOS / iPadOS 判断。
 * iPadOS 13+ 默认请求桌面版 UA（MacIntel），用触摸点数量区分。
 */
export function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false
  if (IOS_UA.test(navigator.userAgent)) return true
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1
}

/** 截图保存目标：iOS 走系统分享面板存相册，其余平台写剪贴板 */
export function screenshotSink(): 'album' | 'clipboard' {
  return isIOS() ? 'album' : 'clipboard'
}

/** 框选时的提示文案 */
export function screenshotSelectionHint(): string {
  return isIOS() ? '选择截图区域（松手保存到相册）' : '选择截图区域（松手复制）'
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 生成截图文件名：kajimanga-p12-20261214-153000.png */
export function makeScreenshotName(pageNumber: number, ext = 'png'): string {
  const d = new Date()
  const stamp =
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  return `kajimanga-p${pageNumber}-${stamp}.${ext}`
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/png')
  })
}

export type ClipboardFailureReason =
  | 'insecure'
  | 'unsupported'
  | 'denied'
  | 'encode'
  | 'unknown'

export interface ClipboardCopyResult {
  ok: boolean
  reason?: ClipboardFailureReason
  errorName?: string
}

function getErrorName(e: unknown): string | undefined {
  if (e && typeof e === 'object' && 'name' in e) {
    const name = (e as { name?: unknown }).name
    if (typeof name === 'string' && name) return name
  }
  return undefined
}

/**
 * 把 canvas 写入剪贴板（PNG）。
 * 第一次在用户手势的同一任务内调用，优先用 Promise 形式的 ClipboardItem；
 * 失败后等 Blob 生成再用普通 Blob 重试一次（兼容不支持 Promise 值的浏览器）。
 */
export async function copyCanvasToClipboard(
  canvas: HTMLCanvasElement,
): Promise<ClipboardCopyResult> {
  if (typeof window === 'undefined') return { ok: false, reason: 'unsupported' }
  if (!window.isSecureContext) return { ok: false, reason: 'insecure' }
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    return { ok: false, reason: 'unsupported' }
  }

  const pngPromise = canvasToPngBlob(canvas)
  let firstError: unknown

  try {
    const png = pngPromise.then((blob) => {
      if (!blob) throw new Error('PNG 编码失败')
      return blob
    })
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    return { ok: true }
  } catch (e) {
    firstError = e
  }

  let blob: Blob | null = null
  try {
    blob = await pngPromise
  } catch {
    blob = null
  }
  if (!blob) {
    console.warn('[screenshot] PNG 编码失败', firstError)
    return { ok: false, reason: 'encode', errorName: getErrorName(firstError) }
  }

  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    return { ok: true }
  } catch (e) {
    const name = getErrorName(e) ?? getErrorName(firstError)
    console.warn('[screenshot] 剪贴板写入失败', { firstError, retryError: e })
    return {
      ok: false,
      reason:
        name === 'NotAllowedError' || name === 'SecurityError'
          ? 'denied'
          : name === 'TypeError' || name === 'NotSupportedError'
            ? 'unsupported'
            : 'unknown',
      errorName: name,
    }
  }
}

function dataUrlToFile(dataUrl: string, filename: string, mime: string): File | null {
  try {
    const comma = dataUrl.indexOf(',')
    if (comma < 0) return null
    if (!dataUrl.slice(0, comma).includes(';base64')) return null
    const bin = atob(dataUrl.slice(comma + 1))
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new File([bytes], filename, { type: mime })
  } catch {
    return null
  }
}

export type ShareResult = 'shared' | 'canceled' | 'unsupported' | 'failed'

export interface ShareImage {
  file: File
  /** JPEG dataURL，分享失败时用于预览 + 长按保存 */
  dataUrl: string
}

/**
 * iOS：把 canvas 编码成 JPEG 图片文件。
 * 必须在手势任务里同步调用：toDataURL / File 构造都是同步的，
 * 随后的 shareImage 也在同一任务内调用 navigator.share，避免丢失用户激活。
 */
export function makeShareImage(
  canvas: HTMLCanvasElement,
  filename: string,
): ShareImage | null {
  try {
    const dataUrl = canvas.toDataURL('image/jpeg', 0.95)
    const jpgName = filename.replace(/\.[^.]+$/, '') + '.jpg'
    const file = dataUrlToFile(dataUrl, jpgName, 'image/jpeg')
    if (!file) return null
    return { file, dataUrl }
  } catch {
    return null
  }
}

/** 调起系统分享面板；用户点「存储图像」即可保存到相册 */
export function shareImage(image: ShareImage): Promise<ShareResult> {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.share !== 'function' ||
    typeof navigator.canShare !== 'function'
  ) {
    return Promise.resolve('unsupported')
  }
  try {
    if (!navigator.canShare({ files: [image.file] })) return Promise.resolve('unsupported')
    return navigator
      .share({ files: [image.file], title: 'Kajimanga 截图' })
      .then(() => 'shared' as const)
      .catch((e: unknown) => {
        if (e instanceof DOMException && e.name === 'AbortError') return 'canceled' as const
        return 'failed' as const
      })
  } catch {
    return Promise.resolve('failed')
  }
}

/** 兜底：下载 PNG 文件 */
export function downloadCanvas(canvas: HTMLCanvasElement, filename: string): void {
  const pngName = filename.replace(/\.[^.]+$/, '') + '.png'
  const trigger = (href: string, revoke: boolean) => {
    const a = document.createElement('a')
    a.href = href
    a.download = pngName
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
    if (revoke) window.setTimeout(() => URL.revokeObjectURL(href), 1000)
  }
  try {
    canvas.toBlob((blob) => {
      if (!blob) return
      trigger(URL.createObjectURL(blob), true)
    }, 'image/png')
  } catch {
    try {
      trigger(canvas.toDataURL('image/png'), false)
    } catch {
      /* 导出失败不打扰 */
    }
  }
}
