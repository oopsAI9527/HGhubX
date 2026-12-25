import type { DanmakuItem } from "../../shared/api/types";

export type DanmakuRenderStyle = {
  opacity: number;
  fontSize: number;
  area: number;
  speed: number;
  maxOnScreen: number;
};

type Sprite = {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
};

type ActiveComment = {
  sprite: Sprite;
  mode: 1 | 4 | 5;
  lane: number;
  x: number;
  y: number;
  speed: number;
  bornAt: number;
  life: number;
};

const FIXED_HOLD_SECS = 4.5;
const MAX_SPRITES = 256;
const SCROLL_GAP_PX = 28;
const FONT_FAMILY = "system-ui, -apple-system, 'PingFang SC', 'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif";

function formatHexColor(c: number): string {
  return `#${(c & 0xffffff).toString(16).padStart(6, "0")}`;
}

function lowerBoundTime(items: readonly DanmakuItem[], target: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].t < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class DanmakuEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly sprites = new Map<string, Sprite>();
  private items: readonly DanmakuItem[] = [];
  private active: ActiveComment[] = [];
  private style: DanmakuRenderStyle;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private cursor = 0;
  private lastMediaTime = 0;
  private lastRealMs = 0;
  private offsetSec = 0;

  constructor(canvas: HTMLCanvasElement, style: DanmakuRenderStyle) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.style = { ...style };
  }

  setStyle(next: DanmakuRenderStyle): void {
    const fontChanged = next.fontSize !== this.style.fontSize;
    this.style = { ...next };
    if (fontChanged) {
      this.sprites.clear();
      this.active = [];
    }
  }

  setItems(items: readonly DanmakuItem[], currentMediaTime: number, offsetSec: number): void {
    this.items = items;
    this.offsetSec = offsetSec;
    this.sprites.clear();
    this.resetAt(currentMediaTime);
  }

  setOffset(offsetSec: number, currentMediaTime: number): void {
    if (offsetSec === this.offsetSec) return;
    this.offsetSec = offsetSec;
    this.resetAt(currentMediaTime);
  }

  resize(width: number, height: number, dpr = 1): void {
    const w = Math.max(0, Math.floor(width));
    const h = Math.max(0, Math.floor(height));
    const safeDpr = Math.max(1, Math.min(2, dpr));
    if (w === this.width && h === this.height && safeDpr === this.dpr) return;
    this.width = w;
    this.height = h;
    this.dpr = safeDpr;
    this.canvas.width = Math.max(1, Math.floor(w * safeDpr));
    this.canvas.height = Math.max(1, Math.floor(h * safeDpr));
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.sprites.clear();
    if (this.ctx) {
      this.ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
    }
  }

  clear(): void {
    this.active = [];
    if (this.ctx && this.width > 0 && this.height > 0) {
      this.ctx.clearRect(0, 0, this.width, this.height);
    }
  }

  resetAt(currentMediaTime: number): void {
    this.active = [];
    this.lastMediaTime = currentMediaTime;
    this.lastRealMs = 0;
    const eff = currentMediaTime + this.offsetSec;
    this.cursor = lowerBoundTime(this.items, eff);
    if (this.ctx && this.width > 0 && this.height > 0) {
      this.ctx.clearRect(0, 0, this.width, this.height);
      const nowMs = typeof performance !== "undefined" ? performance.now() : 0;
      this.seedRecent(currentMediaTime, nowMs);
    }
  }

  private seedRecent(currentMediaTime: number, nowMs: number): void {
    if (this.items.length === 0 || this.width <= 0 || this.height <= 0 || this.cursor <= 0) return;
    const eff = currentMediaTime + this.offsetSec;
    const lookbackStart = Math.max(0, eff - 4.0);
    const startIdx = lowerBoundTime(this.items, lookbackStart);
    const lineHeight = Math.ceil(this.style.fontSize * 1.42);
    const usableHeight = Math.max(lineHeight, this.height * this.style.area);
    const maxLanes = Math.max(1, Math.floor(usableHeight / lineHeight));
    const cap = this.style.maxOnScreen > 0 ? Math.min(12, this.style.maxOnScreen) : 12;
    let seeded = 0;

    for (let i = this.cursor - 1; i >= startIdx && seeded < cap; i -= 1) {
      const item = this.items[i];
      const elapsed = eff - item.t;
      if (elapsed < 0) continue;
      const sprite = this.getSprite(item.text, item.c);
      if (!sprite) continue;

      if (item.m === 5 || item.m === 4) {
        if (elapsed >= FIXED_HOLD_SECS) continue;
        const lane = this.allocateFixedLane(item.m, maxLanes);
        if (lane < 0) continue;
        const y = item.m === 5
          ? 8 + lane * lineHeight
          : Math.max(8, this.height - 8 - (lane + 1) * lineHeight);
        this.active.push({
          sprite,
          mode: item.m,
          lane,
          x: (this.width - sprite.width) / 2,
          y,
          speed: 0,
          bornAt: nowMs - elapsed * 1000,
          life: FIXED_HOLD_SECS * 1000,
        });
        seeded += 1;
        continue;
      }

      const durationSec = Math.max(4.5, Math.min(12, 8.5 / this.style.speed));
      const speed = (this.width + sprite.width) / durationSec;
      const x = this.width - speed * elapsed;
      if (x + sprite.width <= 16) continue;
      let pickedLane = -1;
      for (let lane = 0; lane < maxLanes; lane += 1) {
        let overlaps = false;
        for (let j = 0; j < this.active.length; j += 1) {
          const c = this.active[j];
          if (c.mode !== 1 || c.lane !== lane) continue;
          if (x < c.x + c.sprite.width + SCROLL_GAP_PX && x + sprite.width + SCROLL_GAP_PX > c.x) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) {
          pickedLane = lane;
          break;
        }
      }
      if (pickedLane < 0) continue;
      this.active.push({
        sprite,
        mode: 1,
        lane: pickedLane,
        x,
        y: 8 + pickedLane * lineHeight,
        speed,
        bornAt: nowMs - elapsed * 1000,
        life: durationSec * 1000,
      });
      seeded += 1;
    }
  }

  private getSprite(text: string, color: number): Sprite | null {
    const key = `${this.style.fontSize}:${color}:${text}`;
    const hit = this.sprites.get(key);
    if (hit) {
      this.sprites.delete(key);
      this.sprites.set(key, hit);
      return hit;
    }
    const off = document.createElement("canvas");
    const octx = off.getContext("2d");
    if (!octx) return null;
    const fs = this.style.fontSize;
    const font = `600 ${fs}px ${FONT_FAMILY}`;
    octx.font = font;
    const padX = 4;
    const padY = 4;
    const metrics = octx.measureText(text);
    const w = Math.ceil(metrics.width) + padX * 2;
    const h = Math.ceil(fs * 1.28) + padY * 2;
    off.width = Math.max(1, Math.ceil(w * this.dpr));
    off.height = Math.max(1, Math.ceil(h * this.dpr));
    octx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    octx.font = font;
    octx.textBaseline = "middle";
    octx.lineJoin = "round";
    octx.lineWidth = Math.max(2.2, fs * 0.14);
    octx.strokeStyle = "rgba(0,0,0,0.82)";
    octx.strokeText(text, padX, h / 2);
    octx.fillStyle = formatHexColor(color);
    octx.fillText(text, padX, h / 2);

    const sprite: Sprite = { canvas: off, width: w, height: h };
    this.sprites.set(key, sprite);
    if (this.sprites.size > MAX_SPRITES) {
      const oldest = this.sprites.keys().next().value;
      if (oldest !== undefined) this.sprites.delete(oldest);
    }
    return sprite;
  }

  private allocateScrollLane(spriteWidth: number, speed: number, maxLanes: number): number {
    for (let lane = 0; lane < maxLanes; lane += 1) {
      let blocker: ActiveComment | null = null;
      for (let i = this.active.length - 1; i >= 0; i -= 1) {
        const c = this.active[i];
        if (c.mode !== 1 || c.lane !== lane) continue;
        if (!blocker || c.x + c.sprite.width > blocker.x + blocker.sprite.width) {
          blocker = c;
        }
      }
      if (!blocker) return lane;
      const tail = blocker.x + blocker.sprite.width;
      if (tail + SCROLL_GAP_PX > this.width) continue;
      // Catch-up check: ensure the new comment won't collide before the leading one leaves.
      if (speed > blocker.speed) {
        const distLeft = tail;
        const timeToExit = distLeft / blocker.speed;
        const newTravel = speed * timeToExit;
        if (newTravel > this.width - SCROLL_GAP_PX) continue;
      }
      return lane;
    }
    void spriteWidth;
    return -1;
  }

  private allocateFixedLane(mode: 4 | 5, maxLanes: number): number {
    for (let lane = 0; lane < maxLanes; lane += 1) {
      let occupied = false;
      for (let i = 0; i < this.active.length; i += 1) {
        if (this.active[i].mode === mode && this.active[i].lane === lane) {
          occupied = true;
          break;
        }
      }
      if (!occupied) return lane;
    }
    return -1;
  }

  private spawn(item: DanmakuItem, nowMs: number): void {
    if (this.style.maxOnScreen > 0 && this.active.length >= this.style.maxOnScreen) return;
    const lineHeight = Math.ceil(this.style.fontSize * 1.42);
    const usableHeight = Math.max(lineHeight, this.height * this.style.area);
    const maxLanes = Math.max(1, Math.floor(usableHeight / lineHeight));
    const sprite = this.getSprite(item.text, item.c);
    if (!sprite) return;

    if (item.m === 5 || item.m === 4) {
      const lane = this.allocateFixedLane(item.m, maxLanes);
      if (lane < 0) return;
      const y = item.m === 5
        ? 8 + lane * lineHeight
        : Math.max(8, this.height - 8 - (lane + 1) * lineHeight);
      this.active.push({
        sprite,
        mode: item.m,
        lane,
        x: (this.width - sprite.width) / 2,
        y,
        speed: 0,
        bornAt: nowMs,
        life: FIXED_HOLD_SECS * 1000,
      });
      return;
    }

    const durationSec = Math.max(4.5, Math.min(12, 8.5 / this.style.speed));
    const speed = (this.width + sprite.width) / durationSec;
    const lane = this.allocateScrollLane(sprite.width, speed, maxLanes);
    if (lane < 0) return;
    this.active.push({
      sprite,
      mode: 1,
      lane,
      x: this.width,
      y: 8 + lane * lineHeight,
      speed,
      bornAt: nowMs,
      life: durationSec * 1000,
    });
  }

  tick(mediaTime: number, playbackRate: number, nowMs: number, playing: boolean): void {
    if (!this.ctx || this.width <= 0 || this.height <= 0) return;
    if (Math.abs(mediaTime - this.lastMediaTime) > 1.6 || mediaTime < this.lastMediaTime - 0.15) {
      this.resetAt(mediaTime);
    }
    const dtSec = this.lastRealMs > 0 ? Math.min(0.1, Math.max(0, (nowMs - this.lastRealMs) / 1000)) : 0;
    this.lastRealMs = nowMs;
    this.lastMediaTime = mediaTime;

    if (playing && this.items.length > 0) {
      const eff = mediaTime + this.offsetSec;
      let spawnedThisTick = 0;
      while (this.cursor < this.items.length && this.items[this.cursor].t <= eff && spawnedThisTick < 8) {
        const next = this.items[this.cursor];
        this.cursor += 1;
        if (eff - next.t <= 1.2) {
          this.spawn(next, nowMs);
          spawnedThisTick += 1;
        }
      }
      // If a huge burst arrived at the exact same timestamp, jump cursor forward safely.
      while (this.cursor < this.items.length && this.items[this.cursor].t <= eff - 1.2) {
        this.cursor += 1;
      }
    }

    const rate = Math.max(0.25, Math.min(5, playbackRate || 1));
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);
    if (this.active.length === 0) return;

    ctx.save();
    ctx.globalAlpha = Math.max(0.1, Math.min(1, this.style.opacity));
    const kept: ActiveComment[] = [];
    for (let i = 0; i < this.active.length; i += 1) {
      const c = this.active[i];
      if (c.mode === 1) {
        if (playing) c.x -= c.speed * dtSec * rate;
        if (c.x + c.sprite.width < -16) continue;
      } else {
        if (playing && nowMs - c.bornAt >= c.life) continue;
      }
      ctx.drawImage(c.sprite.canvas, Math.round(c.x), Math.round(c.y), c.sprite.width, c.sprite.height);
      kept.push(c);
    }
    ctx.restore();
    this.active = kept;
  }
}
