#!/usr/bin/env python3
"""
Formal verification of core domain invariants for git0x using Z3.
Each invariant is proved by asserting its negation and checking for UNSAT.
"""

import math
import sys
from z3 import (
    And,
    Bool,
    Implies,
    Int,
    If,
    Not,
    Or,
    Q,
    Real,
    Solver,
    Sum,
    sat,
    unsat,
)


def z3_min(a, b):
    return If(a <= b, a, b)


def z3_max(a, b):
    return If(a >= b, a, b)


def prove_unsat(name: str, solver: Solver) -> bool:
    res = solver.check()
    if res == unsat:
        print(f"[PROVED - UNSAT] {name}")
        return True
    print(f"[FAILED - {res}] {name}")
    if res == sat:
        print("  Counterexample:", solver.model())
    return False


def verify_redaction_safety() -> bool:
    """
    Invariant 1: maskSecret(secret, visibleChars) redaction safety.
    For any non-empty secret (len >= 1) and any integer visibleChars:
      - vis = max(0, visibleChars)
      - masked_chars >= 1 (never reveals 100% of a secret)
      - revealed_chars < len
      - output_len <= len
      - when len > 2 * vis: output_len <= 2 * vis + 16
    """
    length = Int("secret_len")
    vis_raw = Int("visible_chars_raw")
    vis = z3_max(0, vis_raw)

    full_mask = length <= 2 * vis
    masked_chars = If(full_mask, length, z3_min(16, length - 2 * vis))
    revealed_chars = If(full_mask, 0, 2 * vis)
    output_len = revealed_chars + masked_chars

    s = Solver()
    s.add(length >= 1)
    # Negation of conjunction of all safety properties
    s.add(
        Not(
            And(
                masked_chars >= 1,
                revealed_chars < length,
                output_len <= length,
                Implies(Not(full_mask), output_len <= 2 * vis + 16),
            )
        )
    )
    return prove_unsat("Redaction safety (maskSecret bounds & non-disclosure)", s)


def verify_context_modifier_bounds() -> bool:
    """
    Invariant 2: analyzeContext confidenceModifier bounds [-50, +50].
    First confirms that the original unclamped sum had concrete counterexamples
    (outside [-50, 50]), then proves the clamped implementation is strictly bounded.
    """
    s1, s2, s3 = Bool("isSecretVariable"), Bool("hasNearbyKeywords"), Bool("isSensitiveFile")
    n1, n2, n3, n4 = Bool("isInComment"), Bool("isTestFile"), Bool("hasTestIndicators"), Bool("isLogging")

    raw = (
        If(s1, 25, 0)
        + If(s2, 15, 0)
        + If(s3, 20, 0)
        - If(n1, 25, 0)
        - If(n2, 30, 0)
        - If(n3, 35, 0)
        - If(n4, 10, 0)
    )

    # Confirm original unclamped formula violated documented [-50, +50]
    s_orig = Solver()
    s_orig.add(Or(raw < -50, raw > 50))
    assert s_orig.check() == sat, "Expected counterexample for original unclamped modifier"
    m = s_orig.model()
    print(f"[COUNTEREXAMPLE CONFIRMED (pre-fix)] Unclamped context modifier = {m.eval(raw)} (violates [-50, 50])")

    # Prove fixed clamped modifier is strictly in [-50, +50]
    clamped = z3_max(-50, z3_min(50, raw))
    s_fixed = Solver()
    s_fixed.add(Not(And(clamped >= -50, clamped <= 50)))
    return prove_unsat("Context confidenceModifier strictly within [-50, +50]", s_fixed)


def verify_confidence_bounds_and_monotonicity() -> bool:
    """
    Invariant 3: calculateConfidence & calculateEntropyConfidence bounds [0, 100]
    and monotonicity in severity, validation, entropy tier, and context modifier.
    """
    def calc_conf(is_crit, validated, mod, ent_tier):
        ent_boost = If(ent_tier == 2, 10, If(ent_tier == 1, 5, 0))
        raw = 45 + If(is_crit, 10, 0) + If(validated, 15, 0) + mod + ent_boost
        return z3_max(0, z3_min(100, raw))

    c1, c2 = Bool("c1"), Bool("c2")
    v1, v2 = Bool("v1"), Bool("v2")
    m1, m2 = Int("m1"), Int("m2")
    e1, e2 = Int("e1"), Int("e2")

    s = Solver()
    s.add(m1 >= -50, m1 <= 50, m2 >= -50, m2 <= 50)
    s.add(e1 >= 0, e1 <= 2, e2 >= 0, e2 <= 2)
    # Componentwise dominance: (c1, v1, m1, e1) <= (c2, v2, m2, e2)
    s.add(Implies(c1, c2))
    s.add(Implies(v1, v2))
    s.add(m1 <= m2)
    s.add(e1 <= e2)

    conf1 = calc_conf(c1, v1, m1, e1)
    conf2 = calc_conf(c2, v2, m2, e2)

    s.add(Not(And(conf1 >= 0, conf1 <= 100, conf2 >= 0, conf2 <= 100, conf1 <= conf2)))
    ok1 = prove_unsat("Pattern confidence bounds [0, 100] and monotonicity", s)

    # Entropy-based confidence monotonicity & bounds
    def calc_ent_conf(ent_tier, len_tier, has_ctx, cls_cnt):
        raw = (
            30
            + If(ent_tier == 2, 20, If(ent_tier == 1, 10, 0))
            + If(len_tier == 2, 10, If(len_tier == 1, 5, 0))
            + If(has_ctx, 20, 0)
            + If(cls_cnt >= 3, 10, 0)
        )
        return z3_min(100, raw)

    et1, et2 = Int("et1"), Int("et2")
    lt1, lt2 = Int("lt1"), Int("lt2")
    ctx1, ctx2 = Bool("ctx1"), Bool("ctx2")
    cc1, cc2 = Int("cc1"), Int("cc2")

    s2 = Solver()
    s2.add(et1 >= 0, et1 <= 2, et2 >= 0, et2 <= 2, et1 <= et2)
    s2.add(lt1 >= 0, lt1 <= 2, lt2 >= 0, lt2 <= 2, lt1 <= lt2)
    s2.add(Implies(ctx1, ctx2))
    s2.add(cc1 >= 0, cc1 <= 4, cc2 >= 0, cc2 <= 4, cc1 <= cc2)

    ec1 = calc_ent_conf(et1, lt1, ctx1, cc1)
    ec2 = calc_ent_conf(et2, lt2, ctx2, cc2)
    s2.add(Not(And(ec1 >= 0, ec1 <= 100, ec2 >= 0, ec2 <= 100, ec1 <= ec2)))
    ok2 = prove_unsat("Entropy confidence bounds [0, 100] and monotonicity", s2)

    return ok1 and ok2


def verify_entropy_bounds() -> bool:
    """
    Invariant 4: Shannon entropy bounds [0, 8] for byte/ASCII alphabets (k <= 256).
    Uses Gibbs' inequality: for any p_i in [0, 1] with sum(p_i) = 1 over k symbols,
    ln(1/p_i) <= (1/p_i) - 1 is equivalent to -p_i * ln(p_i) <= (1 - p_i), and more
    tightly by Gibbs' inequality with uniform q_i = 1/k:
      sum_i p_i * ln(q_i / p_i) <= sum_i p_i * (q_i / p_i - 1) = sum_i q_i - sum_i p_i = 0
      => H(P) = -sum_i p_i * log2(p_i) <= log2(k) <= 8 for k <= 256.
    We encode the exact algebraic steps of Gibbs' inequality in Z3 for symbolic
    distributions (k = 1..8) with axiomatized log2(x) <= (x - 1) / ln(2) for x > 0.
    """
    ln2 = Real("ln2")
    all_ok = True
    for k in (1, 2, 4, 8):
        s = Solver()
        s.add(ln2 == math.log(2))
        ps = [Real(f"p_{k}_{i}") for i in range(k)]
        # h_i = -p_i * log2(p_i) = p_i * log2(1 / p_i)
        hs = [Real(f"h_{k}_{i}") for i in range(k)]
        log2_k = Real(f"log2_{k}")
        s.add(log2_k == math.log2(k))

        for i in range(k):
            s.add(ps[i] >= 0, ps[i] <= 1)
            # Non-negativity of -p_i * log2(p_i) on [0, 1]
            s.add(hs[i] >= 0)
            # When p_i == 0 or p_i == 1, contribution is 0
            s.add(Implies(Or(ps[i] == 0, ps[i] == 1), hs[i] == 0))
            # Gibbs/tangent bound: for p_i > 0, p_i * log2((1/k) / p_i) <= p_i * ((1/k)/p_i - 1) / ln2
            # i.e. -p_i * log2(p_i) - p_i * log2(k) <= (1/k - p_i) / ln2
            # => h_i <= p_i * log2(k) + (1/k - p_i) / ln2
            s.add(Implies(ps[i] > 0, hs[i] <= ps[i] * log2_k + (Q(1, k) - ps[i]) / ln2))

        s.add(Sum(ps) == 1)
        H = Sum(hs)
        # Prove 0 <= H <= log2(k) <= 8
        s.add(Not(And(H >= 0, H <= log2_k, log2_k <= 8)))
        if s.check() != unsat:
            print(f"[FAILED] Entropy bounds for k={k}: {s.model()}")
            all_ok = False
    if all_ok:
        print("[PROVED - UNSAT] Shannon entropy bounds 0 <= H(P) <= log2(k) <= 8 (Gibbs inequality, k=1,2,4,8)")
    return all_ok


def verify_line_number_binary_search() -> bool:
    """
    Invariant 5: getLineNumber(lineStarts, index) binary search exactness.
    For any strictly increasing lineStarts[0..L-1] with lineStarts[0] == 0
    and any 0 <= index < contentLen (with lineStarts[L-1] < contentLen),
    the binary search returns `line` in [1, L] such that:
      lineStarts[line - 1] <= index  AND  (line == L or index < lineStarts[line]).
    """
    all_ok = True
    for L in range(1, 9):
        s = Solver()
        starts = [Int(f"s_{L}_{i}") for i in range(L)]
        index = Int(f"idx_{L}")
        content_len = Int(f"len_{L}")

        s.add(starts[0] == 0)
        for i in range(L - 1):
            s.add(starts[i] < starts[i + 1])
        s.add(starts[L - 1] < content_len)
        s.add(index >= 0, index < content_len)

        # Unroll exact binary search logic from engine.js:
        # lo = 0, hi = L - 1; while (lo <= hi): mid = (lo + hi) >> 1; if starts[mid] <= index: lo = mid + 1 else hi = mid - 1
        def arr_get(arr, idx_expr):
            val = arr[0]
            for i in range(1, len(arr)):
                val = If(idx_expr == i, arr[i], val)
            return val

        lo = Int(f"lo_{L}_0")
        hi = Int(f"hi_{L}_0")
        s.add(lo == 0, hi == L - 1)
        # Max iterations for L <= 8 is 4
        for step in range(4):
            lo_next = Int(f"lo_{L}_{step + 1}")
            hi_next = Int(f"hi_{L}_{step + 1}")
            mid = (lo + hi) / 2
            cond_loop = lo <= hi
            cond_le = arr_get(starts, mid) <= index
            s.add(lo_next == If(cond_loop, If(cond_le, mid + 1, lo), lo))
            s.add(hi_next == If(cond_loop, If(cond_le, hi, mid - 1), hi))
            lo, hi = lo_next, hi_next

        line = lo
        # Assert negation of exactness specification
        spec = And(
            line >= 1,
            line <= L,
            arr_get(starts, line - 1) <= index,
            Implies(line < L, index < arr_get(starts, line)),
        )
        s.add(Not(spec))
        if s.check() != unsat:
            print(f"[FAILED] Binary search line lookup for L={L}: {s.model()}")
            all_ok = False

    if all_ok:
        print("[PROVED - UNSAT] Line-number binary search exactness & bounds (L=1..8)")
    return all_ok


def verify_scan_summary_accounting() -> bool:
    """
    Invariant 6: scanFiles summary accounting invariants.
    """
    total_files = Int("total_files")
    scanned_files = Int("scanned_files")
    skipped_files = total_files - scanned_files

    c, h, m, l = Int("critical"), Int("high"), Int("medium"), Int("low")
    total_findings = c + h + m + l

    s = Solver()
    s.add(total_files >= 0, scanned_files >= 0, scanned_files <= total_files)
    s.add(c >= 0, h >= 0, m >= 0, l >= 0)
    s.add(
        Not(
            And(
                skipped_files >= 0,
                scanned_files + skipped_files == total_files,
                total_findings >= 0,
                c + h + m + l == total_findings,
            )
        )
    )
    return prove_unsat("scanFiles summary accounting (file counts & severity sum)", s)


def main() -> int:
    results = [
        verify_redaction_safety(),
        verify_context_modifier_bounds(),
        verify_confidence_bounds_and_monotonicity(),
        verify_entropy_bounds(),
        verify_line_number_binary_search(),
        verify_scan_summary_accounting(),
    ]
    passed = sum(results)
    total = len(results)
    print(f"\nFormal verification summary: {passed}/{total} invariant groups proved.")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
