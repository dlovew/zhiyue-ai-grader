  // src/main.ts
  function buildLimiter(config) {
    return new RateLimiter({
      maxConcurrent: config.pipeline.maxConcurrent,
      maxRpm: config.pipeline.maxRpm,
      maxTpm: config.pipeline.maxTpm
    });
  }
  function pipelineLabel(config) {
    return "\u591A\u6A21\u6001\u76F4\u8BC4";
  }
  async function bootstrap() {
    let config = loadConfig();
    let cache = null;
    // 缓存条数上限可配（默认 2000）：双评大卷时同一份卷可能在很后面再次出现。
    const createCache = () => new CacheStore(config.cacheTtlDays, config.cacheMaxEntries, {
      onStorageError: () => panel.toast("\u5B58\u50A8\u914D\u989D\u5DF2\u6EE1\uFF0C\u672C\u5730\u7F13\u5B58\u5DF2\u505C\u6B62\u5199\u5165\uFF0C\u8BF7\u6E05\u7406\u5386\u53F2\u6216\u7F13\u5B58")
    });
    let limiter = buildLimiter(config);
    let markingDoc = null;
    let currentQuestion = null;
    let lastResult = null;
    let lastHistoryId = "";
    // 从历史定位过来后重新批改：结果写回原条目，避免待复核队列一直指着旧分数打转。
    let regradeTargetId = "";
    let busy = false;
    // 提交互斥与冷却：连续批阅与手动点击可能同时触发提交，必须串行化。
    let submitting = false;
    let lastSubmitAt = 0;
    const SUBMIT_COOLDOWN = 1500;
    const forcedNotified = new Set();
    // 每个「平台 + 地址 + 模型」只做一次读图校验，避免每次批改都多花一次请求。
    const visionVerified = new Set();
    let autoMode = false;
    let autoStopRequested = false;
    // 复核队列：从「下一条需复核」进入后，提交完自动标记并跳到下一条待复核的卷子。
    let reviewQueueActive = false;
    let observer = null;
    let observerTimer = 0;
    let watchTimer = 0;
    // 阅卷 iframe 被路由整段换掉时，旧 doc 已不在文档里，需要重新 detect 而不是继续观察它。
    let redetecting = false;
    // 容器页是 SPA：阅卷页往往在点「阅卷」之后才在 iframe 里加载，没找到时按 1.5 秒轮询。
    let detectTimer = 0;
    let detecting = false;
    const panel = new GraderPanel({
      onGrade: () => {
        void runGrade2();
      },
      onContinuous: () => {
        void toggleContinuous();
      },
      onContinuousLimitChange: (value) => {
        config = { ...config, continuousLimit: value };
        saveConfig(config);
        panel.toast(`\u8FDE\u7EED\u6279\u9605\u4E0A\u9650\u5DF2\u8BBE\u4E3A ${value} \u4EFD`);
      },
      onOutputModeChange: (value) => {
        config = { ...config, pipeline: { ...config.pipeline, outputMode: value } };
        saveConfig(config);
        // 档位进缓存键：换档位不会误命中旧结果。
        panel.toast(`\u8F93\u51FA\u6863\u4F4D\u5DF2\u8BBE\u4E3A ${OUTPUT_MODE_SHORT[value] || value}`);
      },
      onSubmit: (skipConfirm) => {
        void submitResult({ skipConfirm });
      },
      onHistory: () => historyPanel.show(loadHistory()),
      onSettings: () => settingsPanel.show(config)
    });
    panel.setContinuousLimit(config.continuousLimit);
    panel.setOutputMode(config.pipeline.outputMode);
    cache = createCache();
    const settingsPanel = new SettingsPanel({
      onSave: (draft) => {
        config = draft;
        saveConfig(config);
        // TPM 太低时大图会长期排队，提示一次而不是等用户自己发现。
        if (config.pipeline.maxTpm < 12000) panel.toast("TPM \u9884\u7B97\u4F4E\u4E8E 12000\uFF0C\u5927\u56FE\u5BB9\u6613\u6392\u961F\uFF0C\u5EFA\u8BAE\u8C03\u5927");
        syncKeysFromConfig(config);
        syncModelsFromConfig(config);
        syncThinkingModesFromConfig(config);
        cache = createCache();
        limiter = buildLimiter(config);
        panel.setContinuousLimit(config.continuousLimit);
        panel.setOutputMode(config.pipeline.outputMode);
        panel.setCache(pipelineLabel(config));
        // 保存配置时顺手把这套标准存进「本题」槽位，下次切回来直接可用。
        const slot = rubricSlotKey(currentQuestion);
        if (slot) putRubricPreset(slot, config.context);
        panel.setSubtitle("\u914D\u7F6E\u5DF2\u66F4\u65B0");
      },
      // 标准库的增删都用「当前题号」定位，避免把 A 题的标准存到 B 题上。
      onRubricSave: (context) => {
        const slot = rubricSlotKey(currentQuestion);
        if (!slot) {
          panel.toast("\u5C1A\u672A\u8BFB\u53D6\u5230\u9898\u53F7\uFF0C\u65E0\u6CD5\u5B58\u5165\u6807\u51C6\u5E93");
          return;
        }
        if (!rubricHasContent(context)) {
          panel.toast("\u53C2\u8003\u7B54\u6848\u4E0E\u8BC4\u5206\u6807\u51C6\u90FD\u662F\u7A7A\u7684\uFF0C\u6CA1\u5FC5\u8981\u5B58");
          return;
        }
        config = { ...config, context: rubricContextFields(context) };
        saveConfig(config);
        putRubricPreset(slot, config.context);
        panel.toast(`\u5DF2\u5B58\u5165\u6807\u51C6\u5E93\uFF1A\u9898\u53F7 ${rubricSlotLabel(currentQuestion)}`);
      },
      onRubricLoad: () => {
        const slot = rubricSlotKey(currentQuestion);
        const preset = getRubricPreset(slot);
        if (!preset) {
          panel.toast(`\u9898\u53F7 ${rubricSlotLabel(currentQuestion) || "\u672C\u9898"} \u8FD8\u6CA1\u5B58\u8FC7\u6807\u51C6`);
          return;
        }
        config = { ...config, context: rubricContextFields(preset) };
        saveConfig(config);
        panel.toast(`\u5DF2\u8F7D\u5165\u9898\u53F7 ${rubricSlotLabel(currentQuestion)} \u7684\u6807\u51C6`);
      },
      onRubricClear: () => {
        const slot = rubricSlotKey(currentQuestion);
        const removed = removeRubricPreset(slot);
        panel.toast(removed ? `\u5DF2\u6E05\u7A7A\u9898\u53F7 ${rubricSlotLabel(currentQuestion)} \u7684\u6807\u51C6` : "\u672C\u9898\u8FD8\u6CA1\u5B58\u8FC7\u6807\u51C6");
      },
      onTest: (draft) => testService(draft),
      onFetchModels: (draft) => fetchModels(draft.pipeline.vlm),
      onFetchBalance: (draft) => fetchBalance(draft.pipeline.vlm),
      onCheckUpdate: (draft) => runUpdateCheck(true, true, draft),
      onGenerateRubric: (draft, payload) => {
        const service = draft.pipeline.vlm;
        service.thinkingMode = normalizeThinkingMode(draft.pipeline.thinkingMode !== void 0 ? draft.pipeline.thinkingMode : draft.pipeline.disableThinking);
        return generateRubric(payload, service, buildLimiter(draft), draft.image);
      },
      onTestThinking: (draft) => {
        draft.pipeline.vlm.thinkingMode = normalizeThinkingMode(draft.pipeline.thinkingMode !== void 0 ? draft.pipeline.thinkingMode : draft.pipeline.disableThinking);
        return probeThinking(draft.pipeline.vlm);
      },
      onImport: (data) => {
        // 导入先规整再落盘：备份里的 null / 数字 endpoint 不能把默认配置覆盖成不可用状态。
        config = sanitizeConfig(data.config);
        saveConfig(config);
        if (isRecord(data.keys)) savePlatformKeys(data.keys);
        if (isRecord(data.models)) savePlatformModels(data.models);
        if (isRecord(data.thinkingModes)) savePlatformThinkingModes(data.thinkingModes);
        // 评分标准库只补不覆盖：导入配置不该抹掉本机已有的其它题目标准。
        if (isRecord(data.rubrics)) {
          const local = loadRubricLibrary();
          for (const [key, value] of Object.entries(data.rubrics)) {
            if (isRecord(value)) local[key] = value;
          }
          saveRubricLibrary(local);
        }
        syncKeysFromConfig(config);
        syncModelsFromConfig(config);
        syncThinkingModesFromConfig(config);
        cache = createCache();
        limiter = buildLimiter(config);
        panel.setContinuousLimit(config.continuousLimit);
        panel.setOutputMode(config.pipeline.outputMode);
        panel.setCache(pipelineLabel(config));
        panel.setSubtitle("\u914D\u7F6E\u5DF2\u5BFC\u5165");
      },
      onReset: () => {
        resetConfig();
        config = loadConfig();
        cache = createCache();
        limiter = buildLimiter(config);
        panel.setContinuousLimit(config.continuousLimit);
        panel.setOutputMode(config.pipeline.outputMode);
        settingsPanel.show(config);
      },
      onClear: () => {
        clearAllData();
        cache.clear();
        config = loadConfig();
        limiter = buildLimiter(config);
        panel.setContinuousLimit(config.continuousLimit);
        panel.setOutputMode(config.pipeline.outputMode);
        panel.setCache("\u672A\u914D\u7F6E", "warn");
        panel.setSubtitle("\u6570\u636E\u5DF2\u6E05\u7A7A");
        historyPanel.refresh([]);
        settingsPanel.show(config);
      }
    });
    const historyPanel = new HistoryPanel({
      onExport: (kind) => {
        try {
          downloadText(
            exportFilename(kind),
            kind === "csv" ? toCsv(loadHistory()) : toHtml(loadHistory()),
            kind === "csv" ? "text/csv;charset=utf-8" : "text/html;charset=utf-8"
          );
        } catch (error) {
          // 旧记录可能缺字段：toCsv/toHtml 内部已兜底，这里只防最后一层意外。
          panel.toast(`\u5BFC\u51FA\u5931\u8D25\uFF1A${error instanceof Error ? error.message : "\u8BB0\u5F55\u683C\u5F0F\u5F02\u5E38"}`);
        }
      },
      onClear: () => {
        clearHistory();
        historyPanel.refresh([]);
        panel.toast("\u5386\u53F2\u5DF2\u6E05\u7A7A");
      },
      // 复核留痕写回历史：备注、确认分、复核时间都只在本地。
      onReview: (id, patch) => {
        const history = loadHistory().map((entry) => entry.id === id ? { ...entry, ...patch } : entry);
        writeJson(STORAGE_KEYS.history, history);
        historyPanel.refresh(history);
        panel.toast("\u590D\u6838\u4FE1\u606F\u5DF2\u4FDD\u5B58");
      },
      // 点历史记录直接回到阅卷页对应那份卷子（复用平台的阅卷记录链路）。
      onJump: (entry, fromQueue) => {
        // 手动定位要退出队列模式，免得下一次提交被自动带去别的卷子。
        if (!fromQueue) reviewQueueActive = false;
        void jumpToHistory(entry, { fromQueue: Boolean(fromQueue) });
      },
      onEmptyQueue: () => panel.toast("\u6CA1\u6709\u5F85\u590D\u6838\u7684\u8BB0\u5F55")
    });
    panel.mount();
    // 观察器拿到新卷后立刻刷新题号与进度：页面 DOM 常比接口先就绪，只靠 MutationObserver 会漏。
    onHookUpdate(() => {
      if (!markingDoc) return;
      applyQuestion(readQuestion(markingDoc));
      updateProgress();
    });
    panel.setCache(pipelineLabel(config));
    if (configErrors(config).length > 0) {
      panel.setSubtitle("\u8BF7\u70B9\u51FB\u300C\u8BBE\u7F6E\u300D\u5B8C\u6210\u914D\u7F6E");
    }
    // 先清空徽标：本轮要不要检查由 runUpdateCheck 按间隔决定，未检查时不能谎称「已是最新版本」。
    panel.clearUpdate();
    // 启动按「检查间隔」走：设置里的间隔小时数必须真的生效，不能每次刷新页面都请求一次。
    void runUpdateCheck(false);
    // 校验只用来提示，绝不能让启动流程挂掉：坏配置下至少要保证设置面板还能打开。
    function configErrors(target) {
      try {
        return validateConfig(target);
      } catch {
        return ["\u914D\u7F6E\u683C\u5F0F\u5F02\u5E38\uFF0C\u8BF7\u70B9\u51FB\u300C\u8BBE\u7F6E\u300D\u91CD\u65B0\u4FDD\u5B58"];
      }
    }
    async function testService(draft) {
      const serviceLimiter = buildLimiter(draft);
      draft.pipeline.vlm.thinkingMode = normalizeThinkingMode(draft.pipeline.thinkingMode !== void 0 ? draft.pipeline.thinkingMode : draft.pipeline.disableThinking);
      const service = draft.pipeline.vlm;
      if (!service.endpoint.trim() || !service.model.trim()) return false;
      return testConnection(service, serviceLimiter);
    }
    async function runUpdateCheck(force = false, fromSettings = false, draft = null) {
      const active = draft || config;
      if (!force && !shouldCheckUpdate(active)) {
        // 跳过检查时清空徽标：既不能停在「检查中…」，也不能谎称「已是最新版本」。
        panel.clearUpdate();
        return null;
      }
      panel.setUpdate("checking");
      try {
        const result = await checkForUpdate(active.ota.source, ZYGR_VERSION);
        // 成功拿到结果后才记时间：失败不占用检查间隔，下次刷新还能重试。
        if (!draft) {
          active.ota.lastCheckAt = Date.now();
          saveConfig(active);
        }
        const visible = updateIsVisible(result, active.ota.skipVersion);
        panel.setUpdate(visible ? result.latestVersion : null, visible ? (result.downloadUrl || result.releaseUrl) : "");
        if (visible) {
          panel.toast(`\u53D1\u73B0\u65B0\u7248\u672C v${result.latestVersion}\uFF0C\u53EF\u70B9\u51FB\u9762\u677F\u300C\u65B0\u7248\u672C\u300D\u4E0B\u8F7D`);
        }
        settingsPanel?.setUpdateResult(visible ? result : { ...result, available: false });
        return result;
      } catch (error) {
        panel.setUpdate("failed");
        if (fromSettings) throw error;
        return null;
      }
    }
    // 首次用某个模型批改前先做一次读图校验。文本模型在这一步就会被挡住，
    // 既不会写出一条 0 分历史，也不会让连续批阅一路批下去。
    async function ensureVisionSupport() {
      const service = config.pipeline.vlm;
      const key = `${service.platform}|${service.endpoint}|${service.model}`;
      if (visionVerified.has(key)) return;
      panel.setStage("校验图片读取能力", service.model);
      await testConnection(service, limiter);
      visionVerified.add(key);
    }
    async function runGrade2() {
      if (busy) return false;
      if (!currentQuestion || !markingDoc) {
        panel.showError("尚未读取到题目，请打开阅卷页");
        return false;
      }
      // 满分以页面（接口优先）为准：不一致就自动写回配置，不再阻断批改。
      const scoreCheck = isJiukexingPlatform()
        ? jkxCheckMaxScore(config.context.maxScore, markingDoc)
        : checkMaxScore(config.context.maxScore, markingDoc);
      if (scoreCheck.maxScore > 0 && scoreCheck.mismatch) {
        config.context.maxScore = scoreCheck.maxScore;
        saveConfig(config);
        panel.toast(`\u5DF2\u6309\u9875\u9762\u540C\u6B65\u6EE1\u5206\uFF1A${scoreCheck.maxScore} \u5206`);
      }
      const errors = configErrors(config);
      if (errors.length > 0) {
        panel.showError(`${errors[0]}\uFF08\u8BF7\u70B9\u51FB\u300C\u8BBE\u7F6E\u300D\u624B\u52A8\u4FEE\u6539\uFF09`);
        return false;
      }
      busy = true;
      panel.setBusy(true);
      panel.clearError();
      try {
        await ensureVisionSupport();
        panel.setStage("\u7B49\u5F85\u4F5C\u7B54\u56FE\u7247\u7A33\u5B9A");
        let images = isJiukexingPlatform() ? await jkxGatherAnswerImages() : await gatherAnswerImages();
        if (images.length === 0 && !isJiukexingPlatform()) {
          // DOM 一直不稳或链接已过期时，用接口观察到的新鲜地址兜底。
          images = freshAnswerImages();
        }
        if (images.length === 0) throw new Error("\u4F5C\u7B54\u56FE\u7247\u5C1A\u672A\u7A33\u5B9A\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5");
        // 身份只取台账号与题号：跨账号一致，且不含会过期的签名。
        const observedIdentity = isJiukexingPlatform() ? jkxCurrentIdentity() : currentHookIdentity();
        // 学号与试卷 ID 是「历史记录定位」的钥匙：记录列表只认学号，接口只认试卷 ID。
        const identity = observedIdentity && observedIdentity.scanRecordId
          ? {
            scanRecordId: observedIdentity.scanRecordId,
            topicNumStr: observedIdentity.topicNumStr || "",
            userCode: observedIdentity.userCode || "",
            markingPaperId: observedIdentity.markingPaperId || ""
          }
          : null;
        currentQuestion = { ...currentQuestion, images, identity };
        panel.setQuestion(currentQuestion);
        const result = await gradeQuestion({
          config,
          question: currentQuestion,
          cache,
          rateLimiter: limiter,
          events: { onStage: (stage, detail) => panel.setStage(stage, detail) }
        });
        lastResult = result;
        panel.setResult(result);
        // 从历史定位过来重批时更新原条目，普通批改才新增：否则复核队列会一直指着旧分数打转。
        const regradeTarget = regradeTargetId && loadHistory().find((entry) => entry.id === regradeTargetId);
        const historyEntry = {
          id: regradeTarget?.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          createdAt: regradeTarget?.createdAt || Date.now(),
          question: historyQuestion(currentQuestion),
          result: historyResult(result),
          submitted: false
        };
        lastHistoryId = historyEntry.id;
        if (regradeTarget) {
          const history = loadHistory().map((entry) => entry.id === regradeTarget.id
            ? {
              ...entry,
              ...historyEntry,
              // 新结果要重新复核：清掉上一轮的复核留痕，但保留用户填过的确认分。
              reviewedAt: void 0,
              reviewNote: void 0
            }
            : entry);
          writeJson(STORAGE_KEYS.history, history);
          historyPanel.refresh(history);
        } else {
          appendHistory(historyEntry, config.historyLimit);
          historyPanel.refresh(loadHistory());
        }
        if (!identity && !isJiukexingPlatform()) {
          const gradedKeys = (currentQuestion.images || []).map(stableImageKey).join("|");
          void backfillIdentity(lastHistoryId, gradedKeys);
        }
        if (result.needsReview) panel.toast("\u6279\u6539\u5B8C\u6210\uFF0C\u5EFA\u8BAE\u4EBA\u5DE5\u590D\u6838");
        // 强制思考的模型只提示一次，避免每份卷子都弹。
        if (result.thinkingForced && !forcedNotified.has(config.pipeline.vlm.model)) {
          forcedNotified.add(config.pipeline.vlm.model);
          panel.toast(`\u300C${config.pipeline.vlm.model}\u300D\u5F3A\u5236\u601D\u8003\u3001\u65E0\u6CD5\u5173\u95ED\uFF0C\u5DF2\u6309\u6A21\u578B\u9ED8\u8BA4\u8FD0\u884C`);
        }
        return true;
      } catch (error) {
        panel.showError(error instanceof Error ? error.message : "\u6279\u6539\u5931\u8D25\uFF0C\u8BF7\u68C0\u67E5\u63A5\u53E3\u914D\u7F6E");
        return false;
      } finally {
        busy = false;
        panel.setBusy(false);
      }
    }
    // 观察器晚于首份卷加载时（刷新后立刻批改、脚本刚注入），identity 是空的；
    // 等接口数据到了再回填，否则这条历史永远点不了「定位」。
    async function backfillIdentity(historyId, imageKeys) {
      const deadline = Date.now() + 8e3;
      while (Date.now() < deadline) {
        const observed = currentHookIdentity();
        if (observed && observed.scanRecordId) {
          // 卷子已经换了就别回填，否则会把上一位学生的身份贴到这条记录上。
          const nowKeys = (currentQuestion?.images || []).map(stableImageKey).join("|");
          if (nowKeys !== imageKeys) return;
          const history = loadHistory().map((entry) => entry.id === historyId
            ? {
              ...entry,
              question: {
                ...entry.question,
                // 顺带把题号修正成接口口径（DOM 的 "43(1)" 查记录列表查不到），
                // 只改「原本就是 DOM 口径」的那种，接口口径原样保留。
                topicNumStr: observed.topicNumStr || entry.question.topicNumStr,
                identity: {
                  scanRecordId: observed.scanRecordId,
                  topicNumStr: observed.topicNumStr || "",
                  userCode: observed.userCode || "",
                  markingPaperId: observed.markingPaperId || ""
                }
              }
            }
            : entry);
          writeJson(STORAGE_KEYS.history, history);
          historyPanel.refresh(history);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 300));
      }
    }
    // 历史只留定位字段与归一化后的图片键：签名 URL / data URI 会过期并迅速撑爆存储。
    function historyQuestion(question) {
      return {
        questionId: question.questionId,
        // 题号与接口原始题号都留一份，方便按平台口径对账。
        topicNumStr: question.topicNumStr || question.questionId,
        questionText: question.questionText,
        maxScore: question.maxScore,
        subQuestions: question.subQuestions,
        identity: question.identity || null,
        imageKeys: (question.images || []).map(stableImageKey)
      };
    }
    // 历史只留展示需要的字段：模型原文（raw）与会话内用的 cacheKey 存进去只会白占配额、拖慢每次读取。
    function historyResult(result) {
      if (!isRecord(result)) return result;
      const rest = { ...result };
      delete rest.raw;
      delete rest.cacheKey;
      return rest;
    }
    // 改分状态机在 core/score-edit.ts（纯函数、可单测）；这里只负责取面板输入并判断是否真的改过。
    function applyScoreEdits() {
      const edits = typeof panel.getScoreEdits === "function" ? panel.getScoreEdits() : null;
      const next = applyScoreEdit(lastResult, edits);
      if (next === lastResult) return false;
      lastResult = next;
      return true;
    }
    async function submitResult(options = {}) {
      // 两种失败原因分开说：「没进阅卷页」和「还没批改」是两件事。
      if (!markingDoc) {
        panel.showError("\u672A\u68C0\u6D4B\u5230\u9605\u5377\u63A7\u4EF6\uFF0C\u8BF7\u5148\u6253\u5F00\u9605\u5377\u9875");
        return { ok: false, oldIdentity: null };
      }
      if (!lastResult) {
        panel.showError("\u8FD8\u6CA1\u6709\u6279\u6539\u7ED3\u679C\uFF0C\u8BF7\u5148\u70B9\u300C\u5F00\u59CB\u6279\u6539\u300D");
        return { ok: false, oldIdentity: null };
      }
      // 互斥 + 冷却：连点会把同一份卷提交两次，也会让提交回执错位到下一次点击上。
      if (submitting) return { ok: false, oldIdentity: null };
      if (Date.now() - lastSubmitAt < SUBMIT_COOLDOWN) {
        panel.toast("\u521A\u63D0\u4EA4\u8FC7\uFF0C\u8BF7\u7A0D\u5019\u518D\u8BD5");
        return { ok: false, oldIdentity: null };
      }
      submitting = true;
      try {
        const edited = applyScoreEdits();
        // 提交前把最终分数回显一次：保证「面板上看到的」就是「待会写进去的」。
        if (edited && lastResult) panel.setResult(lastResult);
        // 提交要等回执、最多几秒，这期间页面可能已经换卷，applyQuestion 会把 lastResult 清空。
        // 先用局部变量抓住这份结果，后面写历史、回缓存都只认它。
        const submittedResult = lastResult;
        const inputs = isJiukexingPlatform() ? jkxGetScoreInputs(markingDoc) : getScoreInputs(markingDoc);
        // 打分框比小题分多时，硬填只会把第一个框写上、后面留空，必须拦住说清楚。
        if (inputs.length > 1 && submittedResult.subScores.length !== inputs.length) {
          panel.showError(`小题分未回全（${submittedResult.subScores.length}/${inputs.length}），请先补齐再提交`);
          return { ok: false, oldIdentity: null };
        }
        let scores = inputs.length > 1 ? submittedResult.subScores.map((item) => item.score) : [Math.round(submittedResult.score * 10) / 10];
        if (isJiukexingPlatform()) {
          // 九科星只接受整数或半分：按最近半分取整并回显，保证面板看到的分数与写入一致。
          const rounded = jkxRoundScores(scores, inputs);
          if (rounded.changed) {
            scores = rounded.scores;
            if (inputs.length > 1) {
              submittedResult.subScores = submittedResult.subScores.map((item, index) => ({ ...item, score: scores[index] }));
              submittedResult.score = Math.round(scores.reduce((sum, value) => sum + value, 0) * 10) / 10;
            } else {
              submittedResult.score = scores[0];
            }
            lastResult = submittedResult;
            panel.setResult(lastResult);
            panel.toast(`九科星只支持整数或半分，已取整为 ${scores.join("、")}`);
          }
        }
        const label = scores.length > 1 ? `\u5404\u5C0F\u9898\u5206\u6570 ${scores.join("\u3001")}` : `${scores[0]} \u5206`;
        if (!options.silent && !options.skipConfirm && !window.confirm(`\u786E\u8BA4\u5199\u5165${label}\u5E76\u63D0\u4EA4\uFF1F`)) {
          return { ok: false, oldIdentity: null };
        }
        const oldIdentity = isJiukexingPlatform() ? jkxPaperIdentity() : getPaperIdentity();
        // 换卷判据需要提交前的 scanRecordId；接口没给就留空、退回图片判定。
        const oldScan = isJiukexingPlatform() ? "" : currentScanRecordId();
        // 填分必须回读一致才算写入成功，否则宁可不提交。
        const filled = isJiukexingPlatform() ? jkxFillScores(scores, markingDoc) : fillScores(scores, markingDoc);
        if (!filled.ok) {
          panel.showError(`\u5206\u6570\u672A\u5199\u5165\uFF0C\u5DF2\u4E2D\u6B62\u63D0\u4EA4\uFF1A${filled.error}`);
          return { ok: false, oldIdentity };
        }
        let verdict;
        if (isJiukexingPlatform()) {
          verdict = await jkxSubmitGrade(markingDoc);
          if (!verdict.ok && verdict.recoverable) {
            const recovered = await jkxRecoverSubmission();
            if (recovered) {
              // 平台已换到下一份卷：旧结果必须作废，避免老师把旧分数填到新答卷上。
              lastResult = null;
              panel.clearResult();
              panel.setSubtitle("九科星提交失败，已取下一份答卷，请重新批改");
            }
            verdict = {
              ok: false,
              confirmed: false,
              inferred: false,
              reason: recovered
                ? "九科星提交失败，已自动取下一份答卷，请核对阅卷记录后重新批改"
                : (jkxLastSubmitError || verdict.reason)
            };
          }
          lastSubmitAt = Date.now();
        } else {
          // iframe 可能刚被路由替换，提交前再确认一次观察器存活。
          ensureZhixueHook(markingDoc);
          resetCommitSignal();
          if (!submitGrade(markingDoc)) {
            panel.showError("\u5206\u6570\u5DF2\u586B\u5165\uFF0C\u4F46\u672A\u627E\u5230\u63D0\u4EA4\u6309\u94AE\uFF0C\u8BF7\u624B\u52A8\u63D0\u4EA4");
            return { ok: false, oldIdentity };
          }
          lastSubmitAt = Date.now();
          // 有接口观察器就以平台回执为准（最多等 2.5 秒）；没有观察器时保持旧行为。
          const observed = hookActive();
          const signal = observed ? await waitCommitSignal(2500) : null;
          // 回执丢了、回执认不出来，都不代表没提交：再看一眼卷子有没有真的换，
          // 避免把成功提交误报成失败后老师重复提交（旧写法只在 !signal 时探测，unknown 永远走不到）。
          const changed = observed && shouldProbePaperChange(signal) ? await waitPaperChanged(oldIdentity, oldScan, 3e3) : false;
          verdict = judgeSubmit(observed, signal, changed);
        }
        if (!verdict.ok) {
          panel.showError(verdict.reason);
          return { ok: false, oldIdentity };
        }
        // 提交即人工确认：需复核的条目顺手标记已复核，复核队列不会越积越长。
        const history = loadHistory().map((entry) => {
          if (entry.id !== lastHistoryId) return entry;
          const patch = { ...entry, result: historyResult(submittedResult), submitted: true, submitConfirmed: verdict.confirmed };
          if (submittedResult?.needsReview && !entry.reviewedAt) {
            patch.reviewedAt = Date.now();
            patch.reviewNote = entry.reviewNote || "\u63D0\u4EA4\u65F6\u81EA\u52A8\u6807\u8BB0";
          }
          return patch;
        });
        writeJson(STORAGE_KEYS.history, history);
        historyPanel.refresh(history);
        // 顺手把「阅卷记录」里的记录 id 解析出来存进历史：下次点定位不用再翻列表。
        const submittedHistoryId = lastHistoryId;
        // 题号/试卷 ID 以刚写进历史的那条为准：此刻 currentQuestion 可能已经换成下一份了。
        const submittedEntry = loadHistory().find((entry) => entry.id === submittedHistoryId);
        const submittedIdentity = submittedEntry?.question?.identity || null;
        if (submittedHistoryId && !isJiukexingPlatform()) {
          const fallbackIdentity = submittedIdentity || {
            scanRecordId: "",
            topicNumStr: submittedEntry?.question?.topicNumStr || "",
            userCode: "",
            markingPaperId: hookCurrentField("markingPaperId") || ""
          };
          void resolveMarkedRecordId(markingDoc, fallbackIdentity, submittedResult?.score).then((record) => {
            if (!record || !record.id) return;
            const patched = loadHistory().map((entry) => {
              if (entry.id !== submittedHistoryId) return entry;
              const identity = entry.question.identity || { scanRecordId: "", topicNumStr: "", userCode: "", markingPaperId: "" };
              return {
                ...entry,
                question: {
                  ...entry.question,
                  recordId: record.id,
                  // 按分数推测出来的记录要留痕：定位前必须让老师确认，否则可能跳到别人的卷子。
                  recordInferred: record.inferred === true,
                  // 学号是定位的钥匙：观察器漏了首份卷时靠这里补上。
                  identity: {
                    ...identity,
                    userCode: identity.userCode || record.userCode,
                    markingPaperId: identity.markingPaperId || fallbackIdentity.markingPaperId,
                    // 身份里的题号统一存接口口径（43,1），DOM 口径留着只用于显示
                    topicNumStr: identity.topicNumStr || jumpApiTopicNum(fallbackIdentity.topicNumStr)
                  }
                }
              };
            });
            writeJson(STORAGE_KEYS.history, patched);
            historyPanel.refresh(patched);
          }).catch(() => { /* 解析失败不影响提交结果 */ });
        }
        // 把人工改过的分数回写缓存：双评换第二个账号时命中缓存拿到的是最终分，而不是模型原始分。
        if (cache && submittedResult?.cacheKey) cache.set(submittedResult.cacheKey, submittedResult);
        lastResult = null;
        // 这份已提交，重批归属到此结束；下一份若来自队列，jumpToHistory 会重新设置。
        regradeTargetId = "";
        updateProgress();
        panel.setSubtitle(options.silent ? "\u8FDE\u7EED\u6279\u9605\u4E2D" : "\u5DF2\u63D0\u4EA4\uFF0C\u7B49\u5F85\u4E0B\u4E00\u4EFD");
        if (options.silent) {
          panel.setStage("\u5DF2\u63D0\u4EA4\uFF0C\u7B49\u5F85\u6362\u5377");
        } else {
          panel.toast(
            verdict.confirmed
              ? "\u5DF2\u63D0\u4EA4\uFF08\u5E73\u53F0\u5DF2\u786E\u8BA4\uFF09"
              : verdict.inferred
                ? "\u5DF2\u63D0\u4EA4\uFF08\u672A\u62FF\u5230\u56DE\u6267\uFF0C\u4F46\u9875\u9762\u5DF2\u6362\u5377\uFF09"
                : "\u5DF2\u63D0\u4EA4"
          );
          void (isJiukexingPlatform() ? jkxWaitForNextPaper(oldIdentity, oldScan) : waitForNextPaper(oldIdentity, oldScan)).then((changed) => {
            if (changed) void detect();
            else panel.setSubtitle("\u672A\u68C0\u6D4B\u5230\u6362\u5377\uFF0C\u53EF\u7EE7\u7EED\u4EBA\u5DE5\u64CD\u4F5C");
          });
        }
        // 复核队列模式下，这一份已经提交（需复核的条目会被自动标记已复核），直接推进下一条。
        if (!options.silent && reviewQueueActive) scheduleReviewAdvance();
        return { ok: true, oldIdentity, oldScan };
      } finally {
        submitting = false;
      }
    }
    // 历史记录定位：切题号 → 学号换记录 id → 调页面自己的回评方法 → 重新读题号与满分。
    async function jumpToHistory(entry, options = {}) {
      if (isJiukexingPlatform()) {
        panel.toast("九科星暂不支持历史定位，请人工在阅卷记录里找这份卷子");
        return;
      }
      if (autoMode) {
        panel.toast("\u8FDE\u7EED\u6279\u9605\u4E2D\u4E0D\u80FD\u5B9A\u4F4D\uFF0C\u8BF7\u5148\u505C\u6B62");
        return;
      }
      if (busy || submitting) {
        panel.toast("\u6B63\u5728\u5904\u7406\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5");
        return;
      }
      // 提交时按分数猜出来的记录：定位即换卷，猜错就是别人的卷子，必须人工确认一次。
      if (entry?.question?.recordInferred && !window.confirm("\u8FD9\u6761\u8BB0\u5F55\u7684\u5377\u5B50\u662F\u6309\u5206\u6570\u63A8\u6D4B\u5339\u914D\u7684\uFF0C\u53EF\u80FD\u4E0D\u662F\u8FD9\u4F4D\u5B66\u751F\u3002\u4ECD\u8981\u5B9A\u4F4D\uFF1F")) {
        return;
      }
      const doc = markingDoc || await waitForMarkingDocument(6e3);
      if (!doc) {
        panel.showError("\u672A\u68C0\u6D4B\u5230\u9605\u5377\u63A7\u4EF6\uFF0C\u8BF7\u5148\u6253\u5F00\u9605\u5377\u9875");
        return;
      }
      markingDoc = doc;
      ensureZhixueHook(doc);
      // 跳转前先记下当前打分框的值，跳完要等它换成目标卷的分数再对账。
      const scoresBefore = readFilledScores(doc);
      busy = true;
      panel.setBusy(true);
      panel.clearError();
      panel.setStage("\u5B9A\u4F4D\u5386\u53F2\u8BB0\u5F55");
      try {
        const result = await jumpToMarkedRecord(entry, {
          doc,
          onPage: (page, total) => panel.setStage("\u5B9A\u4F4D\u5386\u53F2\u8BB0\u5F55", `\u7FFB\u8BB0\u5F55 ${page}/${total} \u9875`)
        });
        if (!result.ok) {
          panel.showError(result.error);
          // 定位失败就退出队列模式，避免下一次提交被带去别的卷子。
          reviewQueueActive = false;
          regradeTargetId = "";
          return;
        }
        // 没换卷时只有「当前学号就是目标学号」才算定位成功：否则队列会把眼前这份卷写到别人的历史记录上。
        const expectedUser = String(entry?.question?.identity?.userCode || "").trim();
        const observedUser = String(currentHookIdentity()?.userCode || (answerSnapshot(doc)?.identity || {}).userCode || "").trim();
        if (!result.changed && (!expectedUser || observedUser !== expectedUser)) {
          panel.showError("\u56DE\u8BC4\u540E\u6CA1\u770B\u5230\u76EE\u6807\u5377\uFF0C\u5DF2\u505C\u6B62\u5B9A\u4F4D\uFF1B\u8BF7\u4EBA\u5DE5\u786E\u8BA4\u5F53\u524D\u5377\u540E\u91CD\u8BD5");
          reviewQueueActive = false;
          regradeTargetId = "";
          return;
        }
        if (!result.changed) panel.toast("\u5DF2\u53D1\u9001\u56DE\u8BC4\uFF0C\u4F46\u6CA1\u770B\u5230\u6362\u5377\uFF0C\u8BF7\u4EBA\u5DE5\u786E\u8BA4");
        // 定位成功后才进入队列模式：失败时不能让下一次提交被带去别的卷子。
        if (options.fromQueue) reviewQueueActive = true;
        // 换卷后旧结果必须作废：面板上留着上一份的分数会诱导提交到这份卷上。
        lastResult = null;
        currentQuestion = null;
        panel.clearResult();
        if (result.record?.id && entry?.id) {
          const patched = loadHistory().map((item) => item.id === entry.id
            ? { ...item, question: { ...item.question, recordId: result.record.id } }
            : item);
          writeJson(STORAGE_KEYS.history, patched);
          historyPanel.refresh(patched);
        }
        applyQuestion(readQuestion(doc));
        // 记录这次批改归属：后面「开始批改」要覆盖这条，而不是再插一条重复历史。
        regradeTargetId = entry?.id || "";
        updateProgress();
        // 平台回填的是「这条记录当时的分数」，和本地历史对不上说明中途有人改过分。
        // 顺带用它给一句明确的定位反馈：换卷后副标题会被观察器改回「已读取题号」。
        const filled = await waitScoresSettled(doc, scoresBefore, 1500);
        const actual = filled.length > 1 ? filled.reduce((sum, value) => sum + value, 0) : filled[0];
        const expected = Number(entry?.result?.score);
        const mismatch = Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) > 0.05;
        panel.toast(
          mismatch
            ? `\u8BE5\u5377\u5F53\u524D ${actual} \u5206\uFF0C\u5386\u53F2\u8BB0\u5F55\u662F ${expected} \u5206\uFF0C\u53EF\u80FD\u5DF2\u88AB\u4ED6\u4EBA\u6539\u5206`
            : `\u5DF2\u5B9A\u4F4D\u5230\u5B66\u53F7 ${result.userCode}${Number.isFinite(actual) ? `\uFF0C\u5F53\u524D ${actual} \u5206` : ""}`
        );
        historyPanel.hide();
        panel.setSubtitle(`\u5DF2\u5B9A\u4F4D\u5230\u5B66\u53F7 ${result.userCode}`);
        if (reviewQueueActive) {
          const remain = pendingReviewEntries().length;
          panel.setSubtitle(`\u590D\u6838\u961F\u5217 \xB7 \u5269\u4F59 ${remain} \u6761`);
        }
      } catch (error) {
        panel.showError(error instanceof Error ? error.message : "\u5B9A\u4F4D\u5931\u8D25\uFF0C\u8BF7\u624B\u52A8\u5728\u9605\u5377\u8BB0\u5F55\u91CC\u627E\u8FD9\u4E00\u4EFD");
        reviewQueueActive = false;
        regradeTargetId = "";
      } finally {
        busy = false;
        panel.setBusy(false);
      }
    }
    // 队列里还剩哪些：需复核 + 未标记已复核 + 能定位。
    function pendingReviewEntries() {
      return loadHistory().filter((entry) => entry.result?.needsReview && !entry.reviewedAt && canJumpRecord(entry));
    }
    // 提交成功后自动跳下一条，把「复核」做成一路走到底的流程；队列空了就收尾。
    function scheduleReviewAdvance() {
      window.setTimeout(() => {
        void advanceReviewQueue();
      }, 900);
    }
    async function advanceReviewQueue() {
      if (!reviewQueueActive || autoMode) return;
      const pending = pendingReviewEntries();
      if (pending.length === 0) {
        reviewQueueActive = false;
        panel.toast("\u590D\u6838\u961F\u5217\u5DF2\u5B8C\u6210");
        panel.setSubtitle("\u590D\u6838\u961F\u5217\u5DF2\u5B8C\u6210");
        return;
      }
      await jumpToHistory(pending[0], { fromQueue: true });
    }
    async function toggleContinuous() {
      if (autoMode) {
        autoMode = false;
        autoStopRequested = true;
        panel.setAutoMode(false);
        panel.setSubtitle("\u5DF2\u505C\u6B62\u8FDE\u7EED\u6279\u9605");
        panel.toast("\u8FDE\u7EED\u6279\u9605\u5DF2\u505C\u6B62");
        return;
      }
      const confirmed = window.confirm("\u8FDE\u7EED\u6279\u9605\u4F1A\u81EA\u52A8\u6279\u6539\u5E76\u63D0\u4EA4\u6BCF\u4E00\u4EFD\uFF0C\u9047\u5230\u9519\u8BEF\u6216\u7B49\u4E0D\u5230\u6362\u5377\u4F1A\u505C\u6B62\u3002\u786E\u5B9A\u5F00\u59CB\uFF1F");
      if (!confirmed) return;
      autoMode = true;
      autoStopRequested = false;
      panel.setAutoMode(true);
      panel.clearError();
      let count = 0;
      // 份数上限：无人看管时也不会一路跑到没配额。
      const limit = Math.max(1, Math.min(CONTINUOUS_LIMIT_MAX, Number(config.continuousLimit) || 20));
      while (autoMode && !autoStopRequested) {
        if (count >= limit) {
          panel.setSubtitle(`\u5DF2\u8FBE\u8FDE\u7EED\u6279\u9605\u4E0A\u9650 ${limit} \u4EFD\uFF0C\u5DF2\u505C\u6B62`);
          panel.toast(`\u5DF2\u8FBE\u5230 ${limit} \u4EFD\u4E0A\u9650`);
          break;
        }
        count += 1;
        panel.setSubtitle(`\u8FDE\u7EED\u6279\u9605\u4E2D \xB7 \u7B2C ${count} \u4EFD`);
        const graded = await runGrade2();
        if (!graded || !autoMode || autoStopRequested) break;
        const submitted = await submitResult({ silent: true });
        if (!submitted.ok || !autoMode || autoStopRequested) break;
        panel.setSubtitle(`\u8FDE\u7EED\u6279\u9605\u4E2D \xB7 \u7B2C ${count} \u4EFD\u5DF2\u63D0\u4EA4\uFF0C\u7B49\u5F85\u6362\u5377\uFF08\u53EF\u5207\u6362\u5230\u5176\u4ED6\u6807\u7B7E\u9875\uFF09`);
        const changed = isJiukexingPlatform()
          ? await jkxWaitForNextPaper(submitted.oldIdentity, submitted.oldScan)
          : await waitForNextPaper(submitted.oldIdentity, submitted.oldScan);
        if (!changed || !autoMode || autoStopRequested) {
          if (autoMode) panel.showError("\u7B49\u5F85\u6362\u5377\u8D85\u65F6\uFF0C\u8FDE\u7EED\u6279\u9605\u5DF2\u505C\u6B62\u3002\u82E5\u521A\u624D\u5207\u6362\u4E86\u754C\u9762\uFF0C\u8BF7\u786E\u8BA4\u9605\u5377\u9875\u4ECD\u6253\u5F00\u4E14\u5DF2\u663E\u793A\u65B0\u4F5C\u7B54\u56FE\u540E\u91CD\u65B0\u5F00\u59CB");
          break;
        }
        await detect();
        await new Promise((resolve) => window.setTimeout(resolve, 300));
      }
      autoMode = false;
      autoStopRequested = false;
      panel.setAutoMode(false);
      panel.setSubtitle(`\u8FDE\u7EED\u6279\u9605\u5DF2\u505C\u6B62 \xB7 \u5171 ${count} \u4EFD`);
    }
    async function detect(waitMs) {
      if (detecting) return;
      detecting = true;
      window.clearTimeout(detectTimer);
      try {
        if (!isZhixueHost() && !isJiukexingPlatform()) {
          panel.setSubtitle("\u5F53\u524D\u975E\u9605\u5377\u9875\u9762");
          return;
        }
        const jkx = isJiukexingPlatform();
        const doc = jkx
          ? await jkxWaitForMarkingDocument(waitMs === void 0 ? 1e4 : waitMs)
          : await waitForMarkingDocument(waitMs === void 0 ? 1e4 : waitMs);
        if (!doc) {
          panel.setSubtitle("\u672A\u68C0\u6D4B\u5230\u9605\u5377\u63A7\u4EF6");
          // 智学网是「容器 + iframe」的 SPA：启动时 iframe 还停在试卷列表，
          // 点「阅卷」后同一个 iframe 才导航到阅卷页。只探测一次会永远错过，
          // 这里退到 1.5 秒一轮的轻量轮询，找到阅卷页后自动停止。
          detectTimer = window.setTimeout(() => {
            void detect(0).catch(() => {});
          }, 1500);
          return;
        }
        markingDoc = doc;
        if (jkx) {
          if (jkxIsRegradeMode()) panel.setSubtitle("九科星回评页面暂不支持自动批改");
          applyQuestion(jkxReadQuestion(doc));
          updateProgress();
          watchDocument(doc);
        } else {
          // 每次拿到阅卷文档都校验一次：平台路由切换会换掉 iframe，旧 hook 随之失效。
          ensureZhixueHook(doc);
          applyQuestion(readQuestion(doc));
          updateProgress();
          watchDocument(doc);
        }
      } finally {
        detecting = false;
      }
    }
    // 判「还是同一份卷」：题号 + 作答图（去签名）+ 接口身份三者都对得上才算没换。
    // 刚换卷时观察器比 DOM 慢，scanRecordId 可能一边为空——这时不能据此判换卷，
    // 否则老师刚批完就被清空结果，点提交只会得到「请先完成批改」。
    function samePaper(a, b) {
      if (!a || !b) return false;
      // 题号口径会从 DOM 的 43(1) 变成接口的 43,1，归一后再比，别把同一道题判成换卷。
      const topicOf = (value) => (typeof rubricTopicKey === "function" ? rubricTopicKey(value) : String(value || ""));
      if (topicOf(a.questionId) !== topicOf(b.questionId)) return false;
      if (a.scanRecordId && b.scanRecordId && a.scanRecordId !== b.scanRecordId) return false;
      // 两边都有 scanRecordId 且相同：确定是同一份卷。此时图片集合抖动（懒加载、轮播、缩略图隐藏）
      // 不能被判成换卷，否则老师刚批完的结果会被观察器的一次刷新清空。
      if (a.scanRecordId && b.scanRecordId) return true;
      if ((a.images || []).length !== (b.images || []).length) return false;
      const key = (url) => resourceKey(url) || url;
      const left = (a.images || []).map(key).sort().join("|");
      const right = (b.images || []).map(key).sort().join("|");
      return left === right;
    }
    function applyQuestion(question) {
      if (!question) return;
      if (samePaper(currentQuestion, question)) return;
      // 自然换卷后不再属于刚才定位的历史条目，重批目标随之失效。
      regradeTargetId = "";
      const previousSlot = rubricSlotKey(currentQuestion);
      currentQuestion = question;
      lastResult = null;
      panel.setQuestion(question);
      panel.setSubtitle(`\u5DF2\u8BFB\u53D6\u9898\u53F7 ${question.questionId}`);
      panel.clearError();
      syncRubricForQuestion(previousSlot, question);
    }
    // 切题时把上一题的标准存回它的槽位，再载入新题号已存的那份。
    // 新题号没存过就清空答案/标准（上一题已自动保存）：拿错答案键批改比多填一次危险得多。
    function syncRubricForQuestion(previousSlot, question) {
      const nextSlot = rubricSlotKey(question);
      const switched = Boolean(previousSlot) && previousSlot !== nextSlot;
      const saved = switched ? putRubricPreset(previousSlot, config.context) : false;
      if (!nextSlot) return;
      const preset = getRubricPreset(nextSlot);
      if (preset && rubricHasContent(preset)) {
        if (sameRubricContext(config.context, preset)) return;
        config = { ...config, context: rubricContextFields(preset) };
        saveConfig(config);
        panel.toast(`\u5DF2\u8F7D\u5165\u9898\u53F7 ${rubricSlotLabel(question)} \u7684\u8BC4\u5206\u6807\u51C6`);
        return;
      }
      if (!switched || !saved || !rubricHasContent(config.context)) return;
      config = { ...config, context: { ...config.context, question: "", answer: "", rubric: "", maxScore: 0 } };
      saveConfig(config);
      panel.toast(`\u9898\u53F7 ${rubricSlotLabel(question)} \u8FD8\u6CA1\u5B58\u8FC7\u6807\u51C6\uFF0C\u4E0A\u4E00\u9898\u7684\u5DF2\u81EA\u52A8\u4FDD\u5B58`);
    }
    // 进度条：页面文本「初评已阅量/任务量」优先，接口计数兜底。
    function updateProgress() {
      const progress = isJiukexingPlatform() ? jkxReadProgress(markingDoc) : readProgress(markingDoc);
      panel.setProgress(progress ? `\u5DF2\u6279 ${progress.marked} / \u4EFB\u52A1 ${progress.todo}` : "");
    }
    // 只盯题号/作答图/进度这几个容器：监听整个 body 会让「阅卷记录」这种大列表
    // 每敲一个字、每翻一页都触发一次全量快照。节点被路由整段替换时靠 2 秒复检重新挂。
    function watchDocument(doc) {
      observer?.disconnect();
      window.clearTimeout(observerTimer);
      window.clearInterval(watchTimer);
      if (isJiukexingPlatform()) {
        const refreshJkx = () => {
          applyQuestion(jkxReadQuestion(doc));
          updateProgress();
        };
        const root = document.querySelector("#app") || document.documentElement;
        const scheduleJkx = () => {
          // 页面有倒计时等高频节点更新时，不能每次变动都把刷新往后拖。
          if (observerTimer) return;
          observerTimer = window.setTimeout(() => {
            observerTimer = 0;
            refreshJkx();
          }, 600);
        };
        observer = new MutationObserver(scheduleJkx);
        if (root) observer.observe(root, { childList: true, subtree: true, characterData: true });
        let lastJkxKey = jkxQuickKey();
        watchTimer = window.setInterval(() => {
          if (!jkxFindPage()) {
            if (!redetecting) {
              redetecting = true;
              void detect(0).finally(() => {
                redetecting = false;
              });
            }
            return;
          }
          const key = jkxQuickKey();
          if (key === lastJkxKey) return;
          lastJkxKey = key;
          window.clearTimeout(observerTimer);
          observerTimer = window.setTimeout(() => {
            observerTimer = 0;
            refreshJkx();
          }, 0);
        }, 2000);
        return;
      }
      // doc 可能是 iframe 文档，也可能是 wujie 的 shadow root（没有 body）。
      const scope = doc.body || doc;
      if (!scope) return;
      const refresh = () => {
        applyQuestion(readQuestion(doc));
        updateProgress();
      };
      const schedule = () => {
        window.clearTimeout(observerTimer);
        observerTimer = window.setTimeout(refresh, 600);
      };
      const targets = () => Array.from(doc.querySelectorAll("#topicImgContent, #currentTopicIndex, #containter_topicTxt, .progress"));
      const quickKey = () => {
        const first = doc.querySelector('div[name="topicImg"] img');
        return `${doc.querySelector(SELECTORS.topicIndex)?.textContent?.trim() || ""}|${(first?.currentSrc || first?.src || "").slice(-80)}`;
      };
      let bound = [];
      let lastKey = quickKey();
      const bind = () => {
        const list = targets();
        const alive = list.length > 0 && list.every((node) => node.isConnected);
        if (alive && bound.length === list.length && bound.every((node, index) => node === list[index])) return;
        observer?.disconnect();
        bound = list.length > 0 ? list : [scope];
        observer = new MutationObserver(schedule);
        for (const node of bound) observer.observe(node, { childList: true, subtree: true, characterData: true });
      };
      bind();
      // 兜底：接口和 DOM 事件都没反应时，题号或首图变了也补一次刷新。
      watchTimer = window.setInterval(() => {
        // 首次打开时 iframe/微前端容器可能先给一个只有打分框的中间页，随后整段换掉。
        // 旧 doc 脱离页面后继续观察它永远等不到图，这里重新探测一次。
        if (!rootAlive(doc)) {
          if (!redetecting) {
            redetecting = true;
            void detect().finally(() => {
              redetecting = false;
            });
          }
          return;
        }
        bind();
        const key = quickKey();
        if (key === lastKey) return;
        lastKey = key;
        schedule();
      }, 2000);
    }
    GM_registerMenuCommand("\u667A\u9605\u6279\u6539\u52A9\u624B \xB7 \u6253\u5F00\u9762\u677F", () => panel.show());
    GM_registerMenuCommand("\u667A\u9605\u6279\u6539\u52A9\u624B \xB7 \u8FDE\u7EED\u6279\u9605", () => {
      void toggleContinuous();
    });
    GM_registerMenuCommand("\u667A\u9605\u6279\u6539\u52A9\u624B \xB7 \u8BBE\u7F6E", () => settingsPanel.show(config));
    GM_registerMenuCommand("\u667A\u9605\u6279\u6539\u52A9\u624B \xB7 \u5386\u53F2", () => historyPanel.show(loadHistory()));
    GM_registerMenuCommand("\u667A\u9605\u6279\u6539\u52A9\u624B \xB7 \u6E05\u7A7A\u7F13\u5B58", () => {
      cache.clear();
      panel.toast("\u7F13\u5B58\u5DF2\u6E05\u7A7A");
    });
    // 缓存写入是合并批量的，页面关闭前补一次落盘，避免丢最后几份结果。
    window.addEventListener("pagehide", () => cache?.flush?.());
    await detect();
  }
  void bootstrap().catch((error) => {
    console.warn("[\u667A\u9605\u6279\u6539\u52A9\u624B] \u542F\u52A8\u5931\u8D25", error instanceof Error ? error.message : "\u672A\u77E5\u9519\u8BEF");
  });
