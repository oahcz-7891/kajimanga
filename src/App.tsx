import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ChevronLeftIcon, ChevronRightIcon } from '@primer/octicons-react'
import Toolbar from './components/Toolbar'
import MangaViewer from './components/MangaViewer'
import PageJump from './components/PageJump'
import ReadingProgress from './components/ReadingProgress'
import SettingsModal from './components/SettingsModal'
import SettingsPage from './components/SettingsPage'
import { PROVIDERS, PROVIDER_THINKING, createDefaultConfigs, ocrImage, translateText } from './lib/visionApi'
import {
  importManga,
  isPdf,
  isRar,
  isZip,
} from './lib/mangaImport'
import { generateCover } from './lib/cover'
import {
  deleteComic,
  loadShelf,
  saveComic,
  saveOrder,
  type CachedComic,
} from './lib/readingCache'
import {
  DEFAULT_APP_SETTINGS,
  type AppSettings,
  type ConfigMap,
  type DisplayRect,
  type LocalTranslateResult,
  type ProviderKey,
  type ReaderAction,
  type SelectionMode,
  type ThinkingStrength,
} from './lib/types'
import {
  copyCanvasToClipboard,
  downloadCanvas,
  makeScreenshotName,
  makeShareImage,
  screenshotSink,
  shareImage,
  type ClipboardCopyResult,
  type ShareImage,
} from './lib/screenshot'

const STORAGE_KEY = 'kajimanga.config.v2'
const STORAGE_PROVIDER_KEY = 'kajimanga.provider.v1'
const APP_SETTINGS_KEY = 'kajimanga.app.v1'

function loadAppSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(APP_SETTINGS_KEY)
    if (raw) {
      const saved = JSON.parse(raw) as Partial<AppSettings>
      return {
        ...DEFAULT_APP_SETTINGS,
        ...saved,
        // 老数据 / 非法值回退到翻译，避免顶栏主按钮失效
        readerAction: normalizeReaderAction(saved),
      }
    }
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_APP_SETTINGS }
}

/** 把可能缺失 / 非法的 readerAction 归一化，避免旧状态或旧缓存导致按钮失效 */
function normalizeReaderAction(s: Partial<AppSettings>): ReaderAction {
  return s.readerAction === 'screenshot' ? 'screenshot' : 'translate'
}

/** PC 剪贴板失败时给用户看的具体原因 */
function clipboardFailureText(res: ClipboardCopyResult): string {
  switch (res.reason) {
    case 'insecure':
      return '剪贴板不可用：请用 localhost 或 HTTPS 打开'
    case 'unsupported':
      return '当前浏览器不支持图片剪贴板'
    case 'denied':
      return '剪贴板权限被拒绝，请点击页面后重试'
    case 'encode':
      return '截图编码失败，请重新框选'
    default:
      return res.errorName ? `截图复制失败（${res.errorName}）` : '截图复制失败，请重试'
  }
}

/** 生成书籍 id：优先 crypto.randomUUID，老 iOS / 非 https 环境走兜底 */
function makeComicId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function loadProvider(): ProviderKey {
  try {
    const raw = localStorage.getItem(STORAGE_PROVIDER_KEY)
    if (raw && (raw as ProviderKey) in PROVIDERS) return raw as ProviderKey
  } catch {
    /* ignore */
  }
  return 'qwen'
}

function loadConfigs(): ConfigMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const saved = JSON.parse(raw) as Partial<ConfigMap>
      const out = createDefaultConfigs()
      for (const key of Object.keys(out) as ProviderKey[]) {
        const v = saved[key]
        if (v && typeof v === 'object') {
          out[key] = {
            baseUrl: typeof v.baseUrl === 'string' ? v.baseUrl : out[key].baseUrl,
            apiKey: typeof v.apiKey === 'string' ? v.apiKey : '',
            model: typeof v.model === 'string' ? v.model : '',
            thinking: (PROVIDER_THINKING[key] as ThinkingStrength[]).includes(v.thinking as ThinkingStrength)
              ? (v.thinking as ThinkingStrength)
              : out[key].thinking,
          }
        }
      }
      return out
    }
  } catch {
    /* ignore */
  }
  return createDefaultConfigs()
}

/** toast 退场动画时长，与 styles.css 的 toast-out 保持一致 */
const TOAST_EXIT_MS = 220

/** iOS 边缘右滑返回（interactive pop）手势参数 */
const POP_EDGE_PX = 24
const POP_START_PX = 12
const POP_TAP_PX = 10
const POP_COMPLETE_PROGRESS = 0.35
const POP_COMPLETE_VELOCITY = 0.5

type PopGesture = {
  pointerId: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  lastT: number
  vx: number
  sampled: boolean
  phase: 'candidate' | 'pop' | 'abandoned'
}

/** 系统开启「减少动态效果」时跳过退场动画，直接卸载 toast */
function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export default function App() {
  const [pages, setPages] = useState<string[]>([])
  const [pageIndex, setPageIndex] = useState(0)
  /** 当前框选模式：null=未框选 / translate=识图翻译 / screenshot=截图 */
  const [selectionMode, setSelectionMode] = useState<SelectionMode>(null)
  /** 两步流程进行状态：idle=无 / recognizing=识别中 / translating=翻译中 */
  const [phase, setPhase] = useState<'idle' | 'recognizing' | 'translating'>('idle')
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)
  // toast 退场动画期间置 true，动画结束后再卸载
  const [importErrorLeaving, setImportErrorLeaving] = useState(false)
  const [shelf, setShelf] = useState<CachedComic[]>([])
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [result, setResult] = useState<LocalTranslateResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** 截图结果提示（已复制 / 失败等），2 秒后自动消失 */
  const [screenshotNotice, setScreenshotNotice] = useState<{
    text: string
    tone: 'success' | 'error'
  } | null>(null)
  const [screenshotNoticeLeaving, setScreenshotNoticeLeaving] = useState(false)
  /** iOS 分享不可用 / PC 复制失败时的预览层 */
  const [shotPreview, setShotPreview] = useState<{
    url: string
    /** album=iOS 保存到相册；copy=PC 右键复制 / 重试 */
    mode: 'album' | 'copy'
  } | null>(null)
  /** PC 复制失败后「重试复制」复用同一张 canvas */
  const lastShotCanvasRef = useRef<HTMLCanvasElement | null>(null)
  /** iOS 预览层「保存到相册」复用同一份分享文件 */
  const lastShareImageRef = useRef<ShareImage | null>(null)
  const [configs, setConfigs] = useState<ConfigMap>(loadConfigs)
  const [provider, setProvider] = useState<ProviderKey>(loadProvider)
  const [appSettings, setAppSettings] = useState<AppSettings>(loadAppSettings)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsMounted, setSettingsMounted] = useState(false)
  const [settingsIn, setSettingsIn] = useState(false)
  // 阅读层 mount / 展开状态（iOS 风格 push/pop 动画）
  const [readerMounted, setReaderMounted] = useState(false)
  const [readerIn, setReaderIn] = useState(false)
  // 打开新漫画/新图片时递增，用于触发阅读层缩放等临时状态重置
  const [readerNonce, setReaderNonce] = useState(0)
  const archiveInputRef = useRef<HTMLInputElement>(null)
  // 当前翻译请求的 AbortController，用于“取消翻译”
  const translateAbortRef = useRef<AbortController | null>(null)
  // 相邻页预加载记录：按 pages 数组身份隔离，避免切书/关书后记录累积
  const preloadedPagesRef = useRef<{ pages: string[]; urls: Set<string> }>({
    pages: [],
    urls: new Set(),
  })
  // 截图结果提示定时器 / 退场定时器
  const screenshotNoticeTimerRef = useRef<number | undefined>(undefined)
  const screenshotNoticeExitTimerRef = useRef<number | undefined>(undefined)
  // 导入错误当前文本镜像（同步写入，供退场逻辑判断是否真的有 toast 在显示）
  const importErrorRef = useRef<string | null>(null)
  const importErrorExitTimerRef = useRef<number | undefined>(undefined)
  // iOS 边缘右滑返回（interactive pop）：三层 DOM 引用与手势状态
  const shelfLayerRef = useRef<HTMLDivElement | null>(null)
  const readerLayerRef = useRef<HTMLDivElement | null>(null)
  const readerShadeRef = useRef<HTMLDivElement | null>(null)
  const popGestureRef = useRef<PopGesture | null>(null)
  // 被手势接管的 pointerdown 会阻止 MangaViewer 处理，但原生 click 仍可能派发，需吞掉一次/整次尾随 click
  const suppressClickRef = useRef(false)

  /** 显示 / 清除导入错误：清除时先播退场动画再卸载；新错误直接替换并取消退场 */
  const showImportError = useCallback((message: string | null) => {
    window.clearTimeout(importErrorExitTimerRef.current)
    importErrorExitTimerRef.current = undefined
    if (message == null) {
      if (importErrorRef.current == null) {
        setImportErrorLeaving(false)
        return
      }
      if (prefersReducedMotion()) {
        importErrorRef.current = null
        setImportError(null)
        setImportErrorLeaving(false)
        return
      }
      setImportErrorLeaving(true)
      importErrorExitTimerRef.current = window.setTimeout(() => {
        importErrorExitTimerRef.current = undefined
        importErrorRef.current = null
        setImportError(null)
        setImportErrorLeaving(false)
      }, TOAST_EXIT_MS)
      return
    }
    importErrorRef.current = message
    setImportError(message)
    setImportErrorLeaving(false)
  }, [])

  const showScreenshotNotice = useCallback(
    (text: string, tone: 'success' | 'error' = 'success') => {
      // 新提示到来：取消旧的自动消失与退场定时器，避免误删新提示
      window.clearTimeout(screenshotNoticeTimerRef.current)
      window.clearTimeout(screenshotNoticeExitTimerRef.current)
      screenshotNoticeTimerRef.current = undefined
      screenshotNoticeExitTimerRef.current = undefined
      setScreenshotNoticeLeaving(false)
      setScreenshotNotice({ text, tone })
      screenshotNoticeTimerRef.current = window.setTimeout(() => {
        screenshotNoticeTimerRef.current = undefined
        if (prefersReducedMotion()) {
          setScreenshotNotice(null)
          setScreenshotNoticeLeaving(false)
          return
        }
        setScreenshotNoticeLeaving(true)
        screenshotNoticeExitTimerRef.current = window.setTimeout(() => {
          screenshotNoticeExitTimerRef.current = undefined
          setScreenshotNotice(null)
          setScreenshotNoticeLeaving(false)
        }, TOAST_EXIT_MS)
      }, 2200)
    },
    [],
  )

  useEffect(() => {
    return () => {
      window.clearTimeout(screenshotNoticeTimerRef.current)
      window.clearTimeout(screenshotNoticeExitTimerRef.current)
      window.clearTimeout(importErrorExitTimerRef.current)
    }
  }, [])

  // 进度写库防抖：翻页只更新内存书架，停止翻页后再写 IndexedDB。
  // 避免连续翻页时反复重写整包 ArrayBuffer，把翻页动画卡掉。
  const progressTimerRef = useRef<number | undefined>(undefined)
  const pendingProgressRef = useRef<{
    comic: CachedComic
    pageIndex: number
    totalPages: number
  } | null>(null)

  const writeProgress = useCallback(() => {
    const pending = pendingProgressRef.current
    pendingProgressRef.current = null
    if (!pending) return
    void saveComic({
      ...pending.comic,
      pageIndex: pending.pageIndex,
      totalPages: pending.totalPages,
    }).catch(() => {
      /* 忽略写库失败 */
    })
  }, [])

  const flushProgress = useCallback(
    (immediate = false) => {
      window.clearTimeout(progressTimerRef.current)
      if (!pendingProgressRef.current) return
      // 动画/交互期间不抢主线程，空闲时再写；返回书架或页面隐藏时立即写
      if (!immediate && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(writeProgress, { timeout: 1500 })
      } else {
        writeProgress()
      }
    },
    [writeProgress],
  )

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(configs))
  }, [configs])

  useEffect(() => {
    localStorage.setItem(STORAGE_PROVIDER_KEY, provider)
  }, [provider])

  useEffect(() => {
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings))
  }, [appSettings])

  // 启动时读取书架缓存
  useEffect(() => {
    let alive = true
    void loadShelf()
      .then((list) => {
        if (alive) setShelf(list)
      })
      .catch(() => {
        /* 忽略缓存读取失败 */
      })
    return () => {
      alive = false
    }
  }, [])

  /** 打开阅读层：设好页面后挂载并触发 slide-in（双 rAF 与设置页动画同款） */
  const openReader = useCallback(
    (urls: string[], id: string | null, idx: number) => {
      // 切书前先把上一本的进度落库
      flushProgress(true)
      setPages(urls)
      setPageIndex(idx)
      setCurrentId(id)
      setResult(null)
      setError(null)
      setSelectionMode(null)
      setShotPreview(null)
      lastShotCanvasRef.current = null
      lastShareImageRef.current = null
      showImportError(null)
      setReaderNonce((n) => n + 1)
      setReaderMounted(true)
      requestAnimationFrame(() => {
        requestAnimationFrame(() => setReaderIn(true))
      })
    },
    [flushProgress, showImportError],
  )

  const handleImport = useCallback(
    async (file: File) => {
      showImportError(null)
      setImporting(true)
      try {
        const urls = await importManga(file)
        if (!urls.length) throw new Error('没有可导入的页面')
        // 存进书架：文件名 + 原始数据 + 阅读进度 + 首页封面缩略图
        const data = await file.arrayBuffer()
        const cover = urls[0] ? await generateCover(urls[0]).catch(() => '') : ''
        const comic: CachedComic = {
          id: makeComicId(),
          name: file.name,
          data,
          pageIndex: 0,
          totalPages: urls.length,
          cover,
        }
        setShelf((prev) => {
          const next = [comic, ...prev]
          void saveOrder(next.map((c) => c.id)).catch(() => {})
          return next
        })
        void saveComic(comic).catch(() => {})
        openReader(urls, comic.id, 0)
      } catch (e) {
        showImportError(e instanceof Error ? e.message : String(e))
      } finally {
        setImporting(false)
      }
    },
    [openReader, showImportError],
  )

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      const files = Array.from(e.dataTransfer.files)
      if (!files.length) return
      const arch = files.find((f) => isPdf(f.name) || isZip(f.name) || isRar(f.name))
      if (arch) {
        void handleImport(arch)
        return
      }
      const imgs = files.filter((f) => f.type.startsWith('image/'))
      if (imgs.length) openReader(imgs.map((f) => URL.createObjectURL(f)), null, 0)
    },
    [handleImport, openReader],
  )

  // 顶栏主按钮：按设置进入识图翻译或截图框选
  const readerAction = normalizeReaderAction(appSettings)
  const handleStartAction = useCallback(() => {
    if (!pages.length || phase !== 'idle') return
    setResult(null)
    setError(null)
    setSelectionMode(readerAction)
  }, [pages.length, phase, readerAction])

  const handleCancel = useCallback(() => setSelectionMode(null), [])

  // 顶栏主按钮设置「即时生效」：不等保存，避免移动端点返回后设置仍没应用
  const handleReaderActionChange = useCallback((action: ReaderAction) => {
    setAppSettings((s) => ({ ...s, readerAction: action }))
    setSelectionMode(null)
  }, [])

  // 截图完成：PC 写剪贴板；iOS 调系统分享面板存相册；失败下载 / 预览
  const handleScreenshotCrop = useCallback(
    (canvas: HTMLCanvasElement) => {
      setSelectionMode(null)
      setShotPreview(null)
      lastShotCanvasRef.current = canvas
      lastShareImageRef.current = null
      const name = makeScreenshotName(pageIndex + 1)
      if (screenshotSink() === 'album') {
        const image = makeShareImage(canvas, name)
        if (!image) {
          downloadCanvas(canvas, name)
          showScreenshotNotice('无法生成分享图片，已下载截图')
          return
        }
        lastShareImageRef.current = image
        void shareImage(image).then((res) => {
          if (res === 'unsupported' || res === 'failed') {
            // 非 HTTPS / 浏览器不支持分享：展示预览，长按图片或点按钮保存到相册
            setShotPreview({ url: image.dataUrl, mode: 'album' })
          } else {
            // shared / canceled：不需要保留分享文件
            lastShareImageRef.current = null
          }
        })
        return
      }
      void copyCanvasToClipboard(canvas).then((res) => {
        if (res.ok) {
          showScreenshotNotice('截图已复制到剪贴板')
          return
        }
        // PC 端只复制，不自动下载；失败时给出具体原因 + 预览（右键复制 / 重试）
        showScreenshotNotice(clipboardFailureText(res), 'error')
        try {
          setShotPreview({
            url: canvas.toDataURL('image/png'),
            mode: 'copy',
          })
        } catch {
          /* 预览生成失败时只保留错误提示 */
        }
      })
    },
    [pageIndex, showScreenshotNotice],
  )

  const closeShotPreview = useCallback(() => {
    setShotPreview(null)
    lastShotCanvasRef.current = null
    lastShareImageRef.current = null
  }, [])

  // PC 复制失败后重试：这次由按钮点击直接触发，用户手势更完整
  const retryScreenshotCopy = useCallback(() => {
    const canvas = lastShotCanvasRef.current
    if (!canvas) {
      showScreenshotNotice('没有可重试的截图', 'error')
      return
    }
    void copyCanvasToClipboard(canvas).then((res) => {
      if (res.ok) {
        closeShotPreview()
        showScreenshotNotice('截图已复制到剪贴板')
      } else {
        showScreenshotNotice(clipboardFailureText(res), 'error')
      }
    })
  }, [closeShotPreview, showScreenshotNotice])

  // iOS 预览层「保存到相册」：用按钮点击的新手势重新调分享面板
  const savePreviewToAlbum = useCallback(() => {
    const image = lastShareImageRef.current
    if (!image) {
      showScreenshotNotice('没有可保存的截图', 'error')
      return
    }
    void shareImage(image).then((res) => {
      if (res === 'shared') {
        closeShotPreview()
      } else if (res === 'unsupported' || res === 'failed') {
        showScreenshotNotice('无法打开分享面板，请长按图片选择「存储图像」', 'error')
      }
      // canceled：用户取消分享，保留预览层
    })
  }, [closeShotPreview, showScreenshotNotice])

  const handleDismiss = useCallback(() => setResult(null), [])
  const handleErrorDismiss = useCallback(() => setError(null), [])

  // 相邻页预加载：阅读层打开时预热当前页 ±1、±2，只读引用 blob URL，不创建/撤销
  useEffect(() => {
    const store = preloadedPagesRef.current
    if (store.pages !== pages) {
      store.pages = pages
      store.urls.clear()
    }
    if (!readerIn || pages.length === 0) {
      store.urls.clear()
      return
    }
    // 优先 ±1 再 ±2，当前页已有 <img> 加载，跳过
    for (const offset of [1, -1, 2, -2]) {
      const idx = pageIndex + offset
      if (idx < 0 || idx >= pages.length) continue
      const src = pages[idx]
      if (!src || store.urls.has(src)) continue
      store.urls.add(src)
      const img = new Image()
      img.src = src
      void img.decode().catch(() => {
        /* 预热失败静默（blob 可能已 revoke） */
      })
    }
  }, [pages, pageIndex, readerIn])

  // 翻页时只更新内存书架；进度写库防抖 800ms，避免连续翻页重写整包数据
  useEffect(() => {
    if (!currentId || !pages.length) return
    setShelf((prev) =>
      prev.map((c) => (c.id === currentId ? { ...c, pageIndex, totalPages: pages.length } : c)),
    )
    const target = shelf.find((c) => c.id === currentId)
    if (!target) return
    pendingProgressRef.current = {
      comic: target,
      pageIndex,
      totalPages: pages.length,
    }
    window.clearTimeout(progressTimerRef.current)
    progressTimerRef.current = window.setTimeout(() => flushProgress(), 800)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId, pageIndex, pages.length])

  // 切后台 / 关闭页面前尽量把进度落库
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushProgress(true)
    }
    document.addEventListener('visibilitychange', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.clearTimeout(progressTimerRef.current)
    }
  }, [flushProgress])

  // 从书架继续阅读：重建文件 → 重新解压/渲染 → 跳到上次页码
  const handleContinue = useCallback(
    async (comic: CachedComic) => {
      setImporting(true)
      showImportError(null)
      try {
        const file = new File([comic.data], comic.name, { type: 'application/octet-stream' })
        const urls = await importManga(file)
        if (!urls.length) throw new Error('没有可导入的页面')
        const idx = Math.min(Math.max(0, comic.pageIndex), urls.length - 1)
        const updated: CachedComic = { ...comic, pageIndex: idx, totalPages: urls.length }
        setShelf((prev) => prev.map((c) => (c.id === comic.id ? updated : c)))
        void saveComic(updated).catch(() => {})
        openReader(urls, comic.id, idx)
      } catch (e) {
        showImportError(e instanceof Error ? e.message : String(e))
      } finally {
        setImporting(false)
      }
    },
    [openReader, showImportError],
  )

  // 从书架删除一本
  const handleDelete = useCallback(
    (id: string) => {
      // 删除时丢弃还没写出的进度，避免把已删漫画又写回去
      if (pendingProgressRef.current?.comic.id === id) {
        window.clearTimeout(progressTimerRef.current)
        pendingProgressRef.current = null
      }
      setShelf((prev) => {
        const next = prev.filter((c) => c.id !== id)
        void saveOrder(next.map((c) => c.id)).catch(() => {})
        return next
      })
      void deleteComic(id).catch(() => {})
      if (currentId === id) setCurrentId(null)
    },
    [currentId],
  )

  // 返回书架：先把进度落库，再触发收回动画；动画结束（handleReaderTransitionEnd）后清空状态
  const handleBack = useCallback(() => {
    flushProgress(true)
    setReaderIn(false)
  }, [flushProgress])
  const prev = useCallback(() => {
    setSelectionMode(null)
    setPageIndex((i) => Math.max(0, i - 1))
  }, [])
  const next = useCallback(() => {
    setSelectionMode(null)
    setPageIndex((i) => Math.min(pages.length - 1, i + 1))
  }, [pages.length])
  // 进度条跳页：与 prev / next 一致，跳页同时退出框选模式
  const handleProgressJump = useCallback((i: number) => {
    setSelectionMode(null)
    setPageIndex(i)
  }, [])

  // 键盘翻页：仅阅读层打开且无框选 / 设置弹窗 / 设置页时生效
  useEffect(() => {
    if (!readerIn || selectionMode || settingsOpen || settingsIn || settingsMounted) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return
      const target = e.target instanceof HTMLElement ? e.target : null
      if (target) {
        const tag = target.tagName
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable
        ) {
          return
        }
      }
      const canPrev = pageIndex > 0
      const canNext = pageIndex < pages.length - 1
      switch (e.key) {
        case 'ArrowRight':
        case 'PageDown':
          e.preventDefault()
          if (canNext) next()
          break
        case 'ArrowLeft':
        case 'PageUp':
          e.preventDefault()
          if (canPrev) prev()
          break
        case ' ':
        case 'Spacebar':
          e.preventDefault()
          if (e.shiftKey) {
            if (canPrev) prev()
          } else if (canNext) {
            next()
          }
          break
        default:
          break
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    readerIn,
    selectionMode,
    settingsOpen,
    settingsIn,
    settingsMounted,
    pageIndex,
    pages.length,
    prev,
    next,
  ])

  // 设置保存：同时同步配置表和当前供应商
  const handleSaveSettings = useCallback((map: ConfigMap, p: ProviderKey) => {
    setConfigs(map)
    setProvider(p)
  }, [])

  const handleSaveAppSettings = useCallback((s: AppSettings) => {
    setAppSettings(s)
  }, [])

  // 移动端用设置页（iOS 风格 push 动画），桌面端用弹窗
  const openSettings = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth <= 640) {
      setSettingsMounted(true)
      // 双 rAF：确保初始 translateX(100%) 渲染后再加“打开”类，才能触发过渡动画
      requestAnimationFrame(() => {
        requestAnimationFrame(() => setSettingsIn(true))
      })
    } else {
      setSettingsOpen(true)
    }
  }, [])

  const closeSettings = useCallback(() => setSettingsIn(false), [])

  // 返回动画结束后再卸载设置页，避免页面瞬间消失
  const handleSettingsTransitionEnd = useCallback(
    (e: React.TransitionEvent<HTMLDivElement>) => {
      if (e.propertyName === 'transform' && !settingsIn) {
        setSettingsMounted(false)
      }
    },
    [settingsIn],
  )

  // 阅读层收回动画结束后再卸载并清空，避免页面瞬间消失
  const unmountReader = useCallback(() => {
    for (const url of pages) {
      try {
        URL.revokeObjectURL(url)
      } catch {
        /* ignore */
      }
    }
    setPages([])
    setPageIndex(0)
    setCurrentId(null)
    setResult(null)
    setError(null)
    setPhase('idle')
    setSelectionMode(null)
    showImportError(null)
    setReaderMounted(false)
  }, [pages, showImportError])

  const handleReaderTransitionEnd = useCallback(
    (e: React.TransitionEvent<HTMLDivElement>) => {
      if (e.propertyName === 'transform' && !readerIn) {
        unmountReader()
      }
    },
    [readerIn, unmountReader],
  )

  // ---------- iOS 边缘右滑返回（interactive pop） ----------
  /** 恢复三层由样式表 / 类名控制的 transition（清掉跟手阶段的 inline transition:none） */
  const restorePopTransitions = useCallback(() => {
    const reader = readerLayerRef.current
    const shelf = shelfLayerRef.current
    const shade = readerShadeRef.current
    if (reader) reader.style.transition = ''
    if (shelf) shelf.style.transition = ''
    if (shade) shade.style.transition = ''
  }, [])

  /** 清掉跟手阶段写入的 inline transform / opacity，让 CSS 类与样式表接管目标值 */
  const clearPopValues = useCallback(() => {
    const reader = readerLayerRef.current
    const shelf = shelfLayerRef.current
    const shade = readerShadeRef.current
    if (reader) reader.style.transform = ''
    if (shelf) shelf.style.transform = ''
    if (shade) shade.style.opacity = ''
  }, [])

  /** 每帧跟手：直接写三层 DOM（禁 transition），阅读层跟手、书架回弹进场、遮罩渐隐 */
  const applyPopFrame = useCallback((dx: number) => {
    const reader = readerLayerRef.current
    const shelf = shelfLayerRef.current
    const shade = readerShadeRef.current
    if (!reader || !shelf || !shade) return
    const width = reader.clientWidth || window.innerWidth || 1
    const progress = Math.max(0, Math.min(1, dx / width))
    reader.style.transition = 'none'
    shelf.style.transition = 'none'
    shade.style.transition = 'none'
    reader.style.transform = `translateX(${Math.max(0, Math.min(dx, width))}px)`
    shelf.style.transform = `translateX(${(-28 + progress * 28).toFixed(3)}%)`
    shade.style.opacity = String(1 - progress)
  }, [])

  /**
   * 取消跟手：恢复 transition 并清掉内联值，让现有类（reader-layer-open / nav-layer-back / reader-shade-show）
   * 通过 CSS transition 从当前视觉位置平滑回弹。reduced-motion 下直接复位无动画。
   */
  const resetPopStyles = useCallback(
    (animated: boolean) => {
      restorePopTransitions()
      if (animated && !prefersReducedMotion()) {
        // 先让 after-change 的过渡属性生效并强制一次样式计算，再改目标值，确保 transition 触发
        if (readerLayerRef.current) void readerLayerRef.current.offsetWidth
      }
      clearPopValues()
    },
    [restorePopTransitions, clearPopValues],
  )

  /**
   * 松手结算（已激活 pop）：
   * - progress > 0.35 或右滑速度 > 0.5px/ms → 完成返回：先保留内联值并开放 transition，
   *   同步提交 readerIn=false / 类名变化，随即清掉内联值，
   *   让 CSS transition 从当前视觉位置平滑滑到 100%（书架 / 遮罩同理复原）；
   * - 否则取消：回弹到打开状态。
   */
  const finishPopGesture = useCallback(
    (dx: number, vx: number) => {
      applyPopFrame(dx)
      const width = readerLayerRef.current?.clientWidth || window.innerWidth || 1
      const progress = Math.max(0, Math.min(1, dx / width))
      const complete = progress > POP_COMPLETE_PROGRESS || vx > POP_COMPLETE_VELOCITY

      if (!complete) {
        resetPopStyles(true)
        return
      }

      if (prefersReducedMotion()) {
        // 减少动态效果：无过渡直接切换并卸载（无 transitionend 可依赖）
        restorePopTransitions()
        clearPopValues()
        flushSync(() => {
          handleBack()
          unmountReader()
        })
        return
      }

      // 先开放 CSS transition 并保留内联值（视觉保持在松手位置）；强制一次样式计算记录起点
      restorePopTransitions()
      if (readerLayerRef.current) void readerLayerRef.current.offsetWidth
      // 同步提交 readerIn=false / 类名变化；此时内联 transform/opacity 仍覆盖类，画面不跳变
      flushSync(() => handleBack())
      // 随即清掉内联值：由 CSS transition 从松手位置平滑过渡到类目标值（100% / 书架复位 / 遮罩 0）
      clearPopValues()
    },
    [applyPopFrame, clearPopValues, handleBack, resetPopStyles, restorePopTransitions, unmountReader],
  )

  // 边缘手势的 window 级跟踪：只有 capture 阶段成功接管的 pointerdown 才会产生 popGestureRef
  useEffect(() => {
    const releaseCapture = (pointerId: number) => {
      const el = readerLayerRef.current
      if (!el) return
      try {
        if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId)
      } catch {
        /* ignore */
      }
    }

    const onPointerMove = (e: PointerEvent) => {
      const g = popGestureRef.current
      if (!g || e.pointerId !== g.pointerId) return

      const dt = e.timeStamp - g.lastT
      if (dt > 0) {
        const inst = (e.clientX - g.lastX) / dt
        // 首次采样直接采用瞬时速度，避免 EMA 从 0 起步吃掉快速轻扫
        g.vx = g.sampled ? g.vx * 0.7 + inst * 0.3 : inst
        g.sampled = true
        g.lastX = e.clientX
        g.lastY = e.clientY
        g.lastT = e.timeStamp
      }

      if (g.phase !== 'candidate') {
        if (g.phase === 'pop') applyPopFrame(e.clientX - g.startX)
        return
      }

      const dx = e.clientX - g.startX
      const dy = e.clientY - g.startY
      // 明显垂直滑动：放弃候选，不翻页也不返回
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > POP_START_PX) {
        g.phase = 'abandoned'
        return
      }
      // 水平右滑确认 → 激活 interactive pop
      if (dx > POP_START_PX && dx > Math.abs(dy) * 1.5) {
        g.phase = 'pop'
        applyPopFrame(dx)
      }
    }

    const onPointerUp = (e: PointerEvent) => {
      const g = popGestureRef.current
      if (!g || e.pointerId !== g.pointerId) return
      popGestureRef.current = null
      releaseCapture(e.pointerId)
      suppressClickRef.current = true

      const dx = e.clientX - g.startX
      const dy = e.clientY - g.startY
      // 松手前停顿太久则速度归零，避免「拖完停住再松手」被当成快速轻扫
      const vx = e.timeStamp - g.lastT <= 120 ? g.vx : 0

      if (g.phase === 'candidate') {
        // 轻点（总位移 < 10px）：模拟左热区点击翻上一页（尾随原生 click 由 suppress 拦截）
        if (Math.hypot(dx, dy) < POP_TAP_PX) prev()
        return
      }
      if (g.phase === 'abandoned') return

      finishPopGesture(dx, vx)
    }

    const onPointerCancel = (e: PointerEvent) => {
      const g = popGestureRef.current
      if (!g || e.pointerId !== g.pointerId) return
      popGestureRef.current = null
      releaseCapture(e.pointerId)
      // pointercancel 按取消处理：若已跟手则回弹
      if (g.phase === 'pop') resetPopStyles(true)
    }

    const onWindowBlur = () => {
      const g = popGestureRef.current
      if (!g) return
      popGestureRef.current = null
      releaseCapture(g.pointerId)
      if (g.phase === 'pop') resetPopStyles(true)
    }

    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('pointercancel', onPointerCancel, true)
    window.addEventListener('blur', onWindowBlur)
    return () => {
      window.removeEventListener('pointermove', onPointerMove, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      window.removeEventListener('pointercancel', onPointerCancel, true)
      window.removeEventListener('blur', onWindowBlur)
    }
  }, [applyPopFrame, finishPopGesture, prev, resetPopStyles])

  // 手势进行中若状态变化（返回被外部触发 / 翻页 / 打开设置页等），兜底放弃手势并复位内联样式
  useEffect(() => {
    const g = popGestureRef.current
    if (!g) return
    if (
      !readerIn ||
      selectionMode ||
      settingsOpen ||
      settingsIn ||
      settingsMounted ||
      g.phase === 'candidate'
    ) {
      if (g.phase === 'pop') {
        resetPopStyles(true)
        if (!readerIn && prefersReducedMotion()) unmountReader()
      }
      g.phase = 'abandoned'
    }
  }, [
    readerIn,
    selectionMode,
    settingsOpen,
    settingsIn,
    settingsMounted,
    pageIndex,
    resetPopStyles,
    unmountReader,
  ])

  // capture 阶段接管阅读层左边缘 pointerdown，避免与 MangaViewer 的 stage 手势冲突
  const handleReaderPointerDownCapture = (e: React.PointerEvent<HTMLDivElement>) => {
    // 任何新的按下都先清掉上一轮手势遗留的 click 抑制标记
    suppressClickRef.current = false

    const active = popGestureRef.current
    if (active) {
      // 手势进行中又出现新指针（多指）：拦截并放弃当前候选 / 跟手，避免误翻页
      e.stopPropagation()
      suppressClickRef.current = true
      if (active.phase === 'pop') resetPopStyles(true)
      active.phase = 'abandoned'
      return
    }

    if (!readerIn || selectionMode || settingsOpen || settingsIn || settingsMounted) return
    if (e.button !== 0 || e.isPrimary === false) return
    if (e.clientX > POP_EDGE_PX) return

    // 工具栏 / 卡片按钮等交互控件不劫持点击；热区仍作为边缘手势起点接管
    const target = e.target instanceof Element ? e.target : null
    const interactive = target?.closest(
      'button, a, input, select, textarea, [role="button"], [role="slider"]',
    )
    if (interactive && !interactive.closest('.hotzone')) return

    e.stopPropagation()
    suppressClickRef.current = true
    popGestureRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      lastT: e.timeStamp,
      vx: 0,
      sampled: false,
      phase: 'candidate',
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* 某些环境 / 合成事件不支持指针捕获，window 监听仍可兜底 */
    }
  }

  // 被接管手势产生的尾随 click 在 capture 阶段吞掉（避免热区误翻页 / 按钮误触）
  const handleReaderClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    e.preventDefault()
    e.stopPropagation()
  }

  // 最近一次裁剪 + 识别文本，供「重新识图并翻译」「重新翻译」复用
  const lastCropRef = useRef<{
    dataUrl: string
    rect: DisplayRect
    text?: string
    pageKey?: string
  } | null>(null)

  // 两步翻译主流程：框选后先识别（OCR），再翻译（纯文本）
  const doTranslate = useCallback(
    async (
      dataUrl: string,
      rect: DisplayRect,
      forceRefresh: boolean,
      pageKey?: string,
    ) => {
      lastCropRef.current = { dataUrl, rect, pageKey }
      setSelectionMode(null)
      const settings = configs[provider]
      if (!settings.apiKey) {
        setError('请先在设置里填写 API Key')
        return
      }
      if (!settings.model) {
        setError('请先在设置里填写模型名')
        return
      }
      const controller = new AbortController()
      translateAbortRef.current = controller
      setResult(null)
      setError(null)
      try {
        // 第一步：识别（OCR），发图只取日文原文
        setPhase('recognizing')
        const ocr = await ocrImage(
          provider,
          settings,
          dataUrl,
          controller.signal,
          forceRefresh,
          pageKey,
        )
        const text = String(ocr.text ?? '').trim()
        if (!text) {
          setError('未识别到文字，请重新框选')
          return
        }
        lastCropRef.current = { dataUrl, rect, text }
        // 第二步：翻译（纯文本，不再发图）
        setPhase('translating')
        const tr = await translateText(
          provider,
          settings,
          text,
          appSettings.mode,
          controller.signal,
          forceRefresh,
        )
        setResult({
          text,
          translated: tr.translated,
          grammar: tr.grammar,
          words: tr.words,
          rect,
          ocrPromptTokens: ocr.promptTokens,
          ocrCompletionTokens: ocr.completionTokens,
          translatePromptTokens: tr.promptTokens,
          translateCompletionTokens: tr.completionTokens,
        })
      } catch (e) {
        // 用户主动取消翻译：不弹错误
        if (!controller.signal.aborted) {
          setError(e instanceof Error ? e.message : String(e))
        }
      } finally {
        if (translateAbortRef.current === controller) translateAbortRef.current = null
        setPhase('idle')
      }
    },
    [configs, provider, appSettings.mode],
  )

  const handleCrop = useCallback(
    async (dataUrl: string, rect: DisplayRect, pageKey?: string) => {
      await doTranslate(dataUrl, rect, false, pageKey)
    },
    [doTranslate],
  )

  // 重新识图并翻译：重新识别（重发图）+ 重新翻译，两步都跳过缓存
  const handleRetranslateFull = useCallback(() => {
    const last = lastCropRef.current
    if (last) void doTranslate(last.dataUrl, last.rect, true, last.pageKey)
  }, [doTranslate])

  // 重新翻译：仅用当前识别文本重新翻译（跳过翻译缓存），不重新识图
  const handleRetranslateText = useCallback(() => {
    const last = lastCropRef.current
    const text = last?.text
    if (!text) {
      // 无识别文本兜底：走完整重跑
      handleRetranslateFull()
      return
    }
    const settings = configs[provider]
    if (!settings.apiKey) {
      setError('请先在设置里填写 API Key')
      return
    }
    if (!settings.model) {
      setError('请先在设置里填写模型名')
      return
    }
    const controller = new AbortController()
    translateAbortRef.current = controller
    setResult(null)
    setError(null)
    setPhase('translating')
    void translateText(provider, settings, text, appSettings.mode, controller.signal, true)
      .then((tr) => {
        setResult({
          text,
          translated: tr.translated,
          grammar: tr.grammar,
          words: tr.words,
          rect: last.rect,
          translatePromptTokens: tr.promptTokens,
          translateCompletionTokens: tr.completionTokens,
        })
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError(e instanceof Error ? e.message : String(e))
        }
      })
      .finally(() => {
        if (translateAbortRef.current === controller) translateAbortRef.current = null
        setPhase('idle')
      })
  }, [configs, provider, appSettings.mode, handleRetranslateFull])

  // 取消翻译：中断进行中的请求
  const handleCancelTranslate = useCallback(() => {
    translateAbortRef.current?.abort()
    translateAbortRef.current = null
    setPhase('idle')
    setSelectionMode(null)
  }, [])

  const current = pages[pageIndex]
  // iOS 预览层是否还能调起分享面板（HTTP / 老浏览器不可用）
  const canSaveToAlbum =
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function'

  return (
    <div
      className="app"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
    >
      {/* 导入失败才提示，导入中不再打扰（点击漫画进入时静默解压） */}
      {importError && (
        <div
          className={`toast toast-error ${importErrorLeaving ? 'toast-leaving' : ''}`}
        >
          {importError}
        </div>
      )}
      {screenshotNotice && (
        <div
          className={`toast ${
            screenshotNotice.tone === 'error' ? 'toast-error' : 'toast-success'
          } ${screenshotNoticeLeaving ? 'toast-leaving' : ''}`}
        >
          {screenshotNotice.text}
        </div>
      )}

      {/* ===== 基础层：书架 ===== */}
      <div
        ref={shelfLayerRef}
        className={`nav-layer ${readerIn || settingsIn ? 'nav-layer-back' : ''}`}
      >
        {/* 阅读层推出时压暗书架层 */}
        <div
          ref={readerShadeRef}
          className={`reader-shade ${readerIn ? 'reader-shade-show' : ''}`}
        />

        <Toolbar
          hasPages={false}
          pageIndex={0}
          totalPages={0}
          action={readerAction}
          selectionMode={null}
          phase={'idle'}
          onStartAction={handleStartAction}
          onPrev={prev}
          onNext={next}
          onJumpTo={setPageIndex}
          onBack={handleBack}
          onCancelSelection={handleCancel}
          onOpenSettings={openSettings}
        />

        <MangaViewer
          src={undefined}
          pageIndex={0}
          resetToken={0}
          selectionMode={null}
          phase={'idle'}
          result={null}
          error={null}
          shelf={shelf}
          continuing={importing}
          doubleTapZoom={appSettings.doubleTapZoom}
          doubleTapRatio={appSettings.doubleTapRatio}
          onContinue={handleContinue}
          onDelete={handleDelete}
          onCrop={handleCrop}
          onScreenshot={handleScreenshotCrop}
          onDismiss={handleDismiss}
          onErrorDismiss={handleErrorDismiss}
          onRetranslateFull={handleRetranslateFull}
          onRetranslateText={handleRetranslateText}
          onCancelTranslate={handleCancelTranslate}
          onEmptyImport={() => archiveInputRef.current?.click()}
          onPrev={prev}
          onNext={next}
          hasPrev={false}
          hasNext={false}
        />

        <input
          ref={archiveInputRef}
          type="file"
          accept=".zip,.cbz,.rar,.cbr,.pdf"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void handleImport(f)
            e.target.value = ''
          }}
        />
      </div>

      {/* ===== 阅读层：iOS 风格 push / pop，与设置页动画一致 ===== */}
      {readerMounted && (
        <div
          ref={readerLayerRef}
          className={`reader-layer ${readerIn ? (settingsIn ? 'reader-layer-back' : 'reader-layer-open') : ''}`}
          onTransitionEnd={handleReaderTransitionEnd}
          onPointerDownCapture={handleReaderPointerDownCapture}
          onClickCapture={handleReaderClickCapture}
        >
          <Toolbar
            hasPages={pages.length > 0}
            pageIndex={pageIndex}
            totalPages={pages.length}
            action={readerAction}
            selectionMode={selectionMode}
            phase={phase}
            onStartAction={handleStartAction}
            onPrev={prev}
            onNext={next}
            onJumpTo={setPageIndex}
            onBack={handleBack}
            onCancelSelection={handleCancel}
            onOpenSettings={openSettings}
          />

          <MangaViewer
            src={current}
            prevSrc={pageIndex > 0 ? pages[pageIndex - 1] : undefined}
            nextSrc={pageIndex < pages.length - 1 ? pages[pageIndex + 1] : undefined}
            pageIndex={pageIndex}
            resetToken={readerNonce}
            selectionMode={selectionMode}
            phase={phase}
            result={result}
            error={error}
            shelf={shelf}
            continuing={importing}
            doubleTapZoom={appSettings.doubleTapZoom}
            doubleTapRatio={appSettings.doubleTapRatio}
            onContinue={handleContinue}
            onDelete={handleDelete}
            onCrop={handleCrop}
            onScreenshot={handleScreenshotCrop}
            onDismiss={handleDismiss}
            onErrorDismiss={handleErrorDismiss}
            onRetranslateFull={handleRetranslateFull}
            onRetranslateText={handleRetranslateText}
            onCancelTranslate={handleCancelTranslate}
            onEmptyImport={() => archiveInputRef.current?.click()}
            onPrev={prev}
            onNext={next}
            hasPrev={pageIndex > 0}
            hasNext={pageIndex < pages.length - 1}
          />

          <ReadingProgress
            pageIndex={pageIndex}
            totalPages={pages.length}
            onJump={handleProgressJump}
          />

          {/* 移动端底部翻页导航（桌面端隐藏，桌面用顶栏 nav） */}
          <nav className="nav-bottom">
            <button
              className="icon-btn"
              onClick={prev}
              disabled={!pages.length || pageIndex <= 0}
              title="上一页"
            >
              <ChevronLeftIcon size={22} />
            </button>
            {pages.length > 0 && (
              <PageJump current={pageIndex + 1} total={pages.length} onChange={setPageIndex} />
            )}
            <button
              className="icon-btn"
              onClick={next}
              disabled={!pages.length || pageIndex >= pages.length - 1}
              title="下一页"
            >
              <ChevronRightIcon size={22} />
            </button>
          </nav>
        </div>
      )}

      {/* 设置页遮罩（压暗下方内容） */}
      <div className={`nav-shade ${settingsIn ? 'nav-shade-show' : ''}`} />

      {settingsOpen && (
        <SettingsModal
          configs={configs}
          provider={provider}
          appSettings={appSettings}
          onSave={handleSaveSettings}
          onAppSettingsSave={handleSaveAppSettings}
          onReaderActionChange={handleReaderActionChange}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {settingsMounted && (
        <div
          className={`nav-layer-front ${settingsIn ? 'nav-layer-front-open' : ''}`}
          onTransitionEnd={handleSettingsTransitionEnd}
        >
          <SettingsPage
            configs={configs}
            provider={provider}
            appSettings={appSettings}
            onSave={handleSaveSettings}
            onAppSettingsSave={handleSaveAppSettings}
            onReaderActionChange={handleReaderActionChange}
            onBack={closeSettings}
          />
        </div>
      )}

      {/* 截图预览：iOS 保存到相册；PC 复制失败时右键复制 / 重试（不下载） */}
      {shotPreview && (
        <div className="shot-preview" onClick={closeShotPreview}>
          <div className="shot-preview-card" onClick={(e) => e.stopPropagation()}>
            <div className="shot-preview-head">
              <span className="shot-preview-title">截图预览</span>
              <button className="close-btn" onClick={closeShotPreview}>
                关闭
              </button>
            </div>
            <img src={shotPreview.url} alt="截图预览" />
            <div className="shot-preview-hint">
              {shotPreview.mode === 'album'
                ? canSaveToAlbum
                  ? '点击「保存到相册」，在分享面板选择「存储图像」；也可以长按图片保存'
                  : '当前页面不是 HTTPS，请长按图片选择「存储图像」保存到相册'
                : '自动复制失败，可右键图片选择「复制图片」，或点下方重试'}
            </div>
            {(shotPreview.mode === 'copy' || canSaveToAlbum) && (
              <div className="shot-preview-actions">
                {shotPreview.mode === 'album' ? (
                  <button className="btn primary" onClick={savePreviewToAlbum}>
                    保存到相册
                  </button>
                ) : (
                  <button className="btn primary" onClick={retryScreenshotCopy}>
                    重试复制
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
