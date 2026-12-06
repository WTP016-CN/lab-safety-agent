import { describe, expect, it } from 'vitest';
import {
  SPRING_PRESETS,
  VelocityTracker,
  project,
  rubberband,
  stepSpring,
} from '../src/utils/spring';

describe('Apple fluid spring & gesture physics', () => {
  it('computes Apple momentum projection accurately', () => {
    expect(project(1000, 0.998)).toBeCloseTo(499, 5);
    expect(project(0, 0.998)).toBe(0);
    expect(project(-500, 0.998)).toBeCloseTo(-249.5, 5);
  });

  it('applies progressive rubber-band resistance bounded by dimension', () => {
    expect(rubberband(0, 400)).toBe(0);
    expect(rubberband(100, 0)).toBe(0);

    const small = rubberband(40, 390);
    const medium = rubberband(150, 390);
    const huge = rubberband(5000, 390);
    expect(small).toBeGreaterThan(0);
    expect(small).toBeLessThan(40);
    expect(medium).toBeGreaterThan(small);
    expect(huge).toBeGreaterThan(medium);
    expect(huge).toBeLessThan(390);

    const neg = rubberband(-80, 390);
    expect(neg).toBeLessThan(0);
    expect(neg).toBe(-rubberband(80, 390));
  });

  it('settles critically damped springs cleanly without overshoot', () => {
    let value = 0;
    let velocity = 0;
    let settled = false;
    let maxVal = 0;

    for (let i = 0; i < 120; i++) {
      const step = stepSpring(value, velocity, 100, 1 / 60, SPRING_PRESETS.sheet);
      value = step.value;
      velocity = step.velocity;
      settled = step.settled;
      maxVal = Math.max(maxVal, value);
      if (settled) break;
    }

    expect(settled).toBe(true);
    expect(value).toBe(100);
    expect(maxVal).toBeLessThanOrEqual(100.01);
  });

  it('hands off flick velocity and settles under-damped springs at target', () => {
    let value = 120;
    let velocity = -1400;
    let settled = false;

    for (let i = 0; i < 180; i++) {
      const step = stepSpring(value, velocity, 0, 1 / 60, SPRING_PRESETS.sheetFlick);
      value = step.value;
      velocity = step.velocity;
      settled = step.settled;
      if (settled) break;
    }

    expect(settled).toBe(true);
    expect(value).toBe(0);
  });

  it('preserves velocity continuity on mid-flight target reversal', () => {
    let value = 0;
    let velocity = 0;

    for (let i = 0; i < 6; i++) {
      const step = stepSpring(value, velocity, 400, 1 / 60, SPRING_PRESETS.sheet);
      value = step.value;
      velocity = step.velocity;
    }

    expect(velocity).toBeGreaterThan(500);
    const reverseStep = stepSpring(value, velocity, 0, 1 / 60, SPRING_PRESETS.sheet);
    // Velocity blends downward smoothly rather than jumping immediately to negative
    expect(reverseStep.velocity).toBeLessThan(velocity);
    expect(reverseStep.velocity).toBeGreaterThan(0);
  });

  it('tracks release velocity over a 100ms window and zeroes out after pauses', () => {
    const tracker = new VelocityTracker();
    tracker.add(0, 1000);
    tracker.add(25, 1025);
    tracker.add(60, 1050);

    expect(tracker.getVelocity(1055)).toBeCloseTo(1200, 3);
    expect(tracker.getVelocity(1200)).toBe(0);

    tracker.reset();
    expect(tracker.getVelocity(1055)).toBe(0);
  });
});
