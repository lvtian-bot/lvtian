// 仅返回固定分类。原生错误文本可能包含地址和凭据。
export function classifyNetworkError(message: unknown) {
    if (typeof message !== 'string') return 'unknown';
    if (/unknownhost|unable to resolve host|getaddrinfo|name not resolved/i.test(message)) return 'dns';
    if (/certificate|ssl|tls/i.test(message)) return 'tls';
    if (/timed? ?out/i.test(message)) return 'timeout';
    if (/connection refused|econnrefused/i.test(message)) return 'refused';
    if (/expected http 101|unexpected server response/i.test(message)) return 'upgrade_rejected';
    return 'unknown';
}
