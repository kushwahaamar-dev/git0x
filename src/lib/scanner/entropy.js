/**
 * Entropy Analysis Module
 * Fast Shannon entropy calculation and context-gated high-entropy secret detection
 */

import { isFalsePositive } from './filters.js';
import { hasSecretKeywordsNearby } from './context.js';

// Reusable ASCII frequency buffer (avoids per-call object/Map allocations)
const ASCII_COUNTS = new Uint32Array(128);
const TOUCHED_CODES = new Uint8Array(128);

// Single-pass candidate extractor (quoted strings + assignment values, 24-200 chars)
const CANDIDATE_REGEX = /"([^"]{24,200})"|'([^']{24,200})'|`([^`]{24,200})`|[=:]\s*([A-Za-z0-9+/=_-]{24,200})(?=\s*(?:[,;\n\r]|$))/g;

/**
 * Calculate Shannon entropy of a string (0-8 bits for byte/ASCII symbols)
 */
export function calculateEntropy(str) {
    if (!str || str.length === 0) return 0;

    const len = str.length;
    let touched = 0;
    let nonAscii = null;

    for (let i = 0; i < len; i++) {
        const code = str.charCodeAt(i);
        if (code < 128) {
            if (ASCII_COUNTS[code] === 0) {
                TOUCHED_CODES[touched++] = code;
            }
            ASCII_COUNTS[code]++;
        } else {
            if (!nonAscii) nonAscii = new Map();
            nonAscii.set(code, (nonAscii.get(code) || 0) + 1);
        }
    }

    if (touched === 1 && !nonAscii) {
        ASCII_COUNTS[TOUCHED_CODES[0]] = 0;
        return 0;
    }

    let entropy = 0;

    for (let i = 0; i < touched; i++) {
        const code = TOUCHED_CODES[i];
        const freq = ASCII_COUNTS[code];
        ASCII_COUNTS[code] = 0;
        const p = freq / len;
        entropy -= p * Math.log2(p);
    }

    if (nonAscii) {
        for (const freq of nonAscii.values()) {
            const p = freq / len;
            entropy -= p * Math.log2(p);
        }
    }

    return entropy > 0 ? entropy : 0;
}

/**
 * Calculate normalized entropy in [0, 1]
 */
export function calculateNormalizedEntropy(str) {
    if (!str || str.length <= 1) return 0;

    const entropy = calculateEntropy(str);
    const maxEntropy = Math.log2(str.length);

    return maxEntropy > 0 ? Math.min(1, entropy / maxEntropy) : 0;
}

/**
 * Analyze character class diversity in a single pass
 */
export function analyzeCharacterClasses(str) {
    let lowercase = false;
    let uppercase = false;
    let digits = false;
    let special = false;

    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c >= 97 && c <= 122) lowercase = true;
        else if (c >= 65 && c <= 90) uppercase = true;
        else if (c >= 48 && c <= 57) digits = true;
        else special = true;

        if (lowercase && uppercase && digits && special) break;
    }

    const count = (lowercase ? 1 : 0) + (uppercase ? 1 : 0) + (digits ? 1 : 0) + (special ? 1 : 0);

    return {
        lowercase,
        uppercase,
        digits,
        special,
        count,
        hasMultiple: count >= 2,
    };
}

function calculateEntropyConfidence(str, entropy, hasContext, charClasses) {
    let confidence = 30;

    if (entropy > 5.5) confidence += 20;
    else if (entropy > 5.0) confidence += 10;

    if (str.length >= 32) confidence += 10;
    else if (str.length >= 24) confidence += 5;

    if (hasContext) confidence += 20;

    if (charClasses.count >= 3) confidence += 10;

    return Math.min(100, confidence);
}

/**
 * Check if string appears to be a real secret based on entropy analysis
 */
export function isLikelySecret(str, content = '', matchIndex = 0) {
    if (str.length < 24) return { likely: false, reason: 'too_short' };
    if (str.length > 500) return { likely: false, reason: 'too_long' };

    const hasContext = hasSecretKeywordsNearby(content, matchIndex, 80);
    if (!hasContext) {
        return { likely: false, reason: 'no_context' };
    }

    const charClasses = analyzeCharacterClasses(str);
    if (!charClasses.hasMultiple) {
        return { likely: false, reason: 'single_char_class' };
    }

    const entropy = calculateEntropy(str);
    if (entropy < 5.0) return { likely: false, reason: 'low_entropy', entropy };

    if (isFalsePositive(str, { entropy })) {
        return { likely: false, reason: 'false_positive', entropy };
    }

    return {
        likely: true,
        entropy,
        charClasses,
        confidence: calculateEntropyConfidence(str, entropy, hasContext, charClasses),
    };
}

function buildLineStarts(content) {
    const starts = [0];
    let pos = content.indexOf('\n');
    while (pos !== -1) {
        starts.push(pos + 1);
        pos = content.indexOf('\n', pos + 1);
    }
    return starts;
}

function lineNumberAt(lineStarts, index) {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (lineStarts[mid] <= index) lo = mid + 1;
        else hi = mid - 1;
    }
    return lo;
}

/**
 * Find potential secrets using entropy analysis
 */
export function findEntropySecrets(content, lineStarts = null) {
    const findings = [];
    let starts = Array.isArray(lineStarts) ? lineStarts : null;

    CANDIDATE_REGEX.lastIndex = 0;
    let match;

    while ((match = CANDIDATE_REGEX.exec(content)) !== null) {
        let str;
        let type;
        if (match[1] !== undefined) {
            str = match[1];
            type = 'double_quoted';
        } else if (match[2] !== undefined) {
            str = match[2];
            type = 'single_quoted';
        } else if (match[3] !== undefined) {
            str = match[3];
            type = 'template';
        } else {
            str = match[4];
            type = 'assignment';
        }

        const analysis = isLikelySecret(str, content, match.index);
        if (analysis.likely) {
            if (!starts) starts = buildLineStarts(content);
            findings.push({
                match: str,
                index: match.index,
                line: lineNumberAt(starts, match.index),
                entropy: analysis.entropy,
                confidence: analysis.confidence,
                type: 'high_entropy',
                extractionMethod: type,
            });
        }
    }

    return findings;
}

export default {
    calculateEntropy,
    calculateNormalizedEntropy,
    analyzeCharacterClasses,
    isLikelySecret,
    findEntropySecrets,
};
