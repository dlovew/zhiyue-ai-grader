// src/core/submit.ts
// 提交结果判定：接口观察器可用时以平台回执为准；没有观察能力时退回「点过即提交」的旧行为，
// 保证观察器没装上、接口改版或 iframe 跨域时不会把整条提交链路卡死。
// 什么时候还要再探一次「卷子换没换」：没拿到回执、或回执认不出来时。
// 有明确失败回执时不看换卷（换卷可能是老师自己点「回评下一份」造成的）。
function shouldProbePaperChange(signal) {
  return !signal || signal.unknown === true;
}
function judgeSubmit(hookActive, signal, paperChanged = false) {
  if (!hookActive) return { ok: true, confirmed: false, reason: "", inferred: false };
  // 观察器活着但没等到 commitTopic 回执：先看卷子有没有真的换，再决定要不要报错。
  if (!signal) {
    // 回执被别的请求挤掉、或平台改成分步上报时很常见；此时卷子已经换了，说明分数确实落库。
    if (paperChanged) return { ok: true, confirmed: false, reason: "", inferred: true };
    return {
      ok: false,
      confirmed: false,
      inferred: false,
      reason: "\u672A\u6536\u5230\u5E73\u53F0\u63D0\u4EA4\u56DE\u6267\uFF0C\u5206\u6570\u53EF\u80FD\u672A\u5199\u5165\uFF0C\u8BF7\u68C0\u67E5\u6253\u5206\u6846\u540E\u91CD\u8BD5"
    };
  }
  if (signal.ok === true) return { ok: true, confirmed: true, reason: "", inferred: false };
  // 回执格式认不出来（result:"ok"、code:0、success:1 之外的写法）：按「未确认」处理，
  // 再用换卷推断；只有平台明确说失败时才报拒绝，避免成功提交被误报成失败引发重复提交。
  if (signal.unknown || (signal.ok !== false && signal.failed !== true)) {
    if (paperChanged) return { ok: true, confirmed: false, reason: "", inferred: true };
    return {
      ok: false,
      confirmed: false,
      inferred: false,
      reason: `\u5E73\u53F0\u56DE\u6267\u65E0\u6CD5\u8BC6\u522B\uFF08${signal.result || "\u7A7A"}\uFF09\uFF0C\u8BF7\u786E\u8BA4\u5206\u6570\u662F\u5426\u5DF2\u63D0\u4EA4\u540E\u518D\u64CD\u4F5C`
    };
  }
  // 平台明确拒绝时不看换卷：换卷可能是老师自己点「回评下一份」造成的，不能拿它掩盖失败。
  return {
    ok: false,
    confirmed: false,
    inferred: false,
    reason: `\u5E73\u53F0\u62D2\u7EDD\u63D0\u4EA4\uFF1A${signal.result || "\u672A\u77E5\u539F\u56E0"}`
  };
}
