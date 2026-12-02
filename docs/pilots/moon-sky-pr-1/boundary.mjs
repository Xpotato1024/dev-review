const scale = 2 ** 45;
const halfTurn = 180n * BigInt(scale);

function ticks(degrees) {
  if (!Number.isFinite(degrees) || !Number.isInteger(degrees * scale)) {
    throw new RangeError('Angle outside the fixed input grid');
  }
  return BigInt(degrees * scale);
}

function expectedDelta(from, to) {
  const displacement = ticks(to) - ticks(from);
  for (let k = -5n; k <= 5n; k++) {
    const shifted = displacement + k * 2n * halfTurn;
    if (shifted >= -halfTurn && shifted < halfTurn) return Number(shifted) / scale;
  }
  throw new RangeError('Angle pair outside the planned turn range');
}

function circularDistance(a, b) {
  let angle = a % 360;
  if (angle >= 180) angle -= 360;
  if (angle < -180) angle += 360;
  const lo = Math.min(angle, b);
  const hi = Math.max(angle, b);
  // Measure the two distances to the seam before adding them, retaining sub-ULP gaps near 360.
  return Math.min(hi - lo, (180 - hi) + (lo + 180));
}

export function compareBoundary(cases, signedAzimuthDelta) {
  return cases.map(({ id, from, to }) => {
    const expected = expectedDelta(from, to);
    const actual = signedAzimuthDelta(from, to);
    const finite = Number.isFinite(actual);
    const pass = finite && actual >= -180 && actual < 180 && Math.sign(actual) === Math.sign(expected) &&
      (expected === -180 ? actual === -180 : Math.abs(actual - expected) <= 1e-12);
    return { id, from, to, expected, actual: finite ? actual : null, pass,
      circular_error_deg: finite ? circularDistance(actual, expected) : null };
  });
}
