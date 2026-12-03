import { describe, expect, it } from 'vitest';
import type { TrackModel, TrackPlane, Vec3 } from '../../src/formats/track';
import {
  ClosedTrackPolyline,
  RaceStandings,
  sampleClosedPolylineAtDistance,
} from '../../src/game';

/**
 * Generates a smooth figure-8 loop in XZ with an overpass at `(0, 0)` where
 * Leg A passes at `y = 0` heading NE and Leg B crosses at `y = 6 m` heading NW.
 */
function buildFigureEightPoints(samples = 80, radiusX = 120, radiusZ = 80): Vec3[] {
  const pts: Vec3[] = [];
  for (let i = 0; i < samples; i += 1) {
    const theta = (i / samples) * Math.PI * 2;
    const x = radiusX * Math.sin(theta);
    const z = radiusZ * Math.sin(theta) * Math.cos(theta);
    // Elevate the second crossing around theta = pi to y = 6 m while theta = 0 stays at y = 0 m
    const overpassBump = Math.exp(-Math.pow((theta - Math.PI) / 0.35, 2)) * 6;
    pts.push({ x, y: overpassBump, z });
  }
  return pts;
}

/**
 * Generates a tight hairpin circuit with two parallel straight legs separated by only 10 m.
 */
function buildHairpinPoints(): Vec3[] {
  const pts: Vec3[] = [];
  // Outbound leg: x = 0, z from 0 to -200 (20 segments of 10 m)
  for (let i = 0; i <= 20; i += 1) {
    pts.push({ x: 0, y: 0, z: -i * 10 });
  }
  // Semicircle hairpin turn around (5, -200), radius = 5 m
  for (let i = 1; i < 6; i += 1) {
    const a = Math.PI - (i / 6) * Math.PI;
    pts.push({ x: 5 + 5 * Math.cos(a), y: 0, z: -200 - 5 * Math.sin(a) });
  }
  // Return leg: x = 10, z from -200 back to 0 (20 segments of 10 m)
  for (let i = 0; i <= 20; i += 1) {
    pts.push({ x: 10, y: 0, z: -200 + i * 10 });
  }
  // Bottom turn back to (0, 0)
  for (let i = 1; i < 6; i += 1) {
    const a = (i / 6) * Math.PI;
    pts.push({ x: 5 + 5 * Math.cos(a), y: 0, z: 5 * Math.sin(a) });
  }
  return pts;
}

function makeSquareTrackModelFromCheckpointsOnly(): TrackModel {
  const checkpoints: TrackPlane[] = [
    { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 0, z: -1 }, width: 30 },
    { point: { x: 0, y: 0, z: -100 }, normal: { x: 1, y: 0, z: 0 }, width: 30 },
    { point: { x: 100, y: 0, z: -100 }, normal: { x: 0, y: 0, z: 1 }, width: 30 },
    { point: { x: 100, y: 0, z: 0 }, normal: { x: -1, y: 0, z: 0 }, width: 30 },
  ];
  return {
    coordinateSystem: {
      right: '+X',
      up: '+Y',
      forward: '-Z',
      unitsPerMeter: 64,
      unitMeters: 1 / 64,
      windingOrder: 'ccw',
    },
    render: [],
    lod1Render: [],
    segments: [],
    bounds: { min: { x: 0, y: 0, z: -100 }, max: { x: 100, y: 1, z: 0 } },
    textureAtlas: null,
    startGrid: [],
    checkpoints,
    trackLengthMeters: 400,
    warnings: [],
  };
}

describe('ClosedTrackPolyline & RaceStandings (M10.3)', () => {
  it('computes continuous arc-length progress, tangents, and signed lateral offsets around a closed loop', () => {
    const square: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: -100 },
      { x: 100, y: 0, z: -100 },
      { x: 100, y: 0, z: 0 },
    ];
    const poly = new ClosedTrackPolyline(square);
    expect(poly.getTotalLengthMeters()).toBeCloseTo(400, 6);

    // Along first straight (-Z forward): +X is right (+lateral), -X is left (-lateral)
    const pRight = poly.projectPoint({ x: 4, y: 0, z: -25 });
    expect(pRight.segmentIndex).toBe(0);
    expect(pRight.lapProgressMeters).toBeCloseTo(25, 5);
    expect(pRight.lateralOffsetMeters).toBeCloseTo(4, 5);
    expect(pRight.tangent).toEqual({ x: 0, y: 0, z: -1 });

    const pLeft = poly.projectPoint({ x: -3, y: 0, z: -75 }, { hintSegmentIndex: pRight.segmentIndex });
    expect(pLeft.lapProgressMeters).toBeCloseTo(75, 5);
    expect(pLeft.lateralOffsetMeters).toBeCloseTo(-3, 5);
    expect(pLeft.usedLocalWindow).toBe(true);

    // Along second straight (+X forward): +Z is right
    const pTop = poly.projectPoint({ x: 60, y: 0, z: -98 }, { hintSegmentIndex: pLeft.segmentIndex });
    expect(pTop.segmentIndex).toBe(1);
    expect(pTop.lapProgressMeters).toBeCloseTo(160, 5);
    expect(pTop.lateralOffsetMeters).toBeCloseTo(2, 5);
    expect(pTop.tangent).toEqual({ x: 1, y: 0, z: 0 });
  });

  it('prevents crossover jumps on a figure-8 circuit and tight parallel-leg jumps on a hairpin', () => {
    // 1. Figure-8 crossover
    const fig8 = new ClosedTrackPolyline(buildFigureEightPoints(80));
    const totalLen = fig8.getTotalLengthMeters();
    const standings = new RaceStandings({ centerline: fig8.getPoints() });

    const pts = fig8.getPoints();
    standings.registerRacer('car', pts[0]!);

    let prevProgress = 0;
    for (let i = 1; i < pts.length; i += 1) {
      const proj = standings.updateRacer('car', { position: pts[i]!, completedLaps: 0 });
      expect(proj.usedLocalWindow).toBe(true);
      // Progress must advance smoothly without jumping halfway around the figure-8 (~50% of loop)
      const delta = proj.lapProgressMeters - prevProgress;
      expect(delta).toBeGreaterThan(0);
      expect(delta).toBeLessThan(totalLen * 0.1);
      prevProgress = proj.lapProgressMeters;
    }

    // 2. Tight hairpin (outbound at x = 0, return at x = 10; test car drifted 3 m right of outbound leg -> x = 3)
    const hairpin = new ClosedTrackPolyline(buildHairpinPoints());
    const hpStandings = new RaceStandings({ centerline: hairpin.getPoints() });
    const hpPts = hairpin.getPoints();
    hpStandings.registerRacer('hp', hpPts[0]!);

    let lastHpProgress = 0;
    for (let i = 1; i < hpPts.length; i += 1) {
      const p = hpPts[i]!;
      const offsetX = i <= 20 ? 3.5 : 0; // Push closer to parallel return leg on outbound straight
      const proj = hpStandings.updateRacer('hp', {
        position: { x: p.x + offsetX, y: p.y, z: p.z },
        completedLaps: 0,
      });
      expect(proj.usedLocalWindow).toBe(true);
      expect(proj.lapProgressMeters).toBeGreaterThan(lastHpProgress - 1);
      expect(proj.lapProgressMeters - lastHpProgress).toBeLessThan(40);
      lastHpProgress = proj.lapProgressMeters;
    }
  });

  it('falls back cleanly to global projection after a long teleport/reset', () => {
    const poly = new ClosedTrackPolyline(buildHairpinPoints());
    const startProj = poly.projectPoint({ x: 0, y: 0, z: -10 });
    expect(startProj.usedLocalWindow).toBe(false);

    // Teleport 190 m down the track (far outside local window & 45 m threshold)
    const teleported = poly.projectPoint(
      { x: 10, y: 0, z: -195 },
      { hintSegmentIndex: startProj.segmentIndex },
    );
    expect(teleported.usedLocalWindow).toBe(false);
    expect(teleported.distanceToCenterlineMeters).toBeLessThan(1);

    // Next nearby step resumes local window tracking
    const next = poly.projectPoint(
      { x: 10, y: 0, z: -185 },
      { hintSegmentIndex: teleported.segmentIndex },
    );
    expect(next.usedLocalWindow).toBe(true);
  });

  it('ranks 6 racers accurately across standing-start grid, overtakes, lapped cars, finished racers, and exact ties', () => {
    const square: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: -100 },
      { x: 100, y: 0, z: -100 },
      { x: 100, y: 0, z: 0 },
    ];
    const cum = [0, 100, 200, 300, 400];
    const posAt = (s: number): Vec3 => sampleClosedPolylineAtDistance(square, cum, s).point;

    const standings = new RaceStandings({ centerline: square });

    // Standing-start behind Start/Finish (s = 395, 385, 375 with lapStarted = false)
    standings.registerRacer('pole', posAt(395), { gridOrder: 0, lapStarted: false });
    standings.registerRacer('p2', posAt(385), { gridOrder: 1, lapStarted: false });
    standings.registerRacer('p3', posAt(375), { gridOrder: 2, lapStarted: false });
    standings.registerRacer('p4', posAt(375), { gridOrder: 3, lapStarted: false }); // exact tie with p3 -> gridOrder breaks tie
    standings.registerRacer('p5', posAt(365), { gridOrder: 4, lapStarted: false });
    standings.registerRacer('p6', posAt(355), { gridOrder: 5, lapStarted: false });

    const gridOrder = standings.getStandings();
    expect(gridOrder.map((s) => s.racerId)).toEqual(['pole', 'p2', 'p3', 'p4', 'p5', 'p6']);
    expect(gridOrder[0]?.totalProgressMeters).toBeCloseTo(-5, 4);
    expect(gridOrder[1]?.totalProgressMeters).toBeCloseTo(-15, 4);
    expect(gridOrder[0]?.position).toBe(1);
    expect(gridOrder[5]?.position).toBe(6);

    // Mid-race: p2 overtakes pole on Lap 2; p6 is lapped on Lap 1
    standings.updateRacer('pole', { position: posAt(120), completedLaps: 1, lapStarted: true });
    standings.updateRacer('p2', { position: posAt(180), completedLaps: 1, lapStarted: true });
    standings.updateRacer('p3', { position: posAt(90), completedLaps: 1, lapStarted: true });
    standings.updateRacer('p4', { position: posAt(50), completedLaps: 1, lapStarted: true });
    standings.updateRacer('p5', { position: posAt(10), completedLaps: 1, lapStarted: true });
    standings.updateRacer('p6', { position: posAt(380), completedLaps: 0, lapStarted: true });

    const midRace = standings.getStandings();
    expect(midRace.map((s) => s.racerId)).toEqual(['p2', 'pole', 'p3', 'p4', 'p5', 'p6']);
    expect(midRace[0]?.gapToLeaderMeters).toBe(0);
    expect(midRace[1]?.gapToLeaderMeters).toBeCloseTo(60, 4);
    expect(midRace[5]?.totalProgressMeters).toBeCloseTo(380, 4);

    // Finish phase: p3 finishes first (28.5 s), p2 finishes second (29.1 s); pole still racing with higher post-line coast distance
    standings.updateRacer('p3', {
      position: posAt(5),
      completedLaps: 3,
      finished: true,
      finishTimeSec: 28.5,
    });
    standings.updateRacer('p2', {
      position: posAt(2),
      completedLaps: 3,
      finished: true,
      finishTimeSec: 29.1,
    });
    standings.updateRacer('pole', {
      position: posAt(395),
      completedLaps: 2,
      finished: false,
      finishTimeSec: null,
    });

    const finishedBoard = standings.getStandings();
    expect(finishedBoard[0]).toMatchObject({ racerId: 'p3', position: 1, finished: true, gapToLeaderSec: 0 });
    expect(finishedBoard[1]).toMatchObject({ racerId: 'p2', position: 2, finished: true });
    expect(finishedBoard[1]?.gapToLeaderSec).toBeCloseTo(0.6, 6);
    expect(finishedBoard[2]).toMatchObject({ racerId: 'pole', position: 3, finished: false, gapToLeaderSec: null });
  });

  it('builds cleanly from TrackModel falling back to ordered checkpoint centers when racingLine and segments are absent', () => {
    const model = makeSquareTrackModelFromCheckpointsOnly();
    const standings = RaceStandings.fromTrackModel(model);
    expect(standings.getTrackLengthMeters()).toBeCloseTo(400, 4);

    standings.registerRacer('solo', { x: 0, y: 0, z: -40 });
    const s = standings.getRacerStanding('solo');
    expect(s.position).toBe(1);
    expect(s.totalRacers).toBe(1);
    expect(s.lapProgressMeters).toBeCloseTo(40, 4);
  });
});
