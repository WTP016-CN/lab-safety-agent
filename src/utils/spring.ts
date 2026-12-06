export interface SpringConfig {
  /** Damping ratio: 1.0 = critically damped (no overshoot); < 1.0 = slight bounce. */
  damping: number;
  /** Approximate settle time in seconds (Apple "response" parameter). */
  response: number;
  /** Position tolerance to snap to target and finish. */
  restDelta?: number;
  /** Velocity tolerance (units/s) to snap to target and finish. */
  restSpeed?: number;
}

export const SPRING_PRESETS = {
  default: { damping: 1.0, response: 0.34, restDelta: 0.001, restSpeed: 0.005 },
  snappy: { damping: 1.0, response: 0.24, restDelta: 0.001, restSpeed: 0.005 },
  sheet: { damping: 1.0, response: 0.34, restDelta: 0.3, restSpeed: 0.5 },
  sheetFlick: { damping: 0.84, response: 0.32, restDelta: 0.3, restSpeed: 0.5 },
  modal: { damping: 1.0, response: 0.30, restDelta: 0.001, restSpeed: 0.005 },
} as const satisfies Record<string, SpringConfig>;

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Apple WWDC 2018 momentum projection: predicts where a flicked surface
 * comes to rest under exponential scroll deceleration.
 */
export function project(initialVelocity: number, decelerationRate = 0.998): number {
  if (decelerationRate >= 1 || decelerationRate <= 0) return 0;
  return ((initialVelocity / 1000) * decelerationRate) / (1 - decelerationRate);
}

/**
 * Apple progressive rubber-band resistance past soft boundaries.
 * Output stays strictly bounded within (-dimension, +dimension).
 */
export function rubberband(overshoot: number, dimension: number, constant = 0.55): number {
  if (dimension <= 0 || overshoot === 0 || constant <= 0) return 0;
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

export interface SpringStepResult {
  value: number;
  velocity: number;
  settled: boolean;
}

const MAX_DT = 0.064;
const MAX_STEP = 1 / 240;

/**
 * Advances a spring parameterized by Apple's (damping, response) using
 * sub-stepped 4th-order Runge-Kutta integration for frame-rate independence.
 */
export function stepSpring(
  value: number,
  velocity: number,
  target: number,
  dt: number,
  config: SpringConfig,
): SpringStepResult {
  const restDelta = config.restDelta ?? 0.001;
  const restSpeed = config.restSpeed ?? 0.005;
  const clampedDt = Math.max(0, Math.min(dt, MAX_DT));

  if (Math.abs(target - value) <= restDelta && Math.abs(velocity) <= restSpeed) {
    return { value: target, velocity: 0, settled: true };
  }
  if (clampedDt === 0) {
    return { value, velocity, settled: false };
  }

  const response = Math.max(config.response, 0.05);
  const damping = Math.max(config.damping, 0.05);
  const omega = (2 * Math.PI) / response;
  const stiffness = omega * omega;
  const dampingCoeff = 2 * damping * omega;

  const steps = Math.max(1, Math.ceil(clampedDt / MAX_STEP));
  const h = clampedDt / steps;

  let x = value;
  let v = velocity;

  for (let i = 0; i < steps; i++) {
    const a1 = stiffness * (target - x) - dampingCoeff * v;
    const x2 = x + 0.5 * h * v;
    const v2 = v + 0.5 * h * a1;
    const a2 = stiffness * (target - x2) - dampingCoeff * v2;

    const x3 = x + 0.5 * h * v2;
    const v3 = v + 0.5 * h * a2;
    const a3 = stiffness * (target - x3) - dampingCoeff * v3;

    const x4 = x + h * v3;
    const v4 = v + h * a3;
    const a4 = stiffness * (target - x4) - dampingCoeff * v4;

    x += (h / 6) * (v + 2 * v2 + 2 * v3 + v4);
    v += (h / 6) * (a1 + 2 * a2 + 2 * a3 + a4);
  }

  if (Math.abs(target - x) <= restDelta && Math.abs(v) <= restSpeed) {
    return { value: target, velocity: 0, settled: true };
  }

  return { value: x, velocity: v, settled: false };
}

export interface SpringAnimateOptions {
  config?: SpringConfig;
  velocity?: number;
  onComplete?: () => void;
}

export interface SpringDriver {
  setImmediate: (value: number) => void;
  animateTo: (target: number, options?: SpringAnimateOptions) => void;
  getValue: () => number;
  getVelocity: () => number;
  isAnimating: () => boolean;
  stop: () => void;
  destroy: () => void;
}

/**
 * Display-synced rAF spring driver that updates from the live presentation value
 * and preserves velocity across mid-flight target reversals.
 */
export function createSpringDriver(
  initialValue: number,
  onUpdate: (value: number, velocity: number, settled: boolean) => void,
): SpringDriver {
  let value = initialValue;
  let velocity = 0;
  let target = initialValue;
  let config: SpringConfig = SPRING_PRESETS.default;
  let rafId: number | null = null;
  let lastTime = 0;
  let completeCallback: (() => void) | undefined;
  let destroyed = false;

  const cancelFrame = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
  };

  const finish = () => {
    cancelFrame();
    value = target;
    velocity = 0;
    const cb = completeCallback;
    completeCallback = undefined;
    if (!destroyed) {
      onUpdate(value, 0, true);
      cb?.();
    }
  };

  const tick = (now: number) => {
    if (destroyed) return;
    rafId = null;
    const dt = lastTime > 0 ? (now - lastTime) / 1000 : 1 / 60;
    lastTime = now;

    const next = stepSpring(value, velocity, target, dt, config);
    value = next.value;
    velocity = next.velocity;

    if (next.settled) {
      finish();
      return;
    }

    onUpdate(value, velocity, false);
    if (!destroyed && rafId === null && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    }
  };

  return {
    setImmediate(nextValue: number) {
      if (destroyed) return;
      cancelFrame();
      completeCallback = undefined;
      value = nextValue;
      velocity = 0;
      target = nextValue;
      lastTime = 0;
      onUpdate(value, 0, true);
    },

    animateTo(nextTarget: number, options?: SpringAnimateOptions) {
      if (destroyed) return;
      target = nextTarget;
      config = options?.config ?? SPRING_PRESETS.default;
      if (options?.velocity !== undefined) {
        velocity = options.velocity;
      }
      completeCallback = options?.onComplete;

      const restDelta = config.restDelta ?? 0.001;
      const restSpeed = config.restSpeed ?? 0.005;
      if (Math.abs(target - value) <= restDelta && Math.abs(velocity) <= restSpeed) {
        finish();
        return;
      }

      if (typeof requestAnimationFrame !== 'function') {
        finish();
        return;
      }

      if (rafId === null) {
        lastTime = typeof performance !== 'undefined' ? performance.now() : 0;
        rafId = requestAnimationFrame(tick);
      }
    },

    getValue() {
      return value;
    },

    getVelocity() {
      return velocity;
    },

    isAnimating() {
      return rafId !== null;
    },

    stop() {
      cancelFrame();
      completeCallback = undefined;
      velocity = 0;
      lastTime = 0;
    },

    destroy() {
      destroyed = true;
      cancelFrame();
      completeCallback = undefined;
    },
  };
}

interface VelocitySample {
  value: number;
  time: number;
}

const VELOCITY_WINDOW_MS = 100;
const MAX_VELOCITY = 6000;

/**
 * Tracks a short sliding window of pointer positions to compute smoothed release velocity (px/s).
 */
export class VelocityTracker {
  private samples: VelocitySample[] = [];

  add(value: number, time = typeof performance !== 'undefined' ? performance.now() : Date.now()): void {
    this.samples.push({ value, time });
    const cutoff = time - VELOCITY_WINDOW_MS;
    while (this.samples.length > 2 && this.samples[0].time < cutoff) {
      this.samples.shift();
    }
  }

  reset(): void {
    this.samples = [];
  }

  getVelocity(now = typeof performance !== 'undefined' ? performance.now() : Date.now()): number {
    if (this.samples.length < 2) return 0;
    const latest = this.samples[this.samples.length - 1];
    if (now - latest.time > VELOCITY_WINDOW_MS) return 0;

    const cutoff = latest.time - VELOCITY_WINDOW_MS;
    let earliest = latest;
    for (let i = this.samples.length - 2; i >= 0; i--) {
      if (this.samples[i].time < cutoff) break;
      earliest = this.samples[i];
    }

    const dtMs = latest.time - earliest.time;
    if (dtMs <= 0) return 0;
    const velocity = ((latest.value - earliest.value) / dtMs) * 1000;
    return Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, velocity));
  }
}
