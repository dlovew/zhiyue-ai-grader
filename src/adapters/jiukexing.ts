// src/adapters/jiukexing.ts
// 九科星考试阅卷（marking.jkxjxw.com / jxp.jkxjxw.com/exam-marking）：
// Vue SPA，答卷与评分项来自页面 Vue 组件；填分前必须处于「键盘打分」并关闭「自动提交」，
// 提交时接管原生 submitScore 回执，确认 code === 0 才算保存成功。
var JIUKEXING_SELECTORS = {
  ANSWER_IMAGE: ".examText .imgBG img",
  SCORE_INPUT: ".quesGrade .input_btn",
  SUBMIT_BUTTON: ".submitbtn",
  MAIN_CONTAINER: ".MTcontainer_content",
  AUTO_SUBMIT: '.MTcontainer_content .autosubmit input[type="checkbox"]'
};

var jkxPendingScores = null;
var jkxCollectedPaper = null;
var jkxSubmittedPaper = null;
var jkxSubmitting = false;
var jkxLastFillError = "";
var jkxLastSubmitError = "";
var jkxRecoverableRejection = null;
var jkxRefreshRecoveryCount = 0;

function isJiukexingPlatform() {
  const hostname = window.location.hostname;
  return hostname === "marking.jkxjxw.com" || hostname === "jxp.jkxjxw.com";
}

function jkxMarkingRoute() {
  const { hostname, pathname } = window.location;
  const route = hostname === "jxp.jkxjxw.com" ? pathname.slice("/exam-marking".length) : pathname;
  return route.replace(/\/$/, "");
}

function jkxIsRegradeMode() {
  const page = jkxFindPage();
  return jkxMarkingRoute() === "/reviewMarking" || page?.oldornew === "old";
}

// 遍历 #app 的 Vue 组件树，找到承载当前答卷与评分项的原生页面组件。
function jkxFindPage() {
  if (!isJiukexingPlatform() || !["/marking", "/reviewMarking"].includes(jkxMarkingRoute())) return null;
  const root = document.querySelector("#app");
  const queue = [root?.__vue__];
  const seen = new Set();
  while (queue.length) {
    const page = queue.shift();
    if (!page || seen.has(page)) continue;
    seen.add(page);
    if (Array.isArray(page.getGradeList) && Array.isArray(page.imgsList)
      && page.markingNow && typeof page.submit === "function" && typeof page.changePaper === "function") {
      return page;
    }
    if (Array.isArray(page.$children)) queue.push(...page.$children);
  }
  return null;
}

function jkxTaskIdentifier() {
  const page = jkxFindPage();
  const query = new URL(window.location.href).searchParams;
  return "jiukexing_" + JSON.stringify([
    page?.examId ?? query.get("examId"),
    page?.subjectId ?? query.get("subjectId"),
    page?.questionvalue ?? query.get("questionBlockId"),
    page?.isdp ?? query.get("isdp")
  ].map((value) => value == null ? "" : String(value)));
}

// 题块级标识：同一场考试同一题块共用一份评分标准，不随答卷切换变化。
function jkxTaskKey() {
  const page = jkxFindPage();
  const query = new URL(window.location.href).searchParams;
  return [
    page?.examId ?? query.get("examId"),
    page?.subjectId ?? query.get("subjectId"),
    page?.questionvalue ?? query.get("questionBlockId"),
    page?.isdp ?? query.get("isdp")
  ].map((value) => value == null ? "" : String(value)).join("|");
}

function jkxPaperIdentity() {
  const page = jkxFindPage();
  const paper = page?.markingNow;
  if (!page || !paper || paper.id == null || String(paper.id).trim() === "") return "";
  return JSON.stringify([
    jkxTaskIdentifier(),
    String(paper.id),
    String(paper.scanPaperId ?? ""),
    String(paper.markingRecordId ?? "")
  ]);
}

// 缓存身份：不带阅卷记录 ID，双评换账号时同一份答卷与同一题目仍是同一个缓存键。
function jkxCacheIdentity() {
  const page = jkxFindPage();
  const paper = page?.markingNow;
  if (!page || !paper || paper.id == null || String(paper.id).trim() === "") return "";
  return JSON.stringify(["jiukexing", jkxTaskIdentifier(), String(paper.id), String(paper.scanPaperId ?? "")]);
}

function jkxUrl(raw) {
  try {
    if (typeof raw !== "string" || !raw.trim()) return null;
    const url = new URL(raw, window.location.href);
    if (!/^https?:$/.test(url.protocol)) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function jkxState() {
  const page = jkxFindPage();
  const paper = page?.markingNow;
  if (!page || !paper?.id || page.lockScreen || page.yi || jkxIsRegradeMode()
    || !Array.isArray(paper.markingUrlList) || !paper.markingUrlList.length
    || String(paper.questionBlockId) !== String(page.questionvalue)
    || !Array.isArray(page.imgsList) || page.imgsList.length !== 1 || page.imgsList[0].showLoading !== false) {
    return null;
  }
  const urls = paper.markingUrlList.map((item) => jkxUrl(item?.markingUrlObj));
  const rendered = page.imgsList[0].imgUrl;
  const images = Array.from(document.querySelectorAll(JIUKEXING_SELECTORS.ANSWER_IMAGE));
  if (urls.some((url) => !url) || !Array.isArray(rendered) || rendered.length !== urls.length
    || rendered.some((item, i) => jkxUrl(item?.markingUrlObj) !== urls[i])
    || images.length !== urls.length
    || images.some((img, i) => jkxUrl(img.getAttribute("src")) !== urls[i]
      || !img.complete || !(img.naturalWidth > 0) || !(img.naturalHeight > 0))) {
    return null;
  }
  return {
    page,
    nativePaper: paper,
    urls,
    images,
    paperId: String(paper.id),
    questionBlockId: String(paper.questionBlockId),
    identity: jkxPaperIdentity(),
    task: jkxTaskIdentifier()
  };
}

function jkxIsMarkingPage() {
  return Boolean(jkxFindPage()) && Boolean(document.querySelector(JIUKEXING_SELECTORS.MAIN_CONTAINER));
}

async function jkxWaitForMarkingDocument(timeout = 1e4) {
  const deadline = Date.now() + timeout;
  do {
    if (jkxIsMarkingPage()) return document;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => window.setTimeout(resolve, 200));
  } while (true);
  return null;
}

function jkxAnswerUrls() {
  const page = jkxFindPage();
  const list = page?.markingNow?.markingUrlList;
  const urls = Array.isArray(list) ? list.map((item) => jkxUrl(item?.markingUrlObj)).filter(Boolean) : [];
  if (urls.length) return urls;
  return Array.from(document.querySelectorAll(JIUKEXING_SELECTORS.ANSWER_IMAGE))
    .map((img) => jkxUrl(img.getAttribute("src")))
    .filter(Boolean);
}

// 等待整组作答图与对应 DOM 全部加载且连续两次一致；任何一张缺失都返回空，避免批错卷。
async function jkxGatherAnswerImages(timeout = 8000) {
  const task = jkxTaskIdentifier();
  const started = Date.now();
  let previous = null;
  while (Date.now() - started < timeout) {
    if (jkxTaskIdentifier() !== task || !jkxIsMarkingPage()) return [];
    const state = jkxState();
    if (state && previous?.identity === state.identity
      && JSON.stringify(previous.urls) === JSON.stringify(state.urls)
      && state.images.every((img, index) => img === previous.images[index])) {
      jkxCollectedPaper = { identity: state.identity, task };
      return state.urls;
    }
    previous = state;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return [];
}

function jkxScoreRule(page, unit) {
  const parent = page?.questionObj;
  const rule = Array.isArray(parent?.childList) && parent.childList.length
    ? page.getChildScoreStepConfig?.(unit)
    : parent;
  return {
    mode: Number(rule?.enableScoreStep) || 0,
    interval: Number(rule?.intervalScore) || 0,
    values: String(rule?.fixedScore ?? "").split(",").map((value) => value.trim()).filter(Boolean).map(Number)
  };
}

function jkxGetScoreInputs(doc) {
  const page = jkxFindPage();
  if (!page?.markingNow?.id || jkxIsRegradeMode()) return [];
  const root = doc || document;
  const elements = Array.from(root.querySelectorAll(JIUKEXING_SELECTORS.SCORE_INPUT));
  if (!Array.isArray(page.getGradeList) || !page.getGradeList.length
    || elements.length !== page.getGradeList.length) {
    return [];
  }
  return page.getGradeList.map((unit, index) => ({
    element: elements[index],
    label: String(unit.customQuestionNumber ?? ""),
    index,
    maxScore: Number(unit.score),
    questionId: String(unit.customQuestionNumber ?? ""),
    nativeUnit: unit,
    scoreRule: jkxScoreRule(page, unit)
  }));
}

function jkxReadQuestion(doc) {
  const page = jkxFindPage();
  if (!page || jkxIsRegradeMode()) return null;
  const inputs = jkxGetScoreInputs(doc);
  if (!inputs.length || inputs.some((unit) =>
    !String(unit.nativeUnit.customQuestionNumber ?? "").trim()
    || !Number.isFinite(unit.maxScore) || unit.maxScore <= 0)) {
    return null;
  }
  const questionId = inputs.map((unit) => unit.label).join(",");
  const scanRecordId = jkxCacheIdentity() || jkxPaperIdentity() || "";
  return {
    questionId,
    topicNumStr: questionId,
    scanRecordId,
    questionText: "",
    maxScore: inputs.reduce((sum, unit) => sum + unit.maxScore, 0),
    subQuestions: inputs.length > 1 ? inputs.map((unit) => ({ label: unit.label, maxScore: unit.maxScore })) : [],
    images: jkxAnswerUrls()
  };
}

function jkxCurrentIdentity() {
  const page = jkxFindPage();
  const scan = jkxCacheIdentity() || jkxPaperIdentity();
  if (!page || !scan) return null;
  const inputs = jkxGetScoreInputs(document);
  const topic = inputs.length ? inputs.map((unit) => unit.label).filter(Boolean).join(",") : "";
  return {
    scanRecordId: scan,
    topicNumStr: topic,
    userCode: "",
    markingPaperId: jkxTaskKey()
  };
}

function jkxCheckMaxScore(configuredScore, doc) {
  const maxScore = jkxGetScoreInputs(doc).reduce((sum, unit) => {
    return Number.isFinite(unit.maxScore) && unit.maxScore > 0 ? sum + unit.maxScore : sum;
  }, 0);
  return {
    maxScore,
    mismatch: maxScore > 0 && Math.abs(maxScore - Number(configuredScore || 0)) > 1e-6
  };
}

// 批改/填分前确认平台状态：未暂停、处于键盘打分、已关闭自动提交且没有正在提交。
function jkxPrepareGrading() {
  jkxLastFillError = "";
  const page = jkxFindPage();
  const identity = jkxPaperIdentity();
  const fail = (message) => {
    jkxLastFillError = message;
    return { ok: false, error: message };
  };
  if (page?.lockScreen) return fail("九科星已暂停阅卷，请点击平台“继续阅卷”后继续批改");
  if (!page || !identity || jkxIsRegradeMode() || jkxSubmitting) {
    return fail("九科星当前答卷不可批改，请返回正常阅卷页面后继续");
  }
  if (page.radio !== 2) return fail("请将九科星切换为“键盘打分”后继续");
  if (page.isSubmit || page.isSubmitting) return fail("九科星正在提交分数，请等待提交完成");
  if (page.checked === true) {
    const controls = Array.from(document.querySelectorAll(JIUKEXING_SELECTORS.AUTO_SUBMIT))
      .filter((input) => input.closest("label")?.textContent.trim() === "自动提交");
    const control = controls.length === 1 ? controls[0] : null;
    if (!control || control.disabled || !control.checked) {
      return fail("未能关闭九科星的“自动提交”，请取消勾选后继续");
    }
    // 先清掉原生键盘计时，再通过复选框更新 Vue 状态和界面。
    if (typeof page.openFlag === "function") page.openFlag();
    control.click();
    if (control.checked || page.checked !== false) {
      return fail("未能关闭九科星的“自动提交”，请取消勾选后继续");
    }
  }
  if (jkxFindPage() !== page || jkxPaperIdentity() !== identity || page.checked !== false
    || page.lockScreen || page.isSubmit || page.isSubmitting) {
    return fail("九科星阅卷状态已变化，请核对当前答卷后继续");
  }
  if (typeof page.openFlag === "function") page.openFlag();
  return { ok: true, error: "" };
}

function jkxMatches(pending) {
  const state = jkxState();
  const inputs = jkxGetScoreInputs(document);
  return Boolean(pending) && Boolean(state)
    && state.page === pending.page
    && state.identity === pending.identity
    && state.task === pending.task
    && JSON.stringify(state.urls) === JSON.stringify(pending.urls)
    && state.page.radio === 2 && state.page.checked === false
    && !state.page.isSubmit && !state.page.isSubmitting
    && inputs.length === pending.inputs.length && inputs.every((unit, index) =>
      unit.element === pending.inputs[index].element
      && unit.questionId === pending.inputs[index].questionId
      && unit.nativeUnit === pending.inputs[index].nativeUnit
      && JSON.stringify(unit.scoreRule) === JSON.stringify(pending.inputs[index].scoreRule)
      && unit.maxScore === pending.inputs[index].maxScore
      && !unit.element.disabled && !unit.element.readOnly);
}

function jkxMatchesPending(pending) {
  return jkxMatches(pending) && jkxGetScoreInputs(document).every((unit, index) =>
    String(unit.element.value).trim() !== ""
    && Number(unit.element.value) === pending.scores[index]
    && String(unit.nativeUnit.grade).trim() !== ""
    && Number(unit.nativeUnit.grade) === pending.scores[index]);
}

function jkxRoundScores(scores, inputs) {
  const next = scores.map((value, index) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return value;
    let rounded = Math.round(numeric * 2) / 2;
    const max = Number(inputs[index]?.maxScore);
    if (Number.isFinite(max) && max > 0) rounded = Math.min(Math.max(rounded, 0), max);
    else rounded = Math.max(rounded, 0);
    return rounded;
  });
  return {
    scores: next,
    changed: next.some((value, index) => Math.abs(Number(value) - Number(scores[index])) > 1e-8)
  };
}

function jkxFillScores(scores, doc) {
  jkxPendingScores = null;
  jkxLastFillError = "";
  if (jkxSubmitting) return { ok: false, error: "九科星正在提交分数，请等待提交完成" };
  if (jkxFindPage()?.lockScreen) {
    jkxLastFillError = "九科星已暂停阅卷，请点击平台“继续阅卷”后继续批改";
    return { ok: false, error: jkxLastFillError };
  }
  const state = jkxState();
  const inputs = jkxGetScoreInputs(doc);
  if (!state) return { ok: false, error: "当前答卷尚未就绪，请等待作答图完整加载后再提交" };
  if (jkxCollectedPaper && (jkxCollectedPaper.identity !== state.identity || jkxCollectedPaper.task !== state.task)) {
    return { ok: false, error: "当前答卷已变化，请重新批改后再提交" };
  }
  if (!Array.isArray(scores) || !inputs.length || scores.length !== inputs.length) {
    return { ok: false, error: "九科星打分框数量与当前分数不一致，请核对小题数" };
  }
  for (let index = 0; index < inputs.length; index += 1) {
    const unit = inputs[index];
    const score = scores[index];
    if (typeof score !== "number" || !Number.isFinite(score)) {
      return { ok: false, error: `第 ${index + 1} 个分数不是有效数字` };
    }
    if (score < 0 || !(unit.maxScore > 0) || score > unit.maxScore) {
      return { ok: false, error: `第 ${index + 1} 个分数超出满分范围（0-${unit.maxScore}）` };
    }
    if (Math.abs(score * 2 - Math.round(score * 2)) > 1e-8) {
      return { ok: false, error: `九科星只支持整数或半分，第 ${index + 1} 个分数请调整为整数或半分` };
    }
    if (unit.scoreRule.mode === 1 && unit.scoreRule.interval > 0
      && score % unit.scoreRule.interval !== 0 && score !== unit.maxScore) {
      return { ok: false, error: `第 ${index + 1} 个分数必须是 ${unit.scoreRule.interval} 的倍数` };
    }
    if (unit.scoreRule.mode === 2 && unit.scoreRule.values.length
      && !unit.scoreRule.values.includes(score)) {
      return { ok: false, error: `第 ${index + 1} 个分数不在平台允许的固定分值中` };
    }
  }
  const prepared = jkxPrepareGrading();
  if (!prepared.ok) return prepared;
  const pending = {
    ...state,
    inputs,
    scores: scores.slice(),
    nativePaper: state.page.markingNow
  };
  if (!jkxMatches(pending)) {
    return { ok: false, error: "九科星阅卷状态已变化，请核对当前答卷后继续" };
  }
  // 原生 openFlag 清除键盘自动提交计时器，避免切换设置前遗留的计时器提交本次分数。
  if (typeof state.page.openFlag === "function") state.page.openFlag();
  for (let index = 0; index < inputs.length; index += 1) {
    if (!jkxMatches(pending)) {
      return { ok: false, error: "九科星阅卷状态已变化，请核对当前答卷后继续" };
    }
    const element = inputs[index].element;
    const view = element.ownerDocument?.defaultView || window;
    const proto = (view.HTMLInputElement || window.HTMLInputElement || HTMLInputElement).prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (!setter) return { ok: false, error: "打分框不可写" };
    const EventCtor = view.Event || window.Event || Event;
    setter.call(element, String(scores[index]));
    // 原生 v-model 只需 input；keyup/Enter、快捷满零按钮会触发平台提交。
    element.dispatchEvent(new EventCtor("input", { bubbles: true }));
    if (!jkxMatches(pending)) {
      return { ok: false, error: "九科星阅卷状态已变化，请核对当前答卷后继续" };
    }
  }
  if (!jkxMatchesPending(pending)) {
    return { ok: false, error: "分数未写入九科星打分框，请核对平台状态后重试" };
  }
  jkxPendingScores = pending;
  return { ok: true, error: "" };
}

async function jkxSubmitGrade() {
  if (jkxSubmitting) return { ok: false, confirmed: false, inferred: false, reason: "九科星正在提交分数，请稍候" };
  jkxRecoverableRejection = null;
  jkxLastSubmitError = "";
  const pending = jkxPendingScores;
  jkxPendingScores = null;
  if (!pending || !jkxMatchesPending(pending)) {
    return { ok: false, confirmed: false, inferred: false, reason: "待提交分数已失效，请重新批改后提交" };
  }
  jkxSubmitting = true;
  let timer = 0;
  let endpoint = null;
  let original = null;
  let capture = null;
  try {
    const btn = document.querySelector(JIUKEXING_SELECTORS.SUBMIT_BUTTON);
    endpoint = pending.page.$api?.task;
    original = endpoint?.submitScore;
    if (!btn || btn.disabled || typeof original !== "function") {
      return { ok: false, confirmed: false, inferred: false, reason: "分数已填入，但未找到九科星提交按钮，请手动提交" };
    }
    let receipt = null;
    let calls = 0;
    capture = function (payload, ...rest) {
      calls += 1;
      const children = payload?.childList;
      if (calls !== 1 || String(payload?.paperId) !== pending.paperId
        || String(payload?.questionBlockId) !== pending.questionBlockId
        || Number(payload?.studentScore) !== pending.scores.reduce((sum, value) => sum + value, 0)
        || (pending.inputs.length > 1 && (!Array.isArray(children) || children.length !== pending.scores.length
          || children.some((child, index) => Number(child.studentScore) !== pending.scores[index]
            || String(child.customQuestionNumber) !== pending.inputs[index].questionId)))) {
        throw new Error("平台提交的分数与本次评分不一致，请核对后重试");
      }
      const request = original.call(this, payload, ...rest);
      receipt = Promise.resolve(request).then((result) => result, () => null);
      return request;
    };
    endpoint.submitScore = capture;
    if (endpoint.submitScore !== capture) {
      return { ok: false, confirmed: false, inferred: false, reason: "未能接管九科星提交请求，请刷新页面后重试" };
    }
    jkxSubmittedPaper = { identity: pending.identity, task: pending.task };
    try {
      btn.click();
    } finally {
      if (endpoint.submitScore === capture) endpoint.submitScore = original;
    }
    // 本地校验拒绝或最短阅卷时长未满足时，原生函数不会发送保存请求。
    if (!calls) {
      jkxSubmittedPaper = null;
      return { ok: false, confirmed: false, inferred: false, reason: "九科星未发起保存，请核对分数与作答后重试" };
    }
    if (!receipt || calls !== 1) {
      return { ok: false, confirmed: false, inferred: false, reason: "九科星提交状态异常，请核对阅卷记录后继续" };
    }
    const result = await Promise.race([
      receipt,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), 30000); })
    ]);
    const accepted = result?.code === 0;
    if (!accepted) {
      jkxLastSubmitError = "平台尚未确认保存，请核对阅卷记录后继续";
      if (result?.code === 13303 && result.msg === "提交分数失败，请刷新页面后重试！") {
        jkxRecoverableRejection = pending;
        jkxLastSubmitError = "九科星提交失败，请刷新页面并核对阅卷记录后继续";
      }
      return {
        ok: false,
        confirmed: false,
        inferred: false,
        reason: jkxLastSubmitError,
        recoverable: Boolean(jkxRecoverableRejection)
      };
    }
    if (jkxTaskIdentifier() !== pending.task) {
      jkxLastSubmitError = "九科星阅卷任务已切换，请核对阅卷记录后继续";
      return { ok: false, confirmed: false, inferred: false, reason: jkxLastSubmitError };
    }
    // 平台的闲置计时只监听物理输入；成功保存同样属于真实阅卷活动。
    if (jkxFindPage() === pending.page && typeof pending.page.afterOperate === "function") {
      try {
        pending.page.afterOperate();
      } catch (error) {
        console.warn("[九科星] 保存成功后的活动登记失败:", error);
      }
    }
    jkxRefreshRecoveryCount = 0;
    return { ok: true, confirmed: true, inferred: false, reason: "" };
  } catch (error) {
    jkxLastSubmitError = error instanceof Error ? error.message : "九科星提交失败";
    return { ok: false, confirmed: false, inferred: false, reason: jkxLastSubmitError };
  } finally {
    clearTimeout(timer);
    if (endpoint && endpoint.submitScore === capture) endpoint.submitScore = original;
    jkxSubmitting = false;
  }
}

// 平台明确提示「提交分数失败，请刷新页面后重试！」时，点原生确认框让页面换到下一份卷；
// 旧分数不再复用，恢复后要求重新批改，最多自动恢复两次。
async function jkxRecoverSubmission(maxRetries = 2) {
  const rejected = jkxRecoverableRejection;
  jkxRecoverableRejection = null;
  if (!rejected || jkxSubmitting) return false;
  if ((jkxRefreshRecoveryCount || 0) >= maxRetries) {
    jkxLastSubmitError = "九科星连续提交失败，请刷新页面并核对阅卷记录后继续";
    return false;
  }
  const current = () => jkxFindPage() === rejected.page && jkxTaskIdentifier() === rejected.task;
  if (!current()) return false;
  jkxRefreshRecoveryCount = (jkxRefreshRecoveryCount || 0) + 1;
  const started = Date.now();
  let clicked = false;
  while (Date.now() - started < 8000) {
    if (!current()) return false;
    if (rejected.page.markingNow !== rejected.nativePaper) {
      const urls = await jkxGatherAnswerImages();
      if (!current() || !urls.length) return false;
      jkxPendingScores = null;
      jkxLastSubmitError = "";
      return true;
    }
    if (!clicked) {
      const dialogs = Array.from(document.querySelectorAll(".el-message-box__wrapper")).filter((dialog) =>
        dialog.getClientRects().length > 0
        && dialog.querySelector(".el-message-box__message p")?.textContent.trim()
          === "提交分数失败，请刷新页面后重试！");
      const buttons = dialogs.length === 1
        ? dialogs[0].querySelectorAll(".el-message-box__btns button.el-button--primary")
        : [];
      if (buttons.length === 1 && !buttons[0].disabled) {
        buttons[0].click();
        clicked = true;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  jkxLastSubmitError = "九科星未能恢复阅卷，请刷新页面并核对阅卷记录后继续";
  return false;
}

async function jkxWaitForNextPaper(oldIdentity, oldScan, timeout = 30000) {
  const oldId = oldIdentity || oldScan;
  if (!oldId) return false;
  const task = jkxTaskIdentifier();
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (jkxTaskIdentifier() !== task) return false;
    const state = jkxState();
    if (state && state.identity !== oldId) return true;
    await new Promise((resolve) => window.setTimeout(resolve, 300));
  }
  return false;
}

function jkxReadProgress() {
  return null;
}

function jkxQuickKey() {
  const inputs = jkxGetScoreInputs(document);
  const labels = inputs.map((unit) => `${unit.label}:${unit.maxScore}`).join(",");
  return `${jkxTaskIdentifier()}|${jkxPaperIdentity() || ""}|${labels}|${jkxFindPage() ? 1 : 0}`;
}
