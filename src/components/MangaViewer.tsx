import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { BookIcon } from '@primer/octicons-react'
import { cropImageToCanvas, cropImageToDataUrl } from '../lib/crop'
import { blockHashFromImage, buildPageKey } from '../lib/translationCache'
import type { CachedComic } from '../lib/readingCache'
import type { DisplayRect, LocalTranslateResult, SelectionMode, TransPhase } from '../lib/types'
import { screenshotSelectionHint } from '../lib/screenshot'
import TranslationCard from './TranslationCard'

/** 手势阈值与手感参数 */
const HOTZONE_DRAG_PX = 10 // 热区「轻点 vs 滑动」分界（px），超过视为滑动，不再当点击翻页
const SWIPE_LOCK_PX = 8 // 方向锁定所需的最小位移（px）
const SWIPE_COMMIT_RATIO = 0.22 // 未缩放滑动翻页：屏宽占比阈值
const SWIPE_MIN_PX = 24 // 未缩放滑动翻页：最小位移（px）
const SWIPE_MAX_PX = 160 // 宽屏下距离阈值上限（px），避免桌面拖拽过累
const SWIPE_VELOCITY = 0.35 // 快速轻扫速度阈值（px/ms）
const EDGE_TURN_PX = 60 // 缩放态越界翻页最小越界量（屏幕 px）
const OVERDRAG_DAMP = 0.3 // 越界平移阻尼系数（0~1，越小越“硬”）
const ZOOM_INERTIA_DAMP = 0.996 // 缩放态平移惯性：每 ms 速度衰减系数（v *= pow(..., dt)，τ≈250ms，16.7ms≈0.935）
const ZOOM_INERTIA_EDGE_DAMP = 0.985 // 缩放态惯性越界轴额外衰减（每 ms，τ≈67ms，橡皮筋内快速停住）
const ZOOM_INERTIA_STOP_V = 0.02 // 缩放态惯性停止速度阈值（屏幕 px/ms）
const ZOOM_INERTIA_IDLE_MS = 150 // 松手前仍有移动的时间窗口（ms），超过视为已停住不启动惯性
const ZOOM_INERTIA_MAX_DT = 50 // 惯性单帧最大 dt（ms），防止掉帧 / 切后台回来后瞬移
const ZOOM_MIN_SCALE = 1 // 合法缩放区下限（1x，捏合 1:1 跟手）
const ZOOM_MAX_SCALE = 4 // 合法缩放区上限（4x，捏合 1:1 跟手）
const PINCH_RUBBER_DAMP = 0.3 // 捏合越界阻尼系数：超出 [1,4] 的部分按此比例跟随（橡皮筋手感）
const PINCH_ABS_MIN_SCALE = 0.5 // 捏合绝对缩放下限（阻尼后的硬下限，防极端）
const PINCH_ABS_MAX_SCALE = 6 // 捏合绝对缩放上限（阻尼后的硬上限，防极端）
const PINCH_SNAP_RESET_SCALE = 1.15 // 捏合松手吸附阈值：scale ≤ 此值（含轻微放大 / 缩小）回弹到 1x
const TURN_SAFETY_MS = 2000 // 翻页安全兜底：WAAPI finished 未触发时按 turn id 清理

interface MangaViewerProps {
  src?: string
  /** 相邻页 URL（未缩放拖拽跟手的预览页；越界为 undefined） */
  prevSrc?: string
  nextSrc?: string
  /** 当前页码（用于判断翻页方向） */
  pageIndex: number
  /** 每次打开新漫画/拖入新图片时递增，触发缩放等临时状态重置 */
  resetToken: number
  selectionMode: SelectionMode
  phase: TransPhase
  result: LocalTranslateResult | null
  error: string | null
  shelf: CachedComic[]
  continuing: boolean
  doubleTapZoom: boolean
  doubleTapRatio: number
  onContinue: (comic: CachedComic) => void
  onDelete: (id: string) => void
  onCrop: (dataUrl: string, rect: DisplayRect, pageKey?: string) => void
  /** 截图框选完成：把原分辨率 canvas 交给上层复制 / 分享 / 下载 */
  onScreenshot: (canvas: HTMLCanvasElement) => void
  onDismiss: () => void
  onErrorDismiss: () => void
  /** 译文卡片“重新识图并翻译”：重新识别（重发图）+ 重新翻译，跳过缓存 */
  onRetranslateFull: () => void
  /** 译文卡片“重新翻译”：仅用当前识别文本重新翻译，不重新识图 */
  onRetranslateText: () => void
  onCancelTranslate: () => void
  onEmptyImport: () => void
  onPrev: () => void
  onNext: () => void
  /** 是否还有上一页 / 下一页（用于首末页回弹反馈） */
  hasPrev: boolean
  hasNext: boolean
}

export default function MangaViewer({
  src,
  prevSrc,
  nextSrc,
  pageIndex,
  resetToken,
  selectionMode,
  phase,
  result,
  error,
  shelf,
  continuing,
  doubleTapZoom,
  doubleTapRatio,
  onContinue,
  onDelete,
  onCrop,
  onScreenshot,
  onDismiss,
  onErrorDismiss,
  onRetranslateFull,
  onRetranslateText,
  onCancelTranslate,
  onEmptyImport,
  onPrev,
  onNext,
  hasPrev,
  hasNext,
}: MangaViewerProps) {
  const selectionActive = selectionMode !== null
  const [box, setBox] = useState<DisplayRect | null>(null)
  const [zoom, setZoom] = useState<{ scale: number; tx: number; ty: number }>({
    scale: 1,
    tx: 0,
    ty: 0,
  })
  // 手势实时缩放的 ref（声明靠前：渲染阶段冻结旧页缩放状态时要用）
  const zoomRef = useRef(zoom)
  // 双击缩放过渡动画开关（仅双语切换时启用，拖动平移保持即时）
  const [zoomTween, setZoomTween] = useState(false)
  // 越界回弹过渡开关（缩放态松手复位到边界，150ms 轻过渡）
  const [zoomBounce, setZoomBounce] = useState(false)
  // 缩放动画启动首帧标记：手势期间 applyZoomLive 直接改过 DOM，
  // 若动画目标值恰与上次 React 渲染相同，React 会跳过 style 写入，需在布局阶段强制写入以触发过渡
  const zoomAnimKickRef = useRef(false)
  // 翻页动画：turn 记录本轮 id、旧页与方向（1=下一页从右滑入，-1=上一页从左滑入）
  // 每轮用 WAAPI 显式播放，finished 按 id 清理——连续点击打断上一轮也不会漏动画
  // 旧页同时冻结当时的缩放状态：翻页后 src 变化会重置 zoom，旧页动画不会中途跳回 1x
  const [turn, setTurn] = useState<{
    id: number
    from: string
    dir: -1 | 1
    zoom: { scale: number; tx: number; ty: number }
    /** 拖拽跟手提交翻页时的起始位置（缺省按屏外/0 处理） */
    fromOffset?: number
    oldOffset?: number
  } | null>(null)
  const [lastPage, setLastPage] = useState<{ src: string | null; idx: number; token: number }>({
    src: null,
    idx: pageIndex,
    token: resetToken,
  })
  const turnSeqRef = useRef(0)
  const turnTimerRef = useRef<number | undefined>(undefined)
  const oldWrapRef = useRef<HTMLDivElement>(null)
  const newWrapRef = useRef<HTMLDivElement>(null)
  // 拖拽跟手预览页（仅激活 / 结束时 setState；拖动中只写 DOM）
  const [dragPreview, setDragPreview] = useState<{ src: string; dir: -1 | 1 } | null>(null)
  const previewWrapRef = useRef<HTMLDivElement>(null)
  // 拖拽跟手会话：方向、屏宽、当前视觉偏移、是否带预览页
  const dragTurnRef = useRef<{
    dir: -1 | 1
    width: number
    offset: number
    preview: boolean
  } | null>(null)
  // 拖拽提交翻页时暂存起始偏移，供 src 变化后的 turn 动画读取（StrictMode 双渲染不清理）
  const pendingTurnOffsetRef = useRef<{
    dir: -1 | 1
    fromOffset: number
    oldOffset: number
  } | null>(null)
  // 回弹动画批次：取消 / 新拖拽打断时让旧 finished 回调失效
  const dragBounceSeqRef = useRef(0)
  const dragBounceAnimsRef = useRef<Animation[]>([])

  // src 可能为 undefined（书架层），统一归一化为 null，避免比较产生死循环
  const currentSrc = src ?? null

  // 渲染阶段检测 src 变化：先记录旧页再切新页，保证动画从第一帧开始（避免闪一下）
  // 所有屏幕尺寸统一播放推页动画（桌面宽屏此前是直接切页，手感偏“瞬移”）
  if (lastPage.token !== resetToken) {
    // 打开新漫画/新图片：不播翻页动画，直接重置记录
    setLastPage({ src: currentSrc, idx: pageIndex, token: resetToken })
    setTurn(null)
    pendingTurnOffsetRef.current = null
    window.clearTimeout(turnTimerRef.current)
  } else if (currentSrc !== lastPage.src) {
    const prev = lastPage
    setLastPage({ src: currentSrc, idx: pageIndex, token: resetToken })
    if (prev.src && currentSrc) {
      const id = ++turnSeqRef.current
      const dir: -1 | 1 = pageIndex > prev.idx ? 1 : -1
      // 拖拽跟手提交时带上的起始偏移；普通翻页（热区/工具栏/跳页）缺省
      const pending = pendingTurnOffsetRef.current
      const offsets =
        pending && pending.dir === dir
          ? { fromOffset: pending.fromOffset, oldOffset: pending.oldOffset }
          : null
      setTurn({
        id,
        from: prev.src,
        dir,
        zoom: { ...zoomRef.current },
        ...(offsets ?? {}),
      })
      // 安全兜底：正常由 WAAPI finished 清理，这里只防止极端情况下 turn 滞留
      window.clearTimeout(turnTimerRef.current)
      turnTimerRef.current = window.setTimeout(() => {
        setTurn((current) => (current?.id === id ? null : current))
      }, TURN_SAFETY_MS)
    }
  }

  // 翻页动画期间新页固定从 1x 开始（旧页的缩放已冻结在 turn.zoom）
  const pageZoom = turn ? { scale: 1, tx: 0, ty: 0 } : zoom

  // 每轮翻页用 WAAPI 播放完整推页动画：
  // useLayoutEffect 在绘制前启动，不依赖 CSS class 两帧法，连续点击也能确定性地播放
  useLayoutEffect(() => {
    if (!turn) return
    const newWrap = newWrapRef.current
    if (!newWrap) return
    // 清理拖拽跟手残留（预览浮层 / 内联 transform / 回弹动画 / 待用偏移）
    resetDragFollow()
    // 翻页开始：停止缩放态惯性（旧页缩放已冻结在 turn.zoom）
    cancelZoomInertia(false)
    if (prefersReducedMotion()) {
      setTurn((current) => (current?.id === turn.id ? null : current))
      return
    }
    const stageW = stageRef.current?.clientWidth ?? window.innerWidth
    const cs = getComputedStyle(document.documentElement)
    const durRaw = cs.getPropertyValue('--dur-turn').trim() || '0.7s'
    const duration = durRaw.endsWith('ms') ? parseFloat(durRaw) : parseFloat(durRaw) * 1000
    const easing =
      cs.getPropertyValue('--ease-soft').trim() || 'cubic-bezier(0.33, 0, 0.2, 1)'
    const offset = turn.dir > 0 ? stageW : -stageW
    // 拖拽跟手提交：从当前拖动位置接着补完动画，避免从屏外重播跳变
    const newStart = turn.fromOffset ?? offset
    const oldStart = turn.oldOffset ?? 0
    const oldEnd = oldStart - offset
    const anims: Animation[] = [
      newWrap.animate(
        [{ transform: `translateX(${newStart}px)` }, { transform: 'translateX(0px)' }],
        { duration, easing, fill: 'both' },
      ),
    ]
    if (oldWrapRef.current) {
      anims.push(
        oldWrapRef.current.animate(
          [{ transform: `translateX(${oldStart}px)` }, { transform: `translateX(${oldEnd}px)` }],
          { duration, easing, fill: 'both' },
        ),
      )
    }
    let alive = true
    Promise.all(anims.map((a) => a.finished))
      .then(() => {
        if (alive) setTurn((current) => (current?.id === turn.id ? null : current))
      })
      .catch(() => {
        /* 新一轮打断时 cancel，忽略 */
      })
    return () => {
      alive = false
      for (const a of anims) a.cancel()
    }
  }, [turn?.id])

  useEffect(() => {
    return () => window.clearTimeout(turnTimerRef.current)
  }, [])

  // 组件卸载：停止缩放态惯性 rAF（不触发 setState）
  useEffect(() => {
    return () => {
      const inertia = zoomInertiaRef.current
      if (inertia) {
        cancelAnimationFrame(inertia.raf)
        zoomInertiaRef.current = null
      }
    }
  }, [])

  // -------- 报错卡片：入场动画 + 5s 自动关闭（带退场动画） --------
  const [errorVisible, setErrorVisible] = useState(false)
  const [errorLeaving, setErrorLeaving] = useState(false)
  const errorTimerRef = useRef<number | undefined>(undefined)

  const dismissError = () => {
    setErrorLeaving(true)
    window.clearTimeout(errorTimerRef.current)
    errorTimerRef.current = window.setTimeout(() => {
      setErrorVisible(false)
      onErrorDismiss()
    }, 300)
  }

  // 错误出现时：显示卡片并启动 5s 自动关闭；错误清除/翻译开始时重置
  useEffect(() => {
    if (!error || phase !== 'idle') return
    setErrorVisible(true)
    setErrorLeaving(false)
    window.clearTimeout(errorTimerRef.current)
    errorTimerRef.current = window.setTimeout(dismissError, 5000)
    return () => window.clearTimeout(errorTimerRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error, phase])

  useEffect(() => {
    return () => window.clearTimeout(errorTimerRef.current)
  }, [])

  // -------- 译文结果卡片：玻璃弹性弹入，关闭时先播退场动画再卸载 --------
  const [resultLeaving, setResultLeaving] = useState(false)
  const resultTimerRef = useRef<number | undefined>(undefined)

  const closeResultCard = () => {
    setResultLeaving(true)
    window.clearTimeout(resultTimerRef.current)
    resultTimerRef.current = window.setTimeout(() => {
      setResultLeaving(false)
      onDismiss()
    }, 300)
  }

  useEffect(() => {
    return () => window.clearTimeout(resultTimerRef.current)
  }, [])

  const imgRef = useRef<HTMLImageElement>(null)
  // 整页 128-bit blockhash 缓存（src → hash），同一页多次框选不重算
  const pageHashCacheRef = useRef(new Map<string, string>())
  const stageRef = useRef<HTMLDivElement>(null)
  const stageInnerRef = useRef<HTMLDivElement>(null)
  const startRef = useRef<{ x: number; y: number } | null>(null)
  // 缩放态单指平移：起点、起始 tx/ty + 速度采样（屏幕 px/ms，EMA 平滑与时间戳）
  const panRef = useRef<{
    startX: number
    startY: number
    tx: number
    ty: number
    lastX: number
    lastY: number
    lastT: number
    vx: number
    vy: number
  } | null>(null)
  // 缩放态松手惯性 rAF 状态（rawTx/rawTy 为未阻尼坐标，渲染时再过 dampAxis）
  const zoomInertiaRef = useRef<{
    raf: number
    scale: number
    vx: number
    vy: number
    rawTx: number
    rawTy: number
    lastT: number
  } | null>(null)
  const tapRef = useRef<{ t: number; x: number; y: number } | null>(null)
  // 多点触摸会话标记：本次手势会话出现过 ≥2 根手指时置位，
  // 用于拦截多点会话中热区的 click（捏合 / 多指触摸绝不再误翻页）
  const multiTouchRef = useRef(false)
  // 热区指针滑出轻点阈值时置位：滑动会话的热区 click 不再按点击翻页
  const hotzoneDragRef = useRef(false)
  // 缩放态拖动中的越界量（阻尼前 raw 值超出边界部分），松手时结算翻页 / 回弹
  const edgeSettleRef = useRef<{ overX: number; overY: number } | null>(null)
  // 未缩放时的滑动采样：起点、速度（EMA 平滑）、方向锁
  const swipeRef = useRef<{
    sx: number
    sy: number
    width: number
    lastX: number
    lastT: number
    vx: number
    locked: 'x' | 'y' | null
  } | null>(null)
  // 双指捏合缩放：活动指针表 + 捏合起点
  // 条目：x/y=最新位置，sx/sy=按下点，onHotzone=按下时是否落在热区
  const pointersRef = useRef<
    Map<number, { x: number; y: number; sx: number; sy: number; onHotzone: boolean }>
  >(new Map())
  const pinchRef = useRef<{
    dist: number
    scale: number
    tx: number
    ty: number
    cx: number // 两指中心（视口坐标）
    cy: number
  } | null>(null)

  // 手势期间直接写 DOM 的实时缩放：拖动 / 捏合不触发 React 渲染，图片紧随手指
  // （zoomRef 与 React state 保持同步，松手时一次性 setZoom 归还给 React）
  useEffect(() => {
    zoomRef.current = zoom
  }, [zoom])
  const applyZoomLive = (z: { scale: number; tx: number; ty: number }) => {
    zoomRef.current = z
    const img = imgRef.current
    if (img) {
      img.style.transform = `scale(${z.scale}) translate(${z.tx}px, ${z.ty}px)`
    }
  }

  // 每次重渲染后用 zoomRef 的实时值回写 transform：手势中途若因 phase / 卡片等
  // 状态变化触发重渲染，React 的旧 zoom state 不会把图片弹回旧位置
  useLayoutEffect(() => {
    const kick = zoomAnimKickRef.current
    zoomAnimKickRef.current = false
    const img = imgRef.current
    if (zoomTween || zoomBounce) {
      // 动画启动首帧：强制写入目标 transform，确保从实时手势值触发 CSS transition
      if (kick && img) {
        const z = turn ? { scale: 1, tx: 0, ty: 0 } : zoomRef.current
        img.style.transform = `scale(${z.scale}) translate(${z.tx}px, ${z.ty}px)`
      }
      return
    }
    if (!img) return
    // 手势中实时值优先；翻页瞬间新页固定 1x（旧页缩放已冻结在 turn.zoom）
    const z = turn ? { scale: 1, tx: 0, ty: 0 } : zoomRef.current
    img.style.transform = `scale(${z.scale}) translate(${z.tx}px, ${z.ty}px)`
  })

  // 打开新漫画 / 双击设置变更 → 完全重置缩放（进入选区不重置，保留当前缩放进行翻译）
  useEffect(() => {
    cancelZoomInertia(false)
    zoomRef.current = { scale: 1, tx: 0, ty: 0 }
    setBox(null)
    setZoom({ scale: 1, tx: 0, ty: 0 })
    setZoomTween(false)
    panRef.current = null
    tapRef.current = null
    swipeRef.current = null
    edgeSettleRef.current = null
    pointersRef.current.clear()
    pinchRef.current = null
    resetDragFollow()
  }, [resetToken, doubleTapZoom])

  // 翻页：缩放只对当前页有效，切页后恢复原大小
  useEffect(() => {
    cancelZoomInertia(false)
    zoomRef.current = { scale: 1, tx: 0, ty: 0 }
    setZoom({ scale: 1, tx: 0, ty: 0 })
    setZoomTween(false)
    resetDragFollow()
  }, [src])

  // 退出框选（取消 / 翻页 / 完成）时清掉残留选框
  useEffect(() => {
    // 进入框选打断惯性并同步状态；退出框选无需再同步
    cancelZoomInertia(!!selectionMode)
    if (!selectionMode) {
      startRef.current = null
      setBox(null)
    }
  }, [selectionMode])

  if (!src) {
    return (
      <div className="empty bookshelf">
        <div className="shelf-import">
          <button
            className={`btn big${continuing ? '' : ' primary'}`}
            onClick={onEmptyImport}
            disabled={continuing}
          >
            <BookIcon size={16} /> 导入漫画
          </button>
          <span className="shelf-import-hint">支持 ZIP / CBZ / RAR / CBR / PDF</span>
        </div>

        {shelf.length === 0 ? (
          <div className="shelf-empty">书架还是空的，导入一部漫画开始吧</div>
        ) : (
          <div className="shelf-grid">
            {shelf.map((c) => (
              <div key={c.id} className="book-card">
                <div className="book-cover" onClick={() => onContinue(c)}>
                  {c.cover ? (
                    <img src={c.cover} alt={c.name} />
                  ) : (
                    <BookIcon size={28} />
                  )}
                  <button
                    className="book-delete"
                    onClick={(e) => {
                      e.stopPropagation()
                      onDelete(c.id)
                    }}
                    aria-label="删除"
                    title="从书架删除"
                  >
                    ×
                  </button>
                </div>
                <div className="book-name">{c.name}</div>
                <div className="book-progress">
                  {c.totalPages > 0 ? `第 ${c.pageIndex + 1} / ${c.totalPages} 页` : ''}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  function toLocalPoint(e: ReactPointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  /** setPointerCapture 在指针已失效 / 合成事件下会抛错，统一兜住 */
  function capturePointer(el: Element, pointerId: number) {
    try {
      ;(el as HTMLElement).setPointerCapture(pointerId)
    } catch {
      /* ignore */
    }
  }

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (!selectionActive) return
    e.preventDefault()
    capturePointer(e.target as Element, e.pointerId)
    startRef.current = toLocalPoint(e)
    setBox({ x: startRef.current.x, y: startRef.current.y, width: 0, height: 0 })
  }

  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (!selectionActive || !startRef.current) return
    const p = toLocalPoint(e)
    const s = startRef.current
    setBox({
      x: Math.min(s.x, p.x),
      y: Math.min(s.y, p.y),
      width: Math.abs(p.x - s.x),
      height: Math.abs(p.y - s.y),
    })
  }

  // 把舞台坐标的选区矩形逆变换回未缩放布局坐标（跟随缩放/平移，裁剪结果与所见一致）
  function toImageRect(rect: DisplayRect): DisplayRect {
    const stage = stageRef.current
    const inner = stageInnerRef.current
    const img = imgRef.current
    if (!stage || !inner || !img) return rect
    const w = img.clientWidth
    const h = img.clientHeight
    if (!w || !h) return rect
    const stageRect = stage.getBoundingClientRect()
    const innerRect = inner.getBoundingClientRect()
    // stage-inner 左上角与中心在舞台坐标中的位置
    const ox = innerRect.left - stageRect.left
    const oy = innerRect.top - stageRect.top
    const cx = ox + w / 2
    const cy = oy + h / 2
    const { scale: S, tx, ty } = zoom
    // transform 为 scale(S) translate(tx,ty)：视觉位置 q = C + S*(p + O - C) + S*t
    // 逆变换 p = (q - C)/S + (w/2, h/2) - t
    const mapX = (qx: number) => (qx - cx) / S + w / 2 - tx
    const mapY = (qy: number) => (qy - cy) / S + h / 2 - ty
    const x1 = mapX(rect.x)
    const y1 = mapY(rect.y)
    const x2 = mapX(rect.x + rect.width)
    const y2 = mapY(rect.y + rect.height)
    return {
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      width: Math.abs(x2 - x1),
      height: Math.abs(y2 - y1),
    }
  }

  // 布局坐标 → 视口坐标（正变换，缩放/平移后结果卡片仍显示在框选处的视觉位置）
  function toViewportRect(rect: DisplayRect): DisplayRect {
    const stage = stageRef.current
    const inner = stageInnerRef.current
    const img = imgRef.current
    if (!stage || !inner || !img) return rect
    const w = img.clientWidth
    const h = img.clientHeight
    if (!w || !h) return rect
    const stageRect = stage.getBoundingClientRect()
    const innerRect = inner.getBoundingClientRect()
    // stage-inner 相对 stage 的偏移 O 与中心 C
    const ox = innerRect.left - stageRect.left
    const oy = innerRect.top - stageRect.top
    const cx = ox + w / 2
    const cy = oy + h / 2
    const { scale: S, tx, ty } = zoom
    // 布局 p → 视觉 q（stage 坐标）：q = C + S*(p - (w/2, h/2)) + S*t
    const mapX = (px: number) => cx + S * (px - w / 2) + S * tx
    const mapY = (py: number) => cy + S * (py - h / 2) + S * ty
    const x1 = stageRect.left + mapX(rect.x)
    const y1 = stageRect.top + mapY(rect.y)
    const x2 = stageRect.left + mapX(rect.x + rect.width)
    const y2 = stageRect.top + mapY(rect.y + rect.height)
    return {
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      width: Math.abs(x2 - x1),
      height: Math.abs(y2 - y1),
    }
  }

  function onPointerUp() {
    const s = startRef.current
    startRef.current = null
    if (s && box && box.width >= 8 && box.height >= 8 && imgRef.current) {
      const img = imgRef.current
      const rect = toImageRect(box)
      if (selectionMode === 'screenshot') {
        // 截图：按原分辨率裁剪成 canvas，交给上层复制 / 保存相册
        const canvas = cropImageToCanvas(img, rect)
        if (canvas) onScreenshot(canvas)
        setBox(null)
        return
      }
      const dataUrl = cropImageToDataUrl(img, rect)
      if (dataUrl) {
        // 精确层匹配键：整页 hash + 归一化 rect；失败则退回模糊层（pageKey 缺省）
        let pageKey: string | undefined
        try {
          const iw = img.clientWidth
          const ih = img.clientHeight
          if (iw && ih) {
            let pageHash = pageHashCacheRef.current.get(src ?? '')
            if (!pageHash) {
              pageHash = blockHashFromImage(img)
              pageHashCacheRef.current.set(src ?? '', pageHash)
            }
            pageKey = buildPageKey(pageHash, rect, iw, ih)
          }
        } catch {
          pageKey = undefined
        }
        onCrop(dataUrl, rect, pageKey)
      }
    }
    setBox(null)
  }

  // ---------- 双击缩放 + 拖动平移 ----------
  /** 轻震动反馈（仅 Android / 支持 vibrate 的环境生效） */
  function haptic(ms = 8) {
    try {
      navigator.vibrate?.(ms)
    } catch {
      /* ignore */
    }
  }

  /** 首/末页继续滑：让页面轻微撞一下边界，避免「滑了没反应」 */
  function bumpEdge(dir: -1 | 1) {
    const img = imgRef.current
    if (img && typeof img.animate === 'function') {
      img.animate(
        [
          { transform: 'translateX(0)' },
          { transform: `translateX(${dir * 7}px)` },
          { transform: 'translateX(0)' },
        ],
        { duration: 190, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' },
      )
    }
    haptic(6)
  }

  /** 翻页提交：旧页缩放已由 turn 冻结，新页由 src 变化 effect 重置为 1x */
  function commitTurn(commit: () => void): 'turn' {
    haptic(8)
    commit()
    return 'turn'
  }

  function prefersReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
  }

  /** 取消进行中的缩放态惯性：sync=true 时把 zoomRef 当前值同步回 React（避免跳变） */
  function cancelZoomInertia(sync: boolean) {
    const inertia = zoomInertiaRef.current
    if (!inertia) return
    zoomInertiaRef.current = null
    cancelAnimationFrame(inertia.raf)
    if (sync) {
      const z = zoomRef.current
      setZoom((prev) =>
        prev.scale === z.scale && prev.tx === z.tx && prev.ty === z.ty ? prev : { ...z },
      )
    }
  }

  /** 惯性自然停止：越界则复用 settlePanBounce 回弹，否则一次性把 live 值同步回 React */
  function finishZoomInertia() {
    zoomInertiaRef.current = null
    const z = zoomRef.current
    const { maxX, maxY } = panBounds(z.scale)
    if (z.tx !== clampAxis(z.tx, maxX) || z.ty !== clampAxis(z.ty, maxY)) {
      settlePanBounce(z.scale, z.tx, z.ty)
      return
    }
    setZoom({ ...z })
  }

  /** 启动缩放态松手惯性 rAF：屏幕速度换算为 translate 坐标（除以 S），越界轴快速衰减 + 阻尼 */
  function startZoomInertia(
    scale: number,
    tx: number,
    ty: number,
    vx: number,
    vy: number,
  ): 'inertia' {
    cancelZoomInertia(false)
    const { maxX, maxY } = panBounds(scale)
    // 由阻尼后的当前 tx 反推未阻尼 raw 坐标（与 dampAxis 互逆），保证接力不跳变
    const rawFromDamped = (v: number, limit: number) => {
      const c = clampAxis(v, limit)
      return c + (v - c) / OVERDRAG_DAMP
    }
    const state = {
      raf: 0,
      scale,
      vx,
      vy,
      rawTx: rawFromDamped(tx, maxX),
      rawTy: rawFromDamped(ty, maxY),
      lastT: 0,
    }
    zoomInertiaRef.current = state
    const step = (now: number) => {
      if (zoomInertiaRef.current !== state) return
      const dt = state.lastT ? Math.min(now - state.lastT, ZOOM_INERTIA_MAX_DT) : 16.7
      state.lastT = now
      if (dt > 0) {
        state.rawTx += (state.vx * dt) / state.scale
        state.rawTy += (state.vy * dt) / state.scale
        const { maxX: bx, maxY: by } = panBounds(state.scale)
        // 越界轴：速度按更陡的曲线快速衰减，位置走 dampAxis 橡皮筋；合法区 1:1
        const edgeX = Math.abs(state.rawTx) > bx
        const edgeY = Math.abs(state.rawTy) > by
        state.vx *= Math.pow(edgeX ? ZOOM_INERTIA_EDGE_DAMP : ZOOM_INERTIA_DAMP, dt)
        state.vy *= Math.pow(edgeY ? ZOOM_INERTIA_EDGE_DAMP : ZOOM_INERTIA_DAMP, dt)
        applyZoomLive({
          ...zoomRef.current,
          scale: state.scale,
          tx: dampAxis(state.rawTx, bx),
          ty: dampAxis(state.rawTy, by),
        })
      }
      if (Math.hypot(state.vx, state.vy) < ZOOM_INERTIA_STOP_V) {
        finishZoomInertia()
        return
      }
      state.raf = requestAnimationFrame(step)
    }
    state.raf = requestAnimationFrame(step)
    return 'inertia'
  }

  /** 取消进行中的回弹动画，并让旧的 finished 回调失效 */
  function cancelDragBounceAnims() {
    dragBounceSeqRef.current += 1
    for (const a of dragBounceAnimsRef.current) {
      try {
        a.cancel()
      } catch {
        /* ignore */
      }
    }
    dragBounceAnimsRef.current = []
  }

  /** 清理拖拽跟手的临时状态与内联 transform（重置 / 切页 / 翻页动画开始时调用） */
  function resetDragFollow() {
    dragTurnRef.current = null
    pendingTurnOffsetRef.current = null
    cancelDragBounceAnims()
    if (newWrapRef.current) newWrapRef.current.style.transform = ''
    if (previewWrapRef.current) previewWrapRef.current.style.transform = ''
    setDragPreview(null)
  }

  /** 拖拽未命中翻页 / 首末页 / 系统打断：当前页与预览页 WAAPI 回弹到原位 */
  function settleDragBounce(
    offset: number,
    dir: -1 | 1,
    width: number,
    hasPreview: boolean,
  ): 'settled' {
    const newWrap = newWrapRef.current
    const previewWrap = previewWrapRef.current
    cancelDragBounceAnims()
    const finish = () => {
      if (newWrap) newWrap.style.transform = ''
      // 预览页先落回屏外终点再卸载，避免清空 transform 瞬间闪回中央
      if (previewWrap) previewWrap.style.transform = `translateX(${dir * width}px)`
      setDragPreview(null)
    }
    if (prefersReducedMotion()) {
      finish()
      return 'settled'
    }
    const cs = getComputedStyle(document.documentElement)
    const easing = cs.getPropertyValue('--ease-soft').trim() || 'cubic-bezier(0.33, 0, 0.2, 1)'
    const duration = 220
    const anims: Animation[] = []
    if (newWrap && typeof newWrap.animate === 'function') {
      anims.push(
        newWrap.animate(
          [{ transform: `translateX(${offset}px)` }, { transform: 'translateX(0px)' }],
          { duration, easing, fill: 'both' },
        ),
      )
    }
    if (hasPreview && previewWrap && typeof previewWrap.animate === 'function') {
      anims.push(
        previewWrap.animate(
          [
            { transform: `translateX(${offset + dir * width}px)` },
            { transform: `translateX(${dir * width}px)` },
          ],
          { duration, easing, fill: 'both' },
        ),
      )
    }
    if (anims.length === 0) {
      finish()
      return 'settled'
    }
    const token = dragBounceSeqRef.current
    dragBounceAnimsRef.current = anims
    Promise.all(anims.map((a) => a.finished))
      .then(() => {
        if (dragBounceSeqRef.current !== token) return
        // 先把内联样式落到动画终点，再取消 WAAPI，避免取消瞬间闪回起点
        if (newWrap) newWrap.style.transform = ''
        if (previewWrap) previewWrap.style.transform = `translateX(${dir * width}px)`
        for (const a of anims) {
          try {
            a.cancel()
          } catch {
            /* ignore */
          }
        }
        dragBounceAnimsRef.current = []
        setDragPreview(null)
      })
      .catch(() => {
        /* 被新拖拽 / 翻页动画取消时忽略 */
      })
    return 'settled'
  }

  /** 拖拽跟手松手结算：命中阈值则带起始偏移翻页，否则回弹 */
  function settleDragGesture(
    e: ReactPointerEvent<HTMLDivElement>,
    ptr: { sx: number; sy: number },
    drag: { dir: -1 | 1; width: number; offset: number; preview: boolean },
  ): 'turn' | 'settled' | 'none' {
    pendingTurnOffsetRef.current = null
    const dx = e.clientX - ptr.sx
    const sw = swipeRef.current
    const width = drag.width || sw?.width || stageRef.current?.clientWidth || window.innerWidth
    const vx = sw && e.timeStamp - sw.lastT < 150 ? sw.vx : 0
    const commitPx = Math.min(
      Math.max(width * SWIPE_COMMIT_RATIO, SWIPE_MIN_PX),
      SWIPE_MAX_PX,
    )
    const far = Math.abs(dx) >= commitPx
    const flick = Math.abs(vx) >= SWIPE_VELOCITY && Math.abs(dx) >= SWIPE_MIN_PX
    const dir = drag.dir
    // 回拉越过起点后方向已反转：不再按初始预览方向翻页，改为回弹
    const sameDirection = (dir === 1 && dx < 0) || (dir === -1 && dx > 0)
    const hasTarget = dir === 1 ? hasNext : hasPrev
    const offset = drag.offset
    if (hasTarget && sameDirection && (far || flick)) {
      pendingTurnOffsetRef.current = {
        dir,
        fromOffset: offset + dir * width,
        oldOffset: offset,
      }
      if (dir === 1) return commitTurn(onNext)
      return commitTurn(onPrev)
    }
    if (!hasTarget && offset !== 0) haptic(6)
    if (offset !== 0 || drag.preview) {
      return settleDragBounce(offset, dir, width, drag.preview)
    }
    if (newWrapRef.current) newWrapRef.current.style.transform = ''
    setDragPreview(null)
    return 'settled'
  }

  /** 双击以点击点为锚点缩放；已放大则回到原始大小 */
  function toggleZoom(clientX: number, clientY: number) {
    cancelZoomInertia(false)
    setZoomTween(true)
    const current = zoomRef.current
    if (current.scale > 1) {
      zoomRef.current = { scale: 1, tx: 0, ty: 0 }
      setZoom({ scale: 1, tx: 0, ty: 0 })
      return
    }
    const target = doubleTapRatio
    let tx = 0
    let ty = 0
    const img = imgRef.current
    if (img) {
      const r = img.getBoundingClientRect()
      const cx = r.left + r.width / 2
      const cy = r.top + r.height / 2
      // 点击点相对图片中心的偏移 v；放大后需满足 C + S*(v + t) = C + v，故 t = v*(1/S - 1)
      tx = (clientX - cx) * (1 / target - 1)
      ty = (clientY - cy) * (1 / target - 1)
      const { maxX, maxY } = panBounds(target)
      tx = clampAxis(tx, maxX)
      ty = clampAxis(ty, maxY)
    }
    zoomRef.current = { scale: target, tx, ty }
    setZoom({ scale: target, tx, ty })
  }

  function onStagePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (selectionActive) return
    // 新指针按下：立即打断缩放态惯性并同步当前实时缩放
    cancelZoomInertia(true)
    const target = e.target as HTMLElement
    // 浮层 UI（译文卡/翻译中卡/报错卡）：直接放行给按钮触发 click，不进入手势逻辑。
    // 热区例外：热区手指也参与多点 / 滑动跟踪，仅单指轻点保留点击翻页
    if (target.closest?.('.result-card, .translating-card, .trans-error')) return
    // 会话标记复位（新指针按下清零，避免上一会话遗留影响本次）
    multiTouchRef.current = false
    hotzoneDragRef.current = false
    edgeSettleRef.current = null
    // 拖拽跟手中途出现新指针（多点打断）：回弹复位，不翻页
    const activeDrag = dragTurnRef.current
    if (activeDrag) {
      dragTurnRef.current = null
      pendingTurnOffsetRef.current = null
      settleDragBounce(activeDrag.offset, activeDrag.dir, activeDrag.width, activeDrag.preview)
    }
    if (pointersRef.current.size >= 1) multiTouchRef.current = true
    const onHotzone = !!target.closest?.('.hotzone')
    // 记录活动指针（含按下点与热区标记）
    pointersRef.current.set(e.pointerId, {
      x: e.clientX,
      y: e.clientY,
      sx: e.clientX,
      sy: e.clientY,
      onHotzone,
    })
    // 单指滑动采样：记录起点、屏宽（距离阈值）与速度采样
    if (pointersRef.current.size === 1) {
      swipeRef.current = {
        sx: e.clientX,
        sy: e.clientY,
        width: stageRef.current?.clientWidth ?? window.innerWidth,
        lastX: e.clientX,
        lastT: e.timeStamp,
        vx: 0,
        locked: null,
      }
      // 非热区单指按下即捕获：手指滑到工具栏 / 屏幕外也能收到 pointerup
      if (!onHotzone) capturePointer(e.currentTarget, e.pointerId)
    } else {
      swipeRef.current = null
    }
    // 双击缩放关闭：不进入缩放 / 平移 / 捏合逻辑（滑动翻页与热区点击仍可用）
    if (!doubleTapZoom) return

    // 双指 → 开始捏合缩放（热区指同样参与锚点；其遗留 click 由 onClickCapture 拦截）
    if (pointersRef.current.size >= 2) {
      tapRef.current = null
      panRef.current = null
      const pts = [...pointersRef.current.values()]
      pinchRef.current = {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        scale: zoomRef.current.scale,
        tx: zoomRef.current.tx,
        ty: zoomRef.current.ty,
        cx: (pts[0].x + pts[1].x) / 2,
        cy: (pts[0].y + pts[1].y) / 2,
      }
      setZoomTween(false)
      e.preventDefault()
      // 所有手指都捕获，避免移出舞台时丢失
      for (const id of pointersRef.current.keys()) {
        capturePointer(e.currentTarget, id)
      }
      return
    }

    // 热区单指：不参与双击检测与平移起点（轻点走 click 翻页；滑动由 move 接管为平移 / 翻页）
    if (onHotzone) return

    // 双击检测：300ms 内两次相近的点击 → 以点击点为锚点切换缩放
    const now = Date.now()
    const prev = tapRef.current
    if (prev && now - prev.t < 300 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 50) {
      tapRef.current = null
      toggleZoom(e.clientX, e.clientY)
      return
    }
    tapRef.current = { t: now, x: e.clientX, y: e.clientY }
    // 放大状态：开始拖动平移（拖动保持即时，不需要缩放动画）
    if (zoomRef.current.scale > 1) {
      setZoomTween(false)
      e.preventDefault()
      capturePointer(e.currentTarget, e.pointerId)
      panRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        tx: zoomRef.current.tx,
        ty: zoomRef.current.ty,
        lastX: e.clientX,
        lastY: e.clientY,
        lastT: e.timeStamp,
        vx: 0,
        vy: 0,
      }
    }
  }

  function onStagePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    // 拖动超过轻点容差：本次按下不再作为双击候选
    const tap = tapRef.current
    if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 10) tapRef.current = null

    // 单指滑动：采样速度（EMA 平滑）+ 方向锁
    const sw = swipeRef.current
    if (sw && pointersRef.current.size <= 1 && !multiTouchRef.current) {
      const dt = e.timeStamp - sw.lastT
      if (dt > 0) {
        const inst = (e.clientX - sw.lastX) / dt
        sw.vx = sw.vx * 0.7 + inst * 0.3
        sw.lastX = e.clientX
        sw.lastT = e.timeStamp
      }
      const adx = Math.abs(e.clientX - sw.sx)
      const ady = Math.abs(e.clientY - sw.sy)
      // 方向明确后才锁定；接近 45° 的起手先不锁，避免小幅垂直抖动误判成纵向
      if (!sw.locked && (adx >= SWIPE_LOCK_PX || ady >= SWIPE_LOCK_PX)) {
        if (adx > ady * 1.4) sw.locked = 'x'
        else if (ady > adx * 1.4) sw.locked = 'y'
      }
    }

    // 更新活动指针位置（保留按下点与热区标记）
    if (pointersRef.current.has(e.pointerId)) {
      const p = pointersRef.current.get(e.pointerId)!
      // 热区滑动判定：从按下点滑出阈值即视为滑动——放大态接入平移，且其 click 不再翻页
      if (p.onHotzone && !hotzoneDragRef.current) {
        if (Math.hypot(e.clientX - p.sx, e.clientY - p.sy) >= HOTZONE_DRAG_PX) {
          hotzoneDragRef.current = true
          if (zoomRef.current.scale > 1) {
            setZoomTween(false)
            capturePointer(e.currentTarget, e.pointerId)
            panRef.current = {
              startX: p.sx,
              startY: p.sy,
              tx: zoomRef.current.tx,
              ty: zoomRef.current.ty,
              lastX: e.clientX,
              lastY: e.clientY,
              lastT: e.timeStamp,
              vx: 0,
              vy: 0,
            }
          }
        }
      }
      pointersRef.current.set(e.pointerId, {
        x: e.clientX,
        y: e.clientY,
        sx: p.sx,
        sy: p.sy,
        onHotzone: p.onHotzone,
      })
    }

    // 未缩放横向拖拽跟手：当前页随手指平移，相邻页作为预览从另一侧同向推入
    if (
      sw &&
      sw.locked === 'x' &&
      zoomRef.current.scale === 1 &&
      !multiTouchRef.current &&
      !selectionActive &&
      pointersRef.current.size <= 1 &&
      !turn
    ) {
      if (!dragTurnRef.current && !prefersReducedMotion()) {
        const dx = e.clientX - sw.sx
        if (dx !== 0) {
          const dir: -1 | 1 = dx < 0 ? 1 : -1
          const width = sw.width || stageRef.current?.clientWidth || window.innerWidth
          const canTurn = dir === 1 ? hasNext : hasPrev
          const previewSrc = dir === 1 ? nextSrc : prevSrc
          pendingTurnOffsetRef.current = null
          // 打断上一轮未结束的回弹，避免 WAAPI 覆盖新的内联 transform
          cancelDragBounceAnims()
          dragTurnRef.current = {
            dir,
            width,
            offset: 0,
            preview: canTurn && !!previewSrc,
          }
          // 激活拖拽即视为滑动会话：热区遗留 click 不再触发翻页
          hotzoneDragRef.current = true
          setDragPreview(canTurn && previewSrc ? { src: previewSrc, dir } : null)
        }
      }
      const drag = dragTurnRef.current
      if (drag) {
        const dx = e.clientX - sw.sx
        const canTurn = drag.dir === 1 ? hasNext : hasPrev
        // 首末页无相邻页：按越界阻尼拖动（橡皮筋），无预览
        const offset = canTurn ? dx : dx * OVERDRAG_DAMP
        drag.offset = offset
        const newWrap = newWrapRef.current
        if (newWrap) newWrap.style.transform = `translateX(${offset}px)`
        const preview = previewWrapRef.current
        if (preview) {
          preview.style.transform = `translateX(${offset + drag.dir * drag.width}px)`
        }
        return
      }
    }

    // 双指捏合：以两指中心为锚点缩放（图片跟手）
    const pinch = pinchRef.current
    if (pinch) {
      const pts = [...pointersRef.current.values()]
      if (pts.length >= 2) {
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)
        const cx = (pts[0].x + pts[1].x) / 2
        const cy = (pts[0].y + pts[1].y) / 2
        if (dist > 0) {
          // 合法区 [1,4] 1:1 跟手；越界部分按阻尼映射成橡皮筋，再做绝对上下限保护
          const raw = pinch.scale * (dist / pinch.dist)
          let scale = raw
          if (raw < ZOOM_MIN_SCALE) {
            scale = ZOOM_MIN_SCALE - (ZOOM_MIN_SCALE - raw) * PINCH_RUBBER_DAMP
          } else if (raw > ZOOM_MAX_SCALE) {
            scale = ZOOM_MAX_SCALE + (raw - ZOOM_MAX_SCALE) * PINCH_RUBBER_DAMP
          }
          scale = Math.min(PINCH_ABS_MAX_SCALE, Math.max(PINCH_ABS_MIN_SCALE, scale))
          const stage = stageRef.current
          const inner = stageInnerRef.current
          const img = imgRef.current
          if (stage && inner && img) {
            const w = img.clientWidth
            const h = img.clientHeight
            if (w && h) {
              const stageRect = stage.getBoundingClientRect()
              const innerRect = inner.getBoundingClientRect()
              const Cx = innerRect.left - stageRect.left + w / 2
              const Cy = innerRect.top - stageRect.top + h / 2
              const qx = cx - stageRect.left
              const qy = cy - stageRect.top
              const S0 = pinch.scale
              // 两指中心对应的布局点 p（用起点缩放 / 平移反解）：p = (q - C)/S + (w/2, h/2) - t
              const px = (qx - Cx) / S0 + w / 2 - pinch.tx
              const py = (qy - Cy) / S0 + h / 2 - pinch.ty
              // 缩放后让 p 仍显示在 q：t = (q - C)/S - (p - (w/2, h/2))
              const tx = (qx - Cx) / scale - (px - w / 2)
              const ty = (qy - Cy) / scale - (py - h / 2)
              applyZoomLive({ scale, tx, ty })
            }
          }
        }
        return
      }
    }

    // 单指平移（缩放态）：合法区 1:1 跟手，越界带阻尼（橡皮筋）；记录越界量供松手结算
    const p = panRef.current
    if (!p || zoomRef.current.scale <= 1) return
    const { maxX, maxY } = panBounds()
    // 注意：transform 为 scale(S) translate(tx,ty)，translate 在缩放后的坐标系，
    // 实际视觉位移 = S*tx，所以手指位移要除以 S 才能 1:1 跟手（不除会放大 S 倍，滑得飞快）
    const S = zoomRef.current.scale
    // 速度采样（屏幕 px/ms，EMA 平滑，与未缩放滑动翻页一致）：供松手惯性使用
    const dt = e.timeStamp - p.lastT
    if (dt > 0) {
      const instX = (e.clientX - p.lastX) / dt
      const instY = (e.clientY - p.lastY) / dt
      p.vx = p.vx * 0.7 + instX * 0.3
      p.vy = p.vy * 0.7 + instY * 0.3
      p.lastX = e.clientX
      p.lastY = e.clientY
      p.lastT = e.timeStamp
    }
    const rawTx = p.tx + (e.clientX - p.startX) / S
    const rawTy = p.ty + (e.clientY - p.startY) / S
    const tx = dampAxis(rawTx, maxX)
    const ty = dampAxis(rawTy, maxY)
    // 越界量（raw 值超边界部分）：overX 正=右越界 / 负=左越界；overY 同理
    edgeSettleRef.current = {
      overX: rawTx - clampAxis(rawTx, maxX),
      overY: rawTy - clampAxis(rawTy, maxY),
    }
    applyZoomLive({ ...zoomRef.current, tx, ty })
  }

  /** 越界/滑动锚定辅助：把 v 限制在 ±limit（limit<=0 时恒为 0） */
  function clampAxis(v: number, limit: number): number {
    if (limit <= 0) return 0
    return Math.max(-limit, Math.min(limit, v))
  }

  /** 越界阻尼：合法区 1:1，越界部分按 OVERDRAG_DAMP 缩放（橡皮筋手感） */
  function dampAxis(v: number, limit: number): number {
    if (limit <= 0) return 0
    const c = clampAxis(v, limit)
    return c + (v - c) * OVERDRAG_DAMP
  }

  /** 指定缩放下的平移边界（默认取当前实时缩放） */
  function panBounds(scale = zoomRef.current.scale): { maxX: number; maxY: number } {
    const stage = stageRef.current
    const img = imgRef.current
    const w = img?.clientWidth ?? 0
    const h = img?.clientHeight ?? 0
    const sw = stage?.clientWidth ?? 0
    const sh = stage?.clientHeight ?? 0
    const S = scale
    return {
      maxX: w * S > sw ? (w * S - sw) / (2 * S) : 0,
      maxY: h * S > sh ? (h * S - sh) / (2 * S) : 0,
    }
  }

  /**
   * 松手结算：
   * - 多点会话（捏合 / 多指）= 不结算任何翻页
   * - 缩放态：水平越界 ≥ EDGE_TURN_PX（屏幕 px）→ 翻页（优先于惯性）；
   *   否则有速度且松手前仍在移动 → 启动惯性；其余 → 回弹到边界
   * - 未缩放：距离或速度达到阈值且横向主导 → 翻页；首末页 → 边界回弹
   * 返回值：'turn'=已翻页（新页缩放由 src 变化 effect 重置）；
   *        'settled'=已回弹（settle 内已 setZoom，勿再同步）；
   *        'inertia'=已启动惯性 rAF（结束 / 打断时自行同步）；'none'=无操作
   */
  function settleGesture(
    e: ReactPointerEvent<HTMLDivElement>,
    ptr: { sx: number; sy: number } | undefined,
  ): 'turn' | 'settled' | 'inertia' | 'none' {
    if (!ptr) {
      const drag = dragTurnRef.current
      if (drag) {
        dragTurnRef.current = null
        pendingTurnOffsetRef.current = null
        return settleDragBounce(drag.offset, drag.dir, drag.width, drag.preview)
      }
      return 'none'
    }
    // 拖拽跟手会话：按拖动位移 / 速度结算翻页或回弹（优先于常规判定）
    const drag = dragTurnRef.current
    if (drag) {
      dragTurnRef.current = null
      return settleDragGesture(e, ptr, drag)
    }
    // 多点会话：不结算滑动 / 越界（捏合已处理，热区 click 也已被拦截）
    if (multiTouchRef.current) return 'none'
    const { scale, tx, ty } = zoomRef.current
    if (scale > 1) {
      // 越界量换算成屏幕像素：不同缩放级别下手感一致
      const overX = (edgeSettleRef.current?.overX ?? 0) * scale
      // 向左拖过界 → 下一页；向右拖过界 → 上一页（与滑动翻页方向一致）
      if (overX <= -EDGE_TURN_PX) {
        if (!hasNext) return settlePanBounce(scale, tx, ty)
        return commitTurn(onNext)
      }
      if (overX >= EDGE_TURN_PX) {
        if (!hasPrev) return settlePanBounce(scale, tx, ty)
        return commitTurn(onPrev)
      }
      // 越界翻页已在上方优先处理；未达翻页阈值时尝试启动惯性
      const pan = panRef.current
      if (
        pan &&
        !prefersReducedMotion() &&
        e.timeStamp - pan.lastT < ZOOM_INERTIA_IDLE_MS &&
        Math.hypot(pan.vx, pan.vy) >= ZOOM_INERTIA_STOP_V
      ) {
        return startZoomInertia(scale, tx, ty, pan.vx, pan.vy)
      }
      // 轻微越界 / 垂直越界 / 无惯性：回弹到边界
      return settlePanBounce(scale, tx, ty)
    }
    // 未缩放：距离 + 速度判定（左滑=下一页 / 右滑=上一页）
    const dx = e.clientX - ptr.sx
    const dy = e.clientY - ptr.sy
    const sw = swipeRef.current
    const width = sw?.width || stageRef.current?.clientWidth || window.innerWidth
    // 松手前停顿太久：速度归零，避免「拖完停住再松手」被误判成快速轻扫
    const vx = sw && e.timeStamp - sw.lastT < 150 ? sw.vx : 0
    // 方向以会话期间锁定为准；未锁定时要求明显横向主导，防斜滑误翻
    const horizontal = sw?.locked
      ? sw.locked === 'x'
      : Math.abs(dx) > Math.abs(dy) * 1.25
    if (!horizontal) return 'none'
    const commitPx = Math.min(
      Math.max(width * SWIPE_COMMIT_RATIO, SWIPE_MIN_PX),
      SWIPE_MAX_PX,
    )
    const far = Math.abs(dx) >= commitPx
    const flick = Math.abs(vx) >= SWIPE_VELOCITY && Math.abs(dx) >= SWIPE_MIN_PX
    if (!far && !flick) return 'none'
    if (dx < 0) {
      if (!hasNext) {
        bumpEdge(-1)
        return 'none'
      }
      return commitTurn(onNext)
    }
    if (!hasPrev) {
      bumpEdge(1)
      return 'none'
    }
    return commitTurn(onPrev)
  }

  /** 缩放态松手：越界未达翻页阈值时回弹到边界 */
  function settlePanBounce(scale: number, tx: number, ty: number): 'settled' | 'none' {
    const { maxX, maxY } = panBounds(scale)
    const ntx = clampAxis(tx, maxX)
    const nty = clampAxis(ty, maxY)
    if (ntx === tx && nty === ty) return 'none'
    zoomAnimKickRef.current = true
    setZoomBounce(true)
    const next = { scale, tx: ntx, ty: nty }
    zoomRef.current = next
    setZoom(next)
    return 'settled'
  }

  /**
   * 捏合结束松手吸附：
   * - scale ≤ PINCH_SNAP_RESET_SCALE（含 <1 与轻微放大）→ 平滑回 1x，tx/ty 归零（zoomTween）
   * - scale > ZOOM_MAX_SCALE → 回弹到 4x，tx/ty clamp 到 panBounds(4)（zoomBounce）
   * - 合法放大区 (1.15, 4] → 保留当前缩放不动
   * animate=false（系统打断）或 prefers-reduced-motion：直接落到目标值，不播动画
   */
  function settlePinchEnd(animate = true): 'settled' | 'none' {
    const { scale, tx, ty } = zoomRef.current
    let next: { scale: number; tx: number; ty: number }
    let mode: 'tween' | 'bounce'
    if (scale <= PINCH_SNAP_RESET_SCALE) {
      if (scale === 1 && tx === 0 && ty === 0) return 'none'
      next = { scale: 1, tx: 0, ty: 0 }
      mode = 'tween'
    } else if (scale > ZOOM_MAX_SCALE) {
      const { maxX, maxY } = panBounds(ZOOM_MAX_SCALE)
      next = {
        scale: ZOOM_MAX_SCALE,
        tx: clampAxis(tx, maxX),
        ty: clampAxis(ty, maxY),
      }
      mode = 'bounce'
    } else {
      return 'none'
    }
    if (!animate || prefersReducedMotion()) {
      setZoomTween(false)
      setZoomBounce(false)
    } else if (mode === 'tween') {
      zoomAnimKickRef.current = true
      setZoomBounce(false)
      setZoomTween(true)
    } else {
      zoomAnimKickRef.current = true
      setZoomTween(false)
      setZoomBounce(true)
    }
    zoomRef.current = next
    setZoom(next)
    return 'settled'
  }

  function onStagePointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    const ptr = pointersRef.current.get(e.pointerId)
    // 松手结算（先于状态清理）：翻页 / 回弹 / 无操作
    const settled = settleGesture(e, ptr)
    // 手势结束：把最后一次实时缩放同步回 React 状态（transform 一致，无跳变）。
    // 已翻页 / 已回弹时跳过：翻页由 src 变化 effect 重置，回弹已在 settle 内 setZoom
    if (settled === 'none') {
      const z = zoomRef.current
      if (z.scale !== zoom.scale || z.tx !== zoom.tx || z.ty !== zoom.ty) setZoom({ ...z })
    }
    pointersRef.current.delete(e.pointerId)
    // 少于两指 → 结束捏合；本次捏合会话结束时做松手吸附（回 1x / 回弹到 4x）
    const hadPinch = pinchRef.current !== null
    if (pointersRef.current.size < 2) pinchRef.current = null
    if (pointersRef.current.size === 0) swipeRef.current = null
    if (hadPinch && pointersRef.current.size < 2) settlePinchEnd()
    // 还剩一指且处于放大状态：无缝转成单指平移
    // （捏合已吸附回 1x 时 scale 不再 >1，不会再进入平移）
    if (pointersRef.current.size === 1 && zoomRef.current.scale > 1) {
      const [pt] = [...pointersRef.current.values()]
      panRef.current = {
        startX: pt.x,
        startY: pt.y,
        tx: zoomRef.current.tx,
        ty: zoomRef.current.ty,
        lastX: pt.x,
        lastY: pt.y,
        lastT: e.timeStamp,
        vx: 0,
        vy: 0,
      }
    } else {
      panRef.current = null
    }
  }

  // 系统打断（来电 / 系统手势 / 切后台）：只清理会话，绝不结算翻页
  function onStagePointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragTurnRef.current
    if (drag) {
      dragTurnRef.current = null
      pendingTurnOffsetRef.current = null
      settleDragBounce(drag.offset, drag.dir, drag.width, drag.preview)
    }
    pointersRef.current.delete(e.pointerId)
    swipeRef.current = null
    edgeSettleRef.current = null
    const hadPinch = pinchRef.current !== null
    if (pointersRef.current.size < 2) pinchRef.current = null
    if (pointersRef.current.size === 0) panRef.current = null
    // 捏合被系统打断：不播动画，直接落到合法缩放区，避免停在半截橡皮筋
    if (hadPinch && pointersRef.current.size < 2 && settlePinchEnd(false) === 'settled') return
    // 把实时缩放同步回 React，避免停在半截
    const z = zoomRef.current
    if (z.scale !== zoom.scale || z.tx !== zoom.tx || z.ty !== zoom.ty) setZoom({ ...z })
  }

  return (
    <div className="viewer">
      <div
        ref={stageRef}
        className="stage"
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={onStagePointerUp}
        onPointerCancel={onStagePointerCancel}
        // 非轻点会话（多点触摸 / 热区滑动）遗留的热区 click：
        // 在 capture 阶段拦截，避免捏合 / 滑动 / 拖拽结束后误翻页
        onClickCapture={(e) => {
          if (
            (e.target as HTMLElement).closest?.('.hotzone') &&
            (multiTouchRef.current || hotzoneDragRef.current)
          ) {
            e.preventDefault()
            e.stopPropagation()
          }
        }}
      >
        {/* 拖拽跟手：相邻页预览浮层（初始位置在屏外，拖动中直接写 transform；翻页 turn 开始后同一渲染内卸载） */}
        {dragPreview && !turn && (
          <div
            ref={previewWrapRef}
            key={`preview-${dragPreview.src}-${dragPreview.dir}`}
            className="turn-old-wrap"
            style={{
              transform: `translateX(${
                (dragTurnRef.current?.offset ?? 0) +
                dragPreview.dir * (dragTurnRef.current?.width ?? 0)
              }px)`,
            }}
          >
            <img src={dragPreview.src} alt="" className="turn-old-img" draggable={false} />
          </div>
        )}
        {/* 翻页动画：旧页作为舞台级浮层（不随新页尺寸重排），由 WAAPI 同向滑出 */}
        {turn && (
          <div ref={oldWrapRef} key={`old-${turn.id}`} className="turn-old-wrap">
            <img
              src={turn.from}
              alt=""
              className="turn-old-img"
              draggable={false}
              style={{
                transform: `scale(${turn.zoom.scale}) translate(${turn.zoom.tx}px, ${turn.zoom.ty}px)`,
                transformOrigin: 'center center',
              }}
            />
          </div>
        )}
        <div ref={stageInnerRef} className="stage-inner">
          {/* 固定元素不重建（img 复用，换 src 无空白帧）；每轮滑入动画由 useLayoutEffect 里的 WAAPI 驱动 */}
          <div ref={newWrapRef} className="turn-new-wrap">
            <img
              ref={imgRef}
              src={src}
              alt="漫画页"
              draggable={false}
              decoding="async"
              className={
                zoomTween ? 'zoom-anim' : zoomBounce ? 'zoom-bounce' : undefined
              }
              onTransitionEnd={(e) => {
                if (e.propertyName === 'transform') {
                  if (zoomTween) setZoomTween(false)
                  if (zoomBounce) setZoomBounce(false)
                }
              }}
              style={{
                transform: `scale(${pageZoom.scale}) translate(${pageZoom.tx}px, ${pageZoom.ty}px)`,
                transformOrigin: 'center center',
              }}
            />
          </div>

          {phase !== 'idle' && (
            <div className="translating-card">
              <span className="translating-tip">
                {phase === 'recognizing' ? '识别中…' : '翻译中…'}
              </span>
              <button className="close-btn" onClick={onCancelTranslate} title="取消">
                取消
              </button>
            </div>
          )}

          {result && phase === 'idle' && (
            <TranslationCard
              result={{ ...result, rect: toViewportRect(result.rect) }}
              leaving={resultLeaving}
              onAnimationEnd={(e) => {
                if (e.animationName === 'result-card-out' && resultLeaving) {
                  setResultLeaving(false)
                  onDismiss()
                }
              }}
              onClose={closeResultCard}
              onRetranslateFull={onRetranslateFull}
              onRetranslateText={onRetranslateText}
            />
          )}
          {error && phase === 'idle' && errorVisible && (
            <div
              className={`trans-error${errorLeaving ? ' leaving' : ''}`}
              onAnimationEnd={(e) => {
                if (e.animationName === 'trans-error-out' && errorLeaving) {
                  setErrorVisible(false)
                  onErrorDismiss()
                }
              }}
            >
              <div className="trans-error-head">
                <span className="badge">错误</span>
                <button className="close-btn" onClick={dismissError} title="关闭">
                  关闭
                </button>
              </div>
              <div className="trans-error-msg">{error}</div>
            </div>
          )}
        </div>

        {/* 选区层：铺满舞台，缩放时也能框选整幅画面 */}
        {selectionActive && (
          <div
            className="selection-layer"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onContextMenu={(e) => e.preventDefault()}
          >
            {!box && (
              <div className="selection-hint">
                {selectionMode === 'screenshot' ? screenshotSelectionHint() : '选择翻译区域'}
              </div>
            )}
            {box && (
              <div
                className="selection-box"
                style={{
                  left: box.x,
                  top: box.y,
                  width: box.width,
                  height: box.height,
                }}
              />
            )}
          </div>
        )}

        {/* 左右热区：点击翻页（选区时隐藏避免干扰框选；缩放时保留，边缘翻页，平移从中间起手） */}
        {!selectionActive && (
          <div className="hotzones">
            <button
              className="hotzone hotzone-left"
              onClick={onPrev}
              aria-label="上一页"
              title="上一页"
            >
              <span className="hotzone-arrow" />
            </button>
            <button
              className="hotzone hotzone-right"
              onClick={onNext}
              aria-label="下一页"
              title="下一页"
            >
              <span className="hotzone-arrow" />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
