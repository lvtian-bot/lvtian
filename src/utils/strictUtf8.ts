const encoder = new TextEncoder();

/** 保持旧编码行为：拒绝孤立代理项，避免它与替换字符产生相同的存储键或认证信息。 */
export function strictUtf8(value: string): Uint8Array {
    if (/[\uD800-\uDFFF]/u.test(value)) throw new URIError('URI malformed');
    return encoder.encode(value);
}
