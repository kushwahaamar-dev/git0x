/**
 * False Positive Filters
 * Detects and filters out strings that look like secrets but aren't
 */

// UUID pattern (v1-v5)
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Common hex hash pattern (MD5=32, SHA1=40, SHA256=64, SHA512=128, optional 0x prefix)
const HASH_PATTERN = /^(?:0x)?(?:[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{128})$/i;

// Known placeholder/example patterns (combined for fast single-pass matching)
const PLACEHOLDER_REGEX = /^(?:x{3,}|0{8,}|1{8,}|<.*>|\[.*\]|\$\{.*\}|%[a-z_]+%|(?:abc|123|0123|1234|abcd|qwert))|(?:example|sample|test|demo|dummy|fake|placeholder|your[-_]?|insert[-_]?|replace[-_]?)/i;
const REPEATING_CHAR_REGEX = /^(.)\1{7,}$/;
const BASE64_SHAPE_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64_PLACEHOLDER_REGEX = /(?:example|test|demo|localhost)/i;

// Known non-secret high-entropy string prefixes
const FALSE_POSITIVE_PREFIXES = [
    'data:image/',
    'data:application/',
    'http://',
    'https://',
    'file://',
    'mailto:',
    'tel:',
];

// Common variable names that hold non-secrets
const BENIGN_VARIABLE_NAMES = [
    'id', 'uuid', 'guid', 'hash', 'checksum', 'digest',
    'signature', 'nonce', 'salt', 'iv', 'vector',
    'session', 'transaction', 'request', 'response',
    'version', 'revision', 'commit', 'ref', 'sha',
];

export function isUUID(str) {
    return str.length === 36 && UUID_PATTERN.test(str);
}

export function isHash(str) {
    const len = str.length;
    if (
        len !== 32 && len !== 34 &&
        len !== 40 && len !== 42 &&
        len !== 64 && len !== 66 &&
        len !== 128 && len !== 130
    ) {
        return false;
    }
    return HASH_PATTERN.test(str);
}

export function isPlaceholder(str) {
    if (PLACEHOLDER_REGEX.test(str)) return true;
    if (REPEATING_CHAR_REGEX.test(str)) return true;

    // Only attempt Base64 decode when shape is valid (avoids exception overhead)
    if (str.length >= 8 && (str.length & 3) === 0 && BASE64_SHAPE_REGEX.test(str)) {
        try {
            if (BASE64_PLACEHOLDER_REGEX.test(atob(str))) return true;
        } catch {
            // Invalid Base64 input; ignore
        }
    }

    return false;
}

export function hasNonSecretPrefix(str) {
    if (str.length < 4) return false;
    const c = str.charCodeAt(0) | 32; // fast ASCII lowercase
    if (c !== 100 && c !== 104 && c !== 102 && c !== 109 && c !== 116) {
        return false; // not d, h, f, m, t
    }
    const lower = str.toLowerCase();
    for (let i = 0; i < FALSE_POSITIVE_PREFIXES.length; i++) {
        if (lower.startsWith(FALSE_POSITIVE_PREFIXES[i])) return true;
    }
    return false;
}

export function isBenignVariableName(variableName) {
    if (!variableName) return false;
    const lower = variableName.toLowerCase();
    for (let i = 0; i < BENIGN_VARIABLE_NAMES.length; i++) {
        const name = BENIGN_VARIABLE_NAMES[i];
        if (
            lower === name ||
            lower.endsWith(`_${name}`) ||
            lower.endsWith(`${name}id`) ||
            lower.startsWith(`${name}_`)
        ) {
            return true;
        }
    }
    return false;
}

export function isEncodedBinary(str) {
    if (str.length > 500 && /^[A-Za-z0-9+/=]+$/.test(str)) return true;
    if (str.startsWith('iVBORw0KGgo')) return true;  // PNG
    if (str.startsWith('/9j/')) return true;          // JPEG
    if (str.startsWith('R0lGODlh')) return true;      // GIF
    return false;
}

export function isFalsePositive(str, context = {}) {
    if (!str || str.length < 8) return true;

    if (hasNonSecretPrefix(str)) return true;
    if (isEncodedBinary(str)) return true;
    if (!context.allowUUID && isUUID(str)) return true;
    if (isHash(str)) return true;
    if (isPlaceholder(str)) return true;

    if (context.variableName && isBenignVariableName(context.variableName)) {
        if (!context.entropy || context.entropy < 5.5) return true;
    }

    return false;
}

export default {
    isUUID,
    isHash,
    isPlaceholder,
    hasNonSecretPrefix,
    isBenignVariableName,
    isEncodedBinary,
    isFalsePositive,
};
