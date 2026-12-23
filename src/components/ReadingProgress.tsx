import {
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'

interface ReadingProgressProps {
  /** 当前页码（0 基） */
  pageIndex: number
  totalPages: number
  /** 拖动松手 / 点击 / 键盘跳转后回调（0 基页码） */
  onJump: (pageIndex: number) => void
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max)
}

/**
 * 阅读进度条 + 拖动跳页：
 * - 底部细进度条，点击 / 拖动松手后跳页
 * - 拖动中只更新内部预览页码，松手才提交 onJump；pointercancel 复位不跳页
 * - 键盘 ← / → 翻页（拦截冒泡，避免与 App 全局翻页重复触发）
 */
export default function ReadingProgress({
  pageIndex,
  totalPages,
  onJump,
}: ReadingProgressProps) {
  /** 拖动 / 按下的指针 id；非 null 表示正在跟手 */
  const pointerIdRef = useRef<number | null>(null)
  /** 拖动中的预览页码；null 表示未拖动，跟随外部 pageIndex */
  const [scrubIndex, setScrubIndex] = useState<number | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)

  // totalPages <= 1 时不渲染（须放在所有 Hooks 之后）
  if (totalPages <= 1) return null

  const scrubbing = scrubIndex !== null
  const safePageIndex = clamp(pageIndex, 0, totalPages - 1)
  const displayIndex = scrubbing ? clamp(scrubIndex, 0, totalPages - 1) : safePageIndex
  // 填充宽度 = (当前页 + 1) / 总页数；拖动中按预览页码实时更新
  const fillPercent = ((displayIndex + 1) / totalPages) * 100

  /** 把指针横坐标映射为 0 基页码：x 比例映射到 [0, totalPages)，floor + clamp */
  const indexFromClientX = (clientX: number): number => {
    const track = trackRef.current
    if (!track) return safePageIndex
    const rect = track.getBoundingClientRect()
    if (rect.width <= 0) return safePageIndex
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1)
    return clamp(Math.floor(ratio * totalPages), 0, totalPages - 1)
  }

  const releaseCapture = (el: Element, pointerId: number) => {
    try {
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId)
    } catch {
      /* 某些环境不支持指针捕获，忽略 */
    }
  }

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    // 仅响应主按键 / 主指针；已有跟手指针时忽略多指
    if (e.pointerType === 'mouse' && e.button !== 0) return
    if (!e.isPrimary || pointerIdRef.current !== null) return
    e.preventDefault()
    e.stopPropagation()
    pointerIdRef.current = e.pointerId
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* 不支持指针捕获时仍可按 move / up 事件兜底 */
    }
    setScrubIndex(indexFromClientX(e.clientX))
  }

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== e.pointerId) return
    setScrubIndex(indexFromClientX(e.clientX))
  }

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== e.pointerId) return
    pointerIdRef.current = null
    releaseCapture(e.currentTarget, e.pointerId)
    // 松手按最终位置结算；轻点（未移动）也走同一路径，等价于点击跳页
    const target = indexFromClientX(e.clientX)
    setScrubIndex(null)
    onJump(target)
  }

  const handlePointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== e.pointerId) return
    pointerIdRef.current = null
    releaseCapture(e.currentTarget, e.pointerId)
    // 取消：只清预览、不跳页
    setScrubIndex(null)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    if (e.ctrlKey || e.metaKey || e.altKey) return
    // 先阻止默认（方向键滚动）并截断冒泡，避免 App 全局键盘监听再次翻页
    e.preventDefault()
    e.stopPropagation()
    const next = clamp(safePageIndex + (e.key === 'ArrowRight' ? 1 : -1), 0, totalPages - 1)
    if (next !== safePageIndex) onJump(next)
  }

  return (
    <div
      className={`reading-progress${scrubbing ? ' reading-progress-active' : ''}`}
      role="slider"
      tabIndex={0}
      aria-label="阅读进度"
      aria-valuemin={1}
      aria-valuemax={totalPages}
      aria-valuenow={safePageIndex + 1}
      aria-valuetext={`第 ${safePageIndex + 1} / ${totalPages} 页`}
      style={{ touchAction: 'none' }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onKeyDown={handleKeyDown}
      onDragStart={(e) => e.preventDefault()}
    >
      <div ref={trackRef} className="reading-progress-track">
        <div
          className="reading-progress-fill"
          style={{ width: `${fillPercent}%` }}
        />
        <span
          className="reading-progress-handle"
          style={{ left: `${fillPercent}%` }}
          aria-hidden="true"
        />
        {scrubbing && (
          <span
            className="reading-progress-bubble"
            style={{ left: `${fillPercent}%` }}
            aria-hidden="true"
          >
            第 {displayIndex + 1} / {totalPages} 页
          </span>
        )}
      </div>
    </div>
  )
}
