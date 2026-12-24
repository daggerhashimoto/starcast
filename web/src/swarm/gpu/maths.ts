/**
 * The arithmetic of docs/SWARM.md, section 2, in WGSL.
 *
 * WGSL only has 32-bit whole numbers, so a 64-bit one is a pair, a `Wide`. There is no decimal
 * number anywhere: divisions and roots find one binary digit after the other.
 */

const EXP = [
  // round(2^30 * e^-n)
  `1073741824, 395007542, 145315154, 53458458, 19666268, 7234816, 2661540, 979126,
   360200, 132510, 48748, 17933, 6597, 2427, 893, 328, 121, 44, 16, 6, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0`,
  // round(2^30 * e^(-n / 64))
  `1073741824, 1057095000, 1040706261, 1024571606, 1008687096, 993048852, 977653056, 962495950,
   947573834, 932883063, 918420052, 904181269, 890163238, 876362536, 862775794, 849399695,
   836230973, 823266414, 810502851, 797937169, 785566300, 773387223, 761396966, 749592600,
   737971244, 726530060, 715266256, 704177080, 693259826, 682511829, 671930464, 661513148,
   651257337, 641160528, 631220255, 621434092, 611799650, 602314575, 592976553, 583783304,
   574732583, 565822180, 557049920, 548413661, 539911296, 531540747, 523299971, 515186957,
   507199724, 499336321, 491594829, 483973358, 476470046, 469083063, 461810604, 454650894,
   447602185, 440662757, 433830914, 427104989, 420483340, 413964350, 407546428, 401228006`,
  // round(2^30 * e^(-n / 4096))
  `1073741824, 1073479712, 1073217664, 1072955680, 1072693760, 1072431904, 1072170111, 1071908383,
   1071646719, 1071385118, 1071123581, 1070862109, 1070600700, 1070339354, 1070078073, 1069816855,
   1069555701, 1069294611, 1069033585, 1068772622, 1068511723, 1068250888, 1067990116, 1067729408,
   1067468764, 1067208183, 1066947666, 1066687213, 1066426823, 1066166497, 1065906234, 1065646035,
   1065385899, 1065125827, 1064865818, 1064605873, 1064345991, 1064086172, 1063826417, 1063566726,
   1063307098, 1063047533, 1062788032, 1062528593, 1062269219, 1062009907, 1061750659, 1061491474,
   1061232353, 1060973295, 1060714299, 1060455368, 1060196499, 1059937694, 1059678951, 1059420272,
   1059161656, 1058903103, 1058644614, 1058386187, 1058127824, 1057869523, 1057611286, 1057353111`,
];

export const MATHS = /* wgsl */ `
// A 64-bit number: the low half, then the high half, in two's complement.
alias Wide = vec2<u32>;

fn wide(x: i32) -> Wide {
  return Wide(u32(x), u32(x >> 31u));
}

fn add(a: Wide, b: Wide) -> Wide {
  let low = a.x + b.x;
  return Wide(low, a.y + b.y + select(0u, 1u, low < a.x));
}

fn subtract(a: Wide, b: Wide) -> Wide {
  return Wide(a.x - b.x, a.y - b.y - select(0u, 1u, a.x < b.x));
}

// Compares numbers that are not negative.
fn less(a: Wide, b: Wide) -> bool {
  return a.y < b.y || (a.y == b.y && a.x < b.x);
}

// The whole product. No step overflows, because 0xffff * 0xffff + 0xffff < 2^32.
fn times(a: u32, b: u32) -> Wide {
  let low = (a & 0xffffu) * (b & 0xffffu);
  let one = (a >> 16u) * (b & 0xffffu) + (low >> 16u);
  let two = (a & 0xffffu) * (b >> 16u) + (one & 0xffffu);
  return Wide(a * b, (a >> 16u) * (b >> 16u) + (one >> 16u) + (two >> 16u));
}

// x * m, for x of either sign.
fn scale(x: Wide, m: u32) -> Wide {
  let low = times(x.x, m);
  return Wide(low.x, low.y + x.y * m);
}

// x * 2^s, for s < 32.
fn up(x: Wide, s: u32) -> Wide {
  return Wide(x.x << s, (x.y << s) | ((x.x >> 1u) >> (31u - s)));
}

// x / 2^s rounded down, for s < 64.
fn down(x: Wide, s: u32) -> Wide {
  let high = i32(x.y);
  if (s < 32u) {
    return Wide((x.x >> s) | ((x.y << 1u) << (31u - s)), u32(high >> s));
  }
  return Wide(u32(high >> (s - 32u)), u32(high >> 31u));
}

// 2^s, for s < 64.
fn power(s: u32) -> Wide {
  let digit = 1u << (s & 31u);
  return select(Wide(digit, 0u), Wide(0u, digit), s > 31u);
}

// The rules' rsh, for 1 <= s < 63.
fn round_shift(x: Wide, s: u32) -> Wide {
  return down(add(x, power(s - 1u)), s);
}

fn fits(x: Wide) -> bool {
  return i32(x.y) == i32(x.x) >> 31u;
}

fn clip(x: Wide, most: i32) -> i32 {
  if (fits(x)) {
    return clamp(i32(x.x), -most, most);
  }
  return select(most, -most, i32(x.y) < 0);
}

// Adds to the running state. The sum needs 64 bits before it is limited.
fn moved(state: i32, y: Wide) -> i32 {
  let x = add(wide(state), y);
  let end = 2147483647 ^ (i32(x.y) >> 31u); // the smallest i32 if x is negative
  return select(end, i32(x.x), fits(x));
}

// Sums of products are kept as hi * 2^16 + lo, with lo >= 0.
fn whole(hi: i32, lo: i32) -> Wide {
  return add(Wide(u32(hi) << 16u, u32(hi >> 16u)), Wide(u32(lo), 0u));
}

// How large a number is without its sign, also for the smallest i32.
fn size(x: i32) -> u32 {
  return select(u32(x), 0u - u32(x), x < 0);
}

// Number of binary digits.
fn digits(m: u32) -> u32 {
  return 32u - countLeadingZeros(m);
}

// top / bottom rounded down, which must be below 2^count. Digit by digit, like on paper.
fn quotient(top: Wide, bottom: Wide, count: u32) -> u32 {
  var rest = top;
  var part = up(bottom, count);
  var q = 0u;
  for (var k = 0u; k < count; k++) {
    part = Wide((part.x >> 1u) | (part.y << 31u), part.y >> 1u);
    q <<= 1u;
    if (!less(rest, part)) {
      rest = subtract(rest, part);
      q |= 1u;
    }
  }
  return q;
}

// Something that many numbers are divided by. It has n digits, and inverse = 2^(n + 15) / by.
struct Divisor {
  by: Wide,
  n: u32,
  inverse: u32,
}

// For 0 < by < 2^46.
fn divisor(by: Wide) -> Divisor {
  let n = select(digits(by.x), 32u + digits(by.y), by.y > 0u);
  return Divisor(by, n, quotient(power(n + 15u), by, 17u));
}

// top / d.by rounded down, which must be below 2^15.
//
// top / by = (top / 2^(n - 1)) * (2^(n + 15) / by) / 2^16. Both factors are at most 2^16. Rounding
// each of them down makes the product smaller by less than 2 * 2^16, and the last step rounds
// down too. So q is never too large, and at most 2 too small.
fn divide(top: Wide, d: Divisor) -> u32 {
  var q = (down(top, d.n - 1u).x * d.inverse) >> 16u;
  var rest = subtract(top, scale(d.by, q));
  for (var k = 0u; k < 2u; k++) {
    if (!less(rest, d.by)) {
      rest = subtract(rest, d.by);
      q++;
    }
  }
  return q;
}

// The whole part of the square root of n <= 2^60. Two digits of n give one of the root. What is
// left never exceeds twice the root so far, so it fits 32 bits.
fn root(n: Wide) -> u32 {
  var rest = 0u;
  var r = 0u;
  for (var half = 0u; half < 2u; half++) {
    var ahead = select(n.x, n.y, half == 0u);
    for (var k = 0u; k < 16u; k++) {
      rest = (rest << 2u) | (ahead >> 30u);
      ahead <<= 2u;
      let t = (r << 2u) | 1u;
      r <<= 1u;
      if (rest >= t) {
        rest -= t;
        r |= 1u;
      }
    }
  }
  return r;
}

// n / d rounded down, for d < 2^16.
fn over(n: Wide, d: u32) -> Wide {
  let b = ((n.y % d) << 16u) | (n.x >> 16u);
  let c = ((b % d) << 16u) | (n.x & 0xffffu);
  return Wide(((b / d) << 16u) | (c / d), n.y / d);
}

// The r of a norm, from the sum of the squares of its d numbers.
fn size_of(squares: Wide, d: u32) -> u32 {
  return max(1u, root(up(over(squares, d), 16u)));
}

// One number of a norm: s * gain * 2^(y - 4) / r rounded down and limited.
fn normal(s: i32, gain: i32, y: u32, r: Divisor) -> i32 {
  let negative = (s ^ gain) < 0;
  var top = up(times(size(s), size(gain)), y - 4u);
  if (negative) {
    top = add(top, Wide(r.by.x - 1u, 0u)); // rounding down a negative number rounds its size up
  }
  var q = 32767u;
  if (less(top, up(r.by, 15u))) {
    q = divide(top, r);
  }
  return select(i32(q), -i32(q), negative);
}

const E0 = array<u32, 32>(${EXP[0]});
const E1 = array<u32, 64>(${EXP[1]});
const E2 = array<u32, 64>(${EXP[2]});

// a * b / 2^30, for a and b up to 2^30.
fn unit(a: u32, b: u32) -> u32 {
  let p = times(a, b);
  return (p.y << 2u) | (p.x >> 30u);
}

// The rules' expneg, with its argument limited to where the tables end.
fn exp_neg(z: u32) -> u32 {
  let y = min(z, 0x1ffffu);
  return unit(unit(E0[y >> 12u], E1[(y >> 6u) & 63u]), E2[y & 63u]);
}

// The w of the rules is 2^45 / bottom. As bottom <= 2^31, twice the rest always fits 32 bits.
fn silu(g: i32) -> i32 {
  let bottom = (1u << 30u) + exp_neg(size(g) << 4u);
  var rest = 1u << 29u;
  var w = 0;
  for (var k = 0u; k < 16u; k++) {
    rest <<= 1u;
    w <<= 1u;
    if (rest >= bottom) {
      rest -= bottom;
      w |= 1;
    }
  }
  return (g * select(w, 32768 - w, g < 0)) >> 15u;
}

// How well a query fits a key, from the sum of their products.
fn score(sum: Wide, ms: u32) -> i32 {
  let p = scale(sum, ms);
  return i32((p.y << 8u) | (p.x >> 24u));
}

// e * 2^14 / total rounded down, for e <= total.
fn share(e: u32, total: Divisor) -> u32 {
  return divide(up(Wide(e, 0u), 14u), total);
}

// Two 16-bit numbers in a word.
fn pack(x: vec2<i32>) -> u32 {
  return (u32(x.x) & 0xffffu) | (u32(x.y) << 16u);
}

fn halves(x: u32) -> vec2<i32> {
  return vec2<i32>(i32(x << 16u), i32(x)) >> vec2(16u);
}
`;
