// 只计算当前页面上一次成功读取的时间，磁盘缓存、失败和上传回执不延长间隔。
export function needsPageRefresh(lastSuccess?: number) {
    const elapsed = lastSuccess === undefined ? Infinity : performance.now() - lastSuccess;
    return elapsed < 0 || elapsed >= 30_000;
}
