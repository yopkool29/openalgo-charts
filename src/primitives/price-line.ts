/**
 * Horizontal price line primitive (ARCHITECTURE.md §8). The reusable base for
 * order/SL/TP/alert/indicator-level lines: a line across the plot plus a fixed
 * price-axis tag and an optional broker-style segmented pill group on the
 * line ([badge][qty][label][close]) with hover / dragging states (the chart
 * passes `hoverId`/`dragId` on the render context) and a drag ghost at the
 * pre-drag price via `setDragGhost`. Interaction semantics are unchanged from
 * the classic tag: the close segment hit-tests as `${id}::close`, everything else drags.
 */
import type { IPrimitive, PrimitiveHost, PrimitiveRenderContext, PrimitiveHit, ZOrder } from './primitive';
import { contrastText, withAlpha, shade, drawPillGroup, measurePillGroupWidth, type PillSegment } from '../render/pill';
import { dashPattern, type CanvasLineStyle } from '../render/grid';
import { drawAxisTag } from './axis-tag';
import type { LooseOptional } from '../helpers/types';

export interface PriceLineOptions {
  price: number;
  color: string;
  /** Line thickness in media px. Default 1. */
  lineWidth?: number;
  /**
   * Two-state shorthand for `lineStyle`: `true` draws `'dashed'`. A retained
   * form rather than a deprecated one (COMPATIBILITY.md lists why); reach for
   * `lineStyle` when a line needs `'dotted'`.
   */
  dashed?: boolean;
  /**
   * Dash style, the three-way form of `dashed`. Set, it wins over the boolean;
   * unset, the boolean still decides, so a line built before this existed draws
   * exactly as it did.
   */
  lineStyle?: CanvasLineStyle;
  /** Price-axis tag text. Defaults to the formatted price. Hidden scales omit the tag. */
  label?: string;
  /** Solid colored badge segment at the start of the pill group (e.g. 'BUY', 'TP', 'SL'). */
  badge?: string;
  /** Quantity segment rendered as a neutral box after the badge. */
  qty?: string | number;
  /** Info text segment (order type, price, P&L ...): the classic left tag text. */
  leftLabel?: string;
  /** Text color of the info segment (defaults to the neutral surface text). */
  leftLabelColor?: string;
  /** Bold weight on the info segment, for a P&L readout that must scan first. */
  leftLabelBold?: boolean;
  /**
   * Anchor the pill just right of the last bar instead of the line start,
   * clamped inside the plot so it never slides under the price axis. Lines
   * spanning the full width otherwise hide their pill at the far left, away
   * from the price action the trader is watching.
   */
  anchorAfterLastBar?: boolean;
  /**
   * Pin the pill at the right edge of the plot, clamped just inside it so it
   * never slides under the price axis. Useful for a preview or level whose
   * exact relation to the last bar does not matter. A chained pill keeps its
   * chain anchor; otherwise this wins over `anchorAfterLastBar`.
   */
  anchorPillRight?: boolean;
  /**
   * Geometry of a reference pill this one chains after (horizontal stacking,
   * e.g. a bracket leg following its position pill). Media-px metrics as the
   * reference line last drew them; absent or undrawn falls back to the own anchor.
   */
  chainGroup?: () => { x1: number } | null;
  /**
   * Fraction of the plot width the line spans, measured from the right (price)
   * axis. 1 = full width (default); 0.3 = only the rightmost 30%, like a
   * partial-width order line. Visible scales also carry a price tag.
   */
  extentFromRight?: number;
  /**
   * Length of the short line nub ending at the pill's left edge, in bar
   * widths — only for lines anchored after the last bar. Default 5;
   * 0 draws no nub at all. Bar units scale with the zoom naturally.
   */
  leftNubBars?: number;
  /**
   * Extra horizontal space between the last candle and the pill, in bar
   * widths — only for lines anchored after the last bar. Default 0 (the
   * base offset of half a bar plus 10px keeps its historical value).
   */
  pillGapBars?: number;
  /** Draw a close (cancel) segment at the end of the pill group; hit-tests as `${id}::close`. */
  closeButton?: boolean;
  /** Desaturate and dim the pill without changing the price line. */
  pillMuted?: boolean;
  /** Stable id returned by hit-test (for click/drag routing). */
  id: string;
  /** Cursor hint when hovered (e.g. 'ns-resize' for draggable lines). */
  cursor?: string;
  /** Opt in to Escape cancellation; the host must restore any drag preview. */
  cancelOnEscape?: boolean;
  /**
   * Whether the line participates in hit-testing. Default true. Set false for
   * a purely decorative line that follows the pointer: it must still paint,
   * but never steal a press from a draggable line underneath.
   */
  hitTestable?: boolean;
}

/**
 * Device-px x just right of the last candle, the spot a trader reads as "the
 * price now". Falls back to NaN when the data layer cannot place the last bar,
 * letting the caller fall back to its own anchor. The visible-range fallback
 * subtracts the right offset, which is whitespace rather than data.
 */
function lastBarX(rc: PrimitiveRenderContext, dpr: number, gapBars = 0): number {
  try {
    const bars = rc.bars?.();
    let ix = NaN;
    if (bars !== undefined && bars.length > 0) {
      ix = rc.dataLayer.timeToIndexFloat(bars[bars.length - 1]!.time);
    }
    if (!Number.isFinite(ix)) {
      const vr = rc.timeScale.visibleRange();
      ix = vr.to - (rc.timeScale.rightOffset ?? 0);
    }
    return Math.round(rc.timeScale.indexToX(ix) * dpr)
      + Math.round((rc.timeScale.barSpacing * (0.5 + Math.max(0, gapBars)) + 10) * dpr);
  } catch {
    return NaN;
  }
}

/** Pill/segment height in media px (shared by draw + hit-test). */
const TAG_H = 18;
/** Gap between segments in media px. */
const GAP = 2;

export class PriceLine implements IPrimitive {
  private _opts: PriceLineOptions;
  private _host: PrimitiveHost | null = null;
  private _ghostPrice: number | null = null;
  /** Pill-group geometry from the last draw (media px) for hit-testing. */
  private _group: { x0: number; x1: number; closeX0: number } | null = null;
  private _late: { pillX: number; y: number; segments: PillSegment[]; boxH: number; padX: number; r: number; transparentBg: boolean; pillMuted: boolean; dpr: number } | null = null;

  public constructor(opts: PriceLineOptions) {
    this._opts = opts;
  }

  public attached(host: PrimitiveHost): void {
    this._host = host;
  }

  public detached(): void {
    this._host = null;
  }

  public get price(): number {
    return this._opts.price;
  }

  /** Move the line; schedules a repaint via the host. */
  public setPrice(price: number): void {
    this._opts.price = price;
    this._host?.requestUpdate();
  }

  /** Update the info segment text (e.g. live position P&L); repaints. */
  public setLeftLabel(text: string): void {
    this._opts.leftLabel = text;
    this._host?.requestUpdate();
  }

  /**
   * Restyle in place; repaints. `id` is the hit-test handle the chart routes
   * clicks and drags through, so it is not patchable: swapping it under a
   * live drag would strand the gesture.
   *
   * A last-price line is the case this exists for: it has to follow the tick
   * direction, and only `setPrice` was updatable, so the colour was stuck at
   * whatever it was constructed with.
   */
  public setOptions(patch: Partial<Omit<PriceLineOptions, 'id'>>): void {
    this._opts = { ...this._opts, ...patch };
    this._host?.requestUpdate();
  }

  /**
   * Show a dimmed reference line at the pre-drag price while the user drags
   * (pass the original price on drag start, null on drag end to clear).
   */
  public setDragGhost(price: number | null): void {
    this._ghostPrice = price;
    this._host?.requestUpdate();
  }

  public options(): Readonly<PriceLineOptions> {
    return this._opts;
  }

  /** Pill-group geometry as last drawn (media px), for chaining after it. */
  public groupMetrics(): { x0: number; x1: number; closeX0: number } | null {
    return this._group;
  }

  /** Drawn horizontal spans in media px — the line never runs under the
   *  pill, so hits outside the drawn spans must not grab it. */
  private _lineSpansMedia: Array<[number, number]> = [];

  public zOrder(): ZOrder {
    return 'normal';
  }

  public autoscaleInfo(): { min: number; max: number } | null {
    return { min: this._opts.price, max: this._opts.price };
  }

  public draw(ctx: CanvasRenderingContext2D, rc: PrimitiveRenderContext): void {
    this._group = null;
    this._late = null;
    const y = Math.round(rc.priceScale.priceToY(this._opts.price) * rc.dpr) + 0.5;
    // The stroke's half-pixel offset must not discard a left tag at the lower edge.
    const tagY = rc.priceAxisSide === 'left' ? y - 0.5 : y;
    if (!Number.isFinite(y) || tagY < 0 || tagY > rc.plotHeight * rc.dpr) return;
    const dpr = rc.dpr;
    const lineWidth = this._opts.lineWidth ?? 1;
    const xEnd = Math.round(rc.plotWidth * dpr);
    const extent = Math.max(0, Math.min(1, this._opts.extentFromRight ?? 1));
    const xStart = Math.round(rc.plotWidth * (1 - extent) * dpr);
    // A line added from plain JavaScript without a colour still draws, in the axis text's.
    const color = typeof this._opts.color === 'string' ? this._opts.color : rc.theme.axisText;
    // Hover/dragging visual states apply to interactive lines only (draggable
    // or cancellable); plain level lines stay static under the pointer.
    const interactive = this._opts.cursor !== undefined || this._opts.closeButton === true;
    const dragging = rc.dragId === this._opts.id;
    const hovered = interactive && !dragging && (rc.hoverId === this._opts.id || rc.hoverId === `${this._opts.id}::close`);
    const closeHovered = rc.hoverId === `${this._opts.id}::close`;

    const boxH = TAG_H * dpr;
    const padX = 6 * dpr;
    const r = 3 * dpr;

    // segmented pill group on the line: [badge][qty][label][close].
    // Geometry is resolved BEFORE stroking the line: anchored after the last
    // bar the pill is the line's end cap, so the line must stop at its left
    // edge rather than show through the transparent-theme segments.
    const hasGroup = this._opts.badge !== undefined || this._opts.qty !== undefined ||
      (this._opts.leftLabel !== undefined && this._opts.leftLabel !== '') || this._opts.closeButton === true;
    const segments: PillSegment[] = [];
    let pillX = 0;
    let pillRightX = 0;
    let capLine = false;
    let transparentBg = false;
    if (hasGroup) {
      // neutral "surface" segments: opaque so the line doesn't run through text
      transparentBg = rc.theme.background === 'transparent';
      const surface = transparentBg ? withAlpha(color, 0.14) : rc.theme.background;
      const surfaceText = transparentBg ? rc.theme.axisText : contrastText(rc.theme.background);
      const border = withAlpha(rc.theme.axisText, hovered || dragging ? 0.75 : 0.5);
      if (this._opts.badge !== undefined) {
        segments.push({
          text: this._opts.badge,
          fill: dragging ? shade(color, 0.2) : hovered ? shade(color, 0.12) : color,
          textColor: contrastText(color),
          border: shade(color, -0.25),
        });
      }
      if (this._opts.qty !== undefined) {
        segments.push({ text: String(this._opts.qty), fill: surface, textColor: surfaceText, border });
      }
      if (this._opts.leftLabel !== undefined && this._opts.leftLabel !== '') {
        segments.push({
          text: this._opts.leftLabel,
          fill: surface,
          textColor: this._opts.leftLabelColor ?? surfaceText,
          border,
          bold: this._opts.leftLabelBold === true,
        });
      }
      if (this._opts.closeButton === true) {
        segments.push({
          close: true,
          fill: closeHovered ? color : surface,
          textColor: closeHovered ? contrastText(color) : surfaceText,
          border: closeHovered ? color : border,
        });
      }
      // The x must be chosen before drawing: chaining after a reference pill,
      // else after the last bar when asked, else the line start. Always clamped
      // so the group fits inside the plot, since a pill under the price axis
      // reads as missing rather than shifted.
      const totalW = measurePillGroupWidth(ctx, segments, { padX, gap: GAP * dpr, dpr });
      let anchor: number;
      const chain = this._opts.chainGroup?.() ?? null;
      if (chain !== null) {
        anchor = Math.round(chain.x1 * dpr) + 4 * dpr;
      } else if (this._opts.anchorPillRight === true) {
        anchor = xEnd - totalW - 4 * dpr;
      } else if (this._opts.anchorAfterLastBar === true) {
        const bx = lastBarX(rc, dpr, this._opts.pillGapBars ?? 0);
        anchor = Number.isFinite(bx) ? Math.max(4 * dpr, bx) : xStart + (extent === 1 ? 6 * dpr : 0);
      } else {
        anchor = xStart + (extent === 1 ? 6 * dpr : 0);
      }
      const maxX = xEnd - totalW - 4 * dpr;
      pillX = Math.max(4 * dpr, Math.min(anchor, maxX));
      // Anchored pills also earn the short nub left of the pill (~5 bars,
      // a level hint near the price action): chained pills would splash
      // theirs across the parent they follow, so theirs stays off.
      capLine = chain === null
        && (this._opts.anchorAfterLastBar === true || this._opts.anchorPillRight === true);
      pillRightX = pillX + totalW;
    }
    // Never under the pill, on any geometry: the line is a left part ending
    // at the pill's left edge plus the main part resuming at its right edge.
    // Without a pill the line is one continuous span, as before.
    const barW = Math.max(1, rc.timeScale.barSpacing || 6) * dpr;
    const nubBars = this._opts.leftNubBars ?? 5;
    const leftStartX = capLine
      ? Math.max(0, pillX - Math.max(0, nubBars) * barW) : xStart;
    const spans: Array<[number, number]> = [];
    if (hasGroup) {
      if (pillX - leftStartX > 1) spans.push([leftStartX, pillX]);
      if (xEnd - pillRightX > 1) spans.push([pillRightX, xEnd]);
    } else {
      spans.push([xStart, xEnd]);
    }
    this._lineSpansMedia = spans.map(([a, b]) => [a / dpr, b / dpr]);

    ctx.save();

    // drag aiming guide: while the user drags, a full-width dashed line at
    // the live drag price. The shortened nub/pill geometry never reaches
    // the candles left of the last bar, so without this guide the drop
    // price cannot be aimed against the price action — and the crosshair
    // is intentionally hidden by the chart while a primitive drag runs.
    if (dragging) {
      ctx.strokeStyle = withAlpha(color, 0.55);
      ctx.lineWidth = Math.max(1, Math.round(dpr));
      ctx.setLineDash([4 * dpr, 4 * dpr]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(rc.plotWidth * dpr, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // drag ghost: dimmed line at the pre-drag price (revert reference)
    if (this._ghostPrice !== null && dragging) {
      const gy = Math.round(rc.priceScale.priceToY(this._ghostPrice) * dpr) + 0.5;
      if (gy >= 0 && gy <= rc.plotHeight * dpr) {
        ctx.strokeStyle = withAlpha(color, 0.35);
        ctx.lineWidth = Math.max(1, Math.round(dpr));
        ctx.setLineDash([2 * dpr, 3 * dpr]);
        ctx.beginPath();
        ctx.moveTo(leftStartX, gy);
        ctx.lineTo(xEnd, gy);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // soft emphasis halo while dragging (no shadowBlur: cheap wide stroke)
    if (dragging) {
      ctx.strokeStyle = withAlpha(color, 0.18);
      ctx.lineWidth = Math.max(5 * dpr, Math.round(lineWidth * dpr) + 4 * dpr);
      for (const [a, b] of spans) {
        ctx.beginPath();
        ctx.moveTo(a, y);
        ctx.lineTo(b, y);
        ctx.stroke();
      }
    }

    ctx.strokeStyle = hovered || dragging ? shade(color, 0.1) : color;
    const baseW = Math.max(1, Math.round(lineWidth * dpr));
    ctx.lineWidth = hovered || dragging ? baseW + Math.round(dpr) : baseW;
    // `lineStyle` wins over `dashed`, which stays the fallback so a line built
    // before the style existed still draws exactly as it did.
    ctx.setLineDash(dashPattern(this._opts.lineStyle ?? (this._opts.dashed === true ? 'dashed' : 'solid'), dpr));
    for (const [a, b] of spans) {
      ctx.beginPath();
      ctx.moveTo(a, y);
      ctx.lineTo(b, y);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    ctx.font = `500 ${11 * dpr}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    // Explicit columns confine only the axis tag; plot furniture stays put.
    drawAxisTag(ctx, rc, y, this._opts.label ?? rc.priceScale.format(this._opts.price),
      dragging || hovered ? shade(color, 0.12) : color, contrastText(color), boxH, false);

    if (hasGroup) {
      this._late = {
        pillX, y, segments, boxH, padX, r, transparentBg,
        pillMuted: this._opts.pillMuted === true, dpr,
      };
    }
    ctx.restore();
  }

  /**
   * Pill group painted in the pane's late pass, over EVERY normal
   * primitive — a sibling line at a nearby level stroking through the
   * pill was insertion-order luck before. The geometry is the one `draw`
   * just resolved; the hit boxes read `_group`, refreshed here each frame.
   */
  public drawLate(ctx: CanvasRenderingContext2D, rc: PrimitiveRenderContext): void {
    const late = this._late;
    this._late = null;
    if (!late) return;
    ctx.save();
    if (late.pillMuted) {
      ctx.filter = 'grayscale(1)';
      ctx.globalAlpha *= 0.68;
    }
    this._group = drawPillGroup(ctx, late.pillX, late.y, late.segments, {
      height: late.boxH, padX: late.padX, radius: late.r, gap: GAP * late.dpr,
      backplate: late.transparentBg ? undefined : rc.theme.background,
      occlude: late.transparentBg, dpr: late.dpr,
    });
    ctx.restore();
  }

  public hitTest(x: number, y: number, rc: PrimitiveRenderContext): PrimitiveHit | null {
    if (this._opts.hitTestable === false) return null;
    if (x < 0 || x > rc.plotWidth) return null;
    const lineY = rc.priceScale.priceToY(this._opts.price);
    const distance = Math.abs(y - lineY);
    const interactive = this._opts.cursor !== undefined || this._opts.closeButton === true;
    // An unset cursor goes out as undefined below, which the pane reads as no cursor.
    // Inside the pill group (segment boxes are taller than the 4px line zone):
    // the close segment routes as a click, the rest of the group drags the line.
    // A pill on a non-interactive line (no cursor, no close button) is pure
    // decoration: it must not claim the box — reporting distance 0 for a pill
    // that follows the pointer (an order preview line) starved every nearby
    // draggable line of the press.
    const g = this._group;
    if (g !== null && interactive && distance <= TAG_H / 2 + 1 && x >= g.x0 && x <= g.x1) {
      // A pill hit reports zero distance: where a leg's pill overlaps a nearby
      // line the pill is the bigger, more precise target and must win the tie.
      if (this._opts.closeButton && x >= g.closeX0) {
        return { externalId: `${this._opts.id}::close`, zOrder: 'normal', distance: 0, cursor: 'pointer' };
      }
      return {
        externalId: this._opts.id, zOrder: 'normal', distance: 0,
        cursor: this._opts.cursor,
        ...(this._opts.cancelOnEscape === true ? { cancelOnEscape: true } : {}),
      } satisfies LooseOptional<PrimitiveHit> as PrimitiveHit;
    }
    if (distance > 4) return null;
    // Where the line is not drawn (under the pill, past its spans) it must
    // not grab either — the pill's own hit covers its box already.
    if (this._lineSpansMedia.length > 0
      && !this._lineSpansMedia.some(([a, b]) => x >= a - 2 && x <= b + 2)) return null;
    return {
      externalId: this._opts.id, zOrder: 'normal', distance, cursor: this._opts.cursor,
      ...(this._opts.cancelOnEscape === true ? { cancelOnEscape: true } : {}),
    } satisfies LooseOptional<PrimitiveHit> as PrimitiveHit;
  }
}
