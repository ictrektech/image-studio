import { useCallback, useEffect, useRef, useState } from 'react'
import { cn } from 'cn'
import type { CompareMode } from '../../lib/compare/types'

interface WipeCompareProps {
  leftSrc: string
  rightSrc: string
  leftAlt: string
  rightAlt: string
  mode: CompareMode
  /** 分割线 / 叠加滑杆的无障碍名称。 */
  handleLabel: string
  className?: string
}

const STEP = 2
const STEP_LARGE = 10
const clamp = (value: number) => Math.min(100, Math.max(0, value))

/**
 * 滑动对比舞台：双 `<img>` + `clip-path`，拖动只改 DOM 样式（rAF 节流），
 * `pointerup` 才把位置写回 state，避免每帧重渲染 React 树。
 *
 * 三种模式共用同一个位置值：wipe 用它裁切上层图，overlay 用它当上层透明度，
 * side 模式不使用（并排显示）。
 */
export default function WipeCompare({
  leftSrc, rightSrc, leftAlt, rightAlt, mode, handleLabel, className,
}: WipeCompareProps) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const clipRef = useRef<HTMLImageElement | null>(null)
  const handleRef = useRef<HTMLButtonElement | null>(null)
  const posRef = useRef(50)
  const frameRef = useRef(0)
  const draggingRef = useRef(false)
  const [pos, setPos] = useState(50)
  const [dragging, setDragging] = useState(false)

  // 把位置写进 DOM：clip-path + 手柄位置 + aria-valuenow，全部绕开 React 渲染。
  const applyPos = useCallback((value: number) => {
    posRef.current = value
    const clip = clipRef.current
    if (clip) {
      // wipe：裁切上层图；overlay：不裁切，用透明度混合
      clip.style.clipPath = mode === 'overlay' ? 'none' : `inset(0 0 0 ${value}%)`
      clip.style.opacity = mode === 'overlay' ? String(value / 100) : '1'
    }
    const handle = handleRef.current
    if (handle) {
      handle.style.left = `${value}%`
      handle.setAttribute('aria-valuenow', String(Math.round(value)))
    }
  }, [mode])

  const schedule = useCallback((value: number) => {
    posRef.current = value
    if (frameRef.current) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = 0
      applyPos(posRef.current)
    })
  }, [applyPos])

  useEffect(() => {
    applyPos(pos)
  }, [applyPos, pos])

  useEffect(() => () => {
    if (frameRef.current) window.cancelAnimationFrame(frameRef.current)
  }, [])

  const positionFromClientX = (clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0) return
    schedule(clamp(((clientX - rect.left) / rect.width) * 100))
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    draggingRef.current = true
    setDragging(true)
    // 指针捕获失败不应中断拖动（部分环境/合成事件没有 setPointerCapture）
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
    positionFromClientX(event.clientX)
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return
    positionFromClientX(event.clientX)
  }

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return
    draggingRef.current = false
    setDragging(false)
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch { /* ignore */ }
    if (frameRef.current) {
      window.cancelAnimationFrame(frameRef.current)
      frameRef.current = 0
    }
    applyPos(posRef.current)
    setPos(posRef.current)
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const step = event.shiftKey ? STEP_LARGE : STEP
    let next: number | null = null
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') next = pos - step
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') next = pos + step
    else if (event.key === 'PageDown') next = pos - STEP_LARGE
    else if (event.key === 'PageUp') next = pos + STEP_LARGE
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = 100
    if (next === null) return
    event.preventDefault()
    const value = clamp(next)
    applyPos(value)
    setPos(value)
  }

  if (mode === 'side') {
    return (
      <div className={cn('grid grid-rows-2 gap-2 md:grid-cols-2 md:grid-rows-1', className)}>
        {[{ src: leftSrc, alt: leftAlt }, { src: rightSrc, alt: rightAlt }].map(item => (
          <div className="relative aspect-[4/3] w-full overflow-hidden rounded-lg border bg-[#0b1220]" key={item.src}>
            <img className="absolute inset-0 size-full object-contain" src={item.src} alt={item.alt} decoding="async" />
          </div>
        ))}
      </div>
    )
  }

  return (
    <div
      ref={stageRef}
      className={cn(
        // min-h 保证图片未加载/加载失败时舞台不塔缩成一条线，分割线仍可拖
        'relative min-h-[240px] select-none overflow-hidden rounded-lg border bg-[#0b1220]',
        dragging ? 'cursor-grabbing' : 'cursor-ew-resize',
        className,
      )}
      style={{ touchAction: 'pan-y' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      {/* 底层：左图与右图共用同一几何盒（absolute inset-0），保证缩放/位置一致 */}
      <img
        className="pointer-events-none absolute inset-0 size-full object-contain"
        src={leftSrc}
        alt={leftAlt}
        decoding="async"
        loading="eager"
        draggable={false}
      />
      {/* 上层：右图与左图同几何盒，按位置裁切 / 叠透明度 */}
      <img
        ref={clipRef}
        className="pointer-events-none absolute inset-0 size-full object-contain"
        style={{ clipPath: 'inset(0 0 0 50%)' }}
        src={rightSrc}
        alt={rightAlt}
        decoding="async"
        loading="eager"
        draggable={false}
      />
      <button
        ref={handleRef}
        type="button"
        role="slider"
        aria-label={handleLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pos)}
        aria-orientation="horizontal"
        tabIndex={0}
        onKeyDown={onKeyDown}
        style={{ left: '50%', touchAction: 'none' }}
        className={cn(
          'group absolute top-0 bottom-0 z-10 w-[2px] -translate-x-1/2 cursor-ew-resize bg-white/90 shadow-[0_0_0_1px_rgba(0,0,0,0.35)]',
          'focus-visible:outline-none',
        )}
      >
        <span
          className={cn(
            'absolute top-1/2 left-1/2 grid size-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border bg-white text-slate-700 shadow-md',
            'group-focus-visible:ring-2 group-focus-visible:ring-primary group-focus-visible:ring-offset-2',
            dragging && 'scale-110',
          )}
        >
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M5 3 2 7l3 4M9 3l3 4-3 4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      </button>
    </div>
  )
}
