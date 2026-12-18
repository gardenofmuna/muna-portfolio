"use client";

import { BookTitles } from "@/components/BookTitles";
import Image from "next/image";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";

import { INSTALLATION_SHOWS } from "@/data/installation";
import {
  INSTALL_CENTER_W,
  INSTALL_META_GAP,
  INSTALL_META_W,
  installationCardSize,
  installationTitleFontSize,
} from "@/lib/installation-layout";
import {
  DESKTOP_LAYOUT_W,
  getDesktopSignatureZoneWidth,
  getDesktopStageMetrics,
} from "@/lib/desktop-stage";

import "./installation-gallery.css";

type Props = {
  visible: boolean;
  /** Fade neighbors / meta while the detail page takes the hero. */
  exiting?: boolean;
  /** Reverse handoff — neighbors / meta fade back in. */
  closing?: boolean;
  /** Open the detail page for a show (title click / double-activate). */
  onOpenShow?: (show: (typeof INSTALLATION_SHOWS)[number]) => void;
  /** Jump carousel to this show id when provided (e.g. after Back/Next stub). */
  focusShowId?: string | null;
};

/**
 * Photoshop mockup frames on 1167.5×1624.5 → layout.
 * Fixed frame boxes + uniform 14px gutters; images object-fit:contain
 * (native aspect, no crop). Three slots in view (center + near neighbors);
 * infinite scroll / click-to-jump still wraps the full show list.
 */
const CENTER_W = INSTALL_CENTER_W;
const NEAR_SCALE = 763.026 / 1163.095;
/** Used while mid-scroll when a neighbor briefly sits past ±1. */
const FAR_SCALE = 361.148 / 1163.095;
/** Mockup gutter between adjacent tiles (measured on grey placeholder art). */
const SLOT_GAP = 14;
const N = INSTALLATION_SHOWS.length;
const SLOTS = [-1, 0, 1] as const;
const WHEEL_THRESHOLD = 24;
const WHEEL_QUIET_MS = 120;
const WHEEL_MIN_GAP_MS = 300;
const DOUBLE_CLICK_MS = 450;
const SNAP_MS = 520;
const META_W = INSTALL_META_W;
const META_GAP = INSTALL_META_GAP;

function wrapIndex(i: number) {
  return ((i % N) + N) % N;
}

function wrapDelta(delta: number) {
  let d = delta;
  while (d > N / 2) d -= N;
  while (d < -N / 2) d += N;
  return d;
}

function scaleForDistance(dist: number) {
  const d = Math.abs(dist);
  if (d <= 1) return 1 + (NEAR_SCALE - 1) * d;
  if (d <= 2) return NEAR_SCALE + (FAR_SCALE - NEAR_SCALE) * (d - 1);
  return FAR_SCALE * Math.max(0, 1 - (d - 2));
}

/** Fade a card out before the 3-slot window drops it, so it never pops. */
function fadeForDistance(dist: number) {
  const d = Math.abs(dist);
  if (d <= 1.02) return 1;
  if (d >= 1.42) return 0;
  return 1 - (d - 1.02) / 0.4;
}

function easeOutCubic(t: number) {
  return 1 - (1 - t) ** 3;
}

function cardSizeForShow(
  show: (typeof INSTALLATION_SHOWS)[number],
  scale: number,
) {
  return installationCardSize(show, scale);
}

/**
 * Content column between the open nav and the compact “m” logo.
 * Gallery+meta centers here so left/right padding stay equal.
 */
function contentColumn() {
  const m = getDesktopStageMetrics();
  const signatureZone = getDesktopSignatureZoneWidth(true);
  const left = m.navZoneOpen;
  const width = Math.max(
    1,
    DESKTOP_LAYOUT_W - m.navZoneOpen - signatureZone,
  );
  return { left, width };
}

type CardPose = {
  showIndex: number;
  slot: number;
  delta: number;
  y: number;
  scale: number;
  z: number;
  active: boolean;
};

function posesAt(progress: number): CardPose[] {
  const base = Math.round(progress);
  const frac = progress - base;

  const deltaOf = (slot: number) => slot - frac;
  const sizeOf = (slot: number) =>
    cardSizeForShow(
      INSTALLATION_SHOWS[wrapIndex(base + slot)]!,
      scaleForDistance(deltaOf(slot)),
    );

  /* Equal SLOT_GAP between card edges (not centers), even when aspects differ. */
  const h0 = sizeOf(0).h;
  const hPos = sizeOf(1).h;
  const hNeg = sizeOf(-1).h;
  const stepPos = h0 / 2 + SLOT_GAP + hPos / 2;
  const stepNeg = h0 / 2 + SLOT_GAP + hNeg / 2;
  const originShift = frac >= 0 ? -frac * stepPos : -frac * stepNeg;

  const yOf = (slot: number) => {
    if (slot === 0) return originShift;
    if (slot === 1) return originShift + stepPos;
    if (slot === -1) return originShift - stepNeg;
    return originShift + slot * ((stepPos + stepNeg) / 2);
  };

  return SLOTS.map((slot) => {
    const delta = deltaOf(slot);
    const showIndex = wrapIndex(base + slot);
    return {
      showIndex,
      slot,
      delta,
      y: yOf(slot),
      scale: scaleForDistance(delta),
      z: 30 - Math.abs(slot) * 5,
      active: Math.abs(delta) < 0.45,
    };
  }).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
}

export function InstallationGallery({
  visible,
  exiting = false,
  closing = false,
  onOpenShow,
  focusShowId,
}: Props) {
  const stripRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef(0);
  const animRef = useRef(0);
  const lastTapRef = useRef<{ index: number; at: number } | null>(null);
  /** Where the current animation is headed, so rapid steps stack cleanly. */
  const targetRef = useRef<number | null>(null);
  const wheelGestureRef = useRef({
    sum: 0,
    locked: false,
    lastEvent: 0,
    lastStep: 0,
    lastAbs: 0,
  });
  const [progress, setProgress] = useState(0);
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const u = () => setReduceMotion(mq.matches);
    u();
    mq.addEventListener("change", u);
    return () => mq.removeEventListener("change", u);
  }, []);

  useEffect(() => {
    if (visible) return;
    /* Keep the card the visitor left on. Resetting to the first hero and
       animating back is the scroll that plays itself when the dial returns. */
    window.cancelAnimationFrame(animRef.current);
    lastTapRef.current = null;
    const resting = Math.round(targetRef.current ?? progressRef.current);
    targetRef.current = null;
    wheelGestureRef.current = {
      sum: 0,
      locked: false,
      lastEvent: 0,
      lastStep: 0,
      lastAbs: 0,
    };
    if (progressRef.current !== resting) {
      progressRef.current = resting;
      setProgress(resting);
    }
  }, [visible]);

  /* Warm every hero decode once the strip is shown — Safari blanks neighbors
     that remount mid-scroll if the bitmap isn't already in memory. */
  useEffect(() => {
    if (!visible) return;
    for (const show of INSTALLATION_SHOWS) {
      const img = new window.Image();
      img.decoding = "async";
      img.src = show.src;
      void img.decode().catch(() => {});
    }
  }, [visible]);

  const paint = useEffectEvent((next: number) => {
    progressRef.current = next;
    setProgress(next);
  });

  const animateTo = useCallback(
    (target: number) => {
      window.cancelAnimationFrame(animRef.current);
      if (reduceMotion) {
        paint(target);
        targetRef.current = null;
        return;
      }
      const from = progressRef.current;
      const start = performance.now();
      const tick = (now: number) => {
        const t = Math.min(1, (now - start) / SNAP_MS);
        paint(from + (target - from) * easeOutCubic(t));
        if (t < 1) animRef.current = window.requestAnimationFrame(tick);
        else targetRef.current = null;
      };
      animRef.current = window.requestAnimationFrame(tick);
    },
    [reduceMotion],
  );

  useLayoutEffect(() => {
    if (!visible || !focusShowId) return;
    /* Only the hero handoff may move the strip, and it snaps — playing
       animateTo when the dial brings the gallery back scrolls on its own. */
    if (!closing && !exiting) return;
    const i = INSTALLATION_SHOWS.findIndex((s) => s.id === focusShowId);
    if (i < 0) return;
    window.cancelAnimationFrame(animRef.current);
    targetRef.current = null;
    paint(i);
  }, [closing, exiting, focusShowId, visible]);

  /** One show per step, landing on a whole index even mid-animation. */
  const stepBy = useCallback(
    (dir: 1 | -1) => {
      targetRef.current = Math.round(targetRef.current ?? progressRef.current) + dir;
      animateTo(targetRef.current);
    },
    [animateTo],
  );

  const onWheel = useEffectEvent((event: WheelEvent) => {
    if (!visible) return;
    event.preventDefault();
    const dominant =
      Math.abs(event.deltaX) > Math.abs(event.deltaY)
        ? event.deltaX
        : event.deltaY;
    const g = wheelGestureRef.current;
    const now = performance.now();
    const abs = Math.abs(dominant);
    const quiet = now - g.lastEvent > WHEEL_QUIET_MS;
    /* Momentum decays; a delta that jumps back up is a fresh swipe. */
    const surge = abs > g.lastAbs * 1.4 + 2;
    g.lastEvent = now;
    g.lastAbs = abs;
    /* One show per gesture: ignore the tail of trackpad momentum. */
    if (g.locked) {
      if (now - g.lastStep < WHEEL_MIN_GAP_MS) return;
      if (!quiet && !surge) return;
      g.locked = false;
      g.sum = 0;
    }
    if (quiet) g.sum = 0;
    g.sum += dominant;
    if (Math.abs(g.sum) < WHEEL_THRESHOLD) return;
    const dir = g.sum > 0 ? 1 : -1;
    g.sum = 0;
    g.locked = true;
    g.lastStep = now;
    stepBy(dir);
  });

  useEffect(() => {
    const el = stripRef.current;
    if (!el || !visible) return;
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [visible]);

  const jumpTo = (index: number) => {
    const current = Math.round(targetRef.current ?? progressRef.current);
    targetRef.current = current + wrapDelta(index - wrapIndex(current));
    animateTo(targetRef.current);
  };

  const active = INSTALLATION_SHOWS[wrapIndex(Math.round(progress))]!;
  const poses = posesAt(progress);
  const fadeMs = reduceMotion ? 80 : 520;
  const column = contentColumn();
  /** Active card pixel size — meta docks 28px off its right edge. */
  const activeCard = cardSizeForShow(active, 1);
  const blockW = activeCard.w + META_GAP + META_W;
  /** Equal padding between nav column and compact logo. */
  const blockLeft = column.left + Math.max(0, (column.width - blockW) / 2);
  const titleSize = installationTitleFontSize(active.titleLines, META_W);

  return (
    <div
      className="installation-gallery"
      data-visible={visible ? "" : undefined}
      data-exiting={exiting ? "" : undefined}
      data-closing={closing ? "" : undefined}
      aria-hidden={!visible}
      style={{
        transition: reduceMotion
          ? "none"
          : `opacity ${fadeMs}ms cubic-bezier(0.22, 1, 0.36, 1)`,
      }}
    >
      <div
        ref={stripRef}
        className="installation-gallery__strip"
        tabIndex={visible ? 0 : -1}
        role="listbox"
        aria-label="Installation works"
        aria-activedescendant={`installation-card-${active.id}`}
        style={{ left: blockLeft, width: activeCard.w }}
      >
        <div className="installation-gallery__stage">
          {poses.map((pose) => {
            const show = INSTALLATION_SHOWS[pose.showIndex]!;
            const { w, h } = cardSizeForShow(show, pose.scale);
            const fade = fadeForDistance(pose.delta);
            const style: CSSProperties = {
              width: w,
              height: h,
              zIndex: pose.z,
              ["--card-fade" as string]: fade,
              pointerEvents: fade < 0.05 ? "none" : undefined,
              transform: `translate(-50%, calc(-50% + ${pose.y}px))`,
            };
            return (
              <button
                key={show.id}
                id={
                  pose.active ? `installation-card-${show.id}` : undefined
                }
                type="button"
                role="option"
                aria-selected={pose.active}
                className="installation-gallery__card"
                data-active={pose.active ? "" : undefined}
                data-slot={pose.slot}
                tabIndex={-1}
                style={style}
                onClick={(event) => {
                  event.stopPropagation();
                  /* First click centers a neighbor; clicking the centered
                     card opens it — including a quick second click that
                     lands while the card is still sliding in. */
                  const now = performance.now();
                  const last = lastTapRef.current;
                  const repeat =
                    last !== null &&
                    last.index === pose.showIndex &&
                    now - last.at < DOUBLE_CLICK_MS;
                  if (pose.active || repeat) {
                    lastTapRef.current = null;
                    if (!pose.active) {
                      window.cancelAnimationFrame(animRef.current);
                      jumpTo(pose.showIndex);
                    }
                    onOpenShow?.(show);
                    return;
                  }
                  lastTapRef.current = { index: pose.showIndex, at: now };
                  jumpTo(pose.showIndex);
                }}
              >
                <Image
                  src={show.src}
                  alt={show.alt}
                  width={show.width}
                  height={show.height}
                  className="installation-gallery__image"
                  sizes={`${CENTER_W}px`}
                  /* Same display WebPs as mobile — skip optimizer so desktop
                     and narrow never diverge by device size. */
                  priority
                  unoptimized
                  draggable={false}
                />
              </button>
            );
          })}
        </div>
      </div>

      <div
        id="installation-gallery-meta"
        className="installation-gallery__meta"
        aria-live="polite"
        style={{
          left: blockLeft + activeCard.w + META_GAP,
          width: META_W,
        }}
      >
        <p className="installation-gallery__year">{active.year}</p>
        <p className="installation-gallery__kind">{active.kind}</p>
        <button
          type="button"
          className="installation-gallery__title"
          style={{ color: active.titleColor, fontSize: `${titleSize}px` }}
          onClick={() => onOpenShow?.(active)}
          aria-label={`Open ${active.titleLines.join(" ")}`}
        >
          {active.titleLines.map((line) => (
            <span key={line} className="installation-gallery__title-line">
              <BookTitles text={line} />
            </span>
          ))}
        </button>
        <p className="installation-gallery__venue">
          {active.venueLines.map((line) => (
            <span key={line} className="installation-gallery__venue-line">
              {line}
            </span>
          ))}
        </p>
      </div>
    </div>
  );
}
