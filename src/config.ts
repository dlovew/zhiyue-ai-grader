  // src/config.ts
  var DEFAULT_CONFIG = {
    version: 1,
    pipeline: {
      vlm: { endpoint: "", apiKey: "", model: "", platform: "custom", compat: {} },
      thinkingMode: "off",
      outputMode: "standard",
      maxConcurrent: 2,
      maxRpm: 60,
      maxTpm: 6e4,
      timeoutMs: 12e4
    },
    context: {
      question: "",
      answer: "",
      rubric: "",
      maxScore: 0,
      subject: ""
    },
    image: {
      // 图片只做等比缩小：裁切、切条重排、多图合并都会改变版面或牺牲单页分辨率。
      maxEdge: 1600,
      quality: 0.82,
      detail: "high",
      autoBySubject: true
    },
    ota: {
      enabled: true,
      // 默认读 raw version.json，避免 GitHub API 匿名限流；也支持 Release 页面或 .user.js 直链。
      source: "https://raw.githubusercontent.com/dlovew/zhiyue-ai-grader/main/version.json",
      checkIntervalHours: 24,
      lastCheckAt: 0,
      skipVersion: ""
    },
    historyLimit: 500,
    // 连续批阅份数上限：大型考试常有几千份，保留一个硬上限防止无人看管时无限跑。
    continuousLimit: 20,
    cacheTtlDays: 30,
    cacheMaxEntries: 2000
  };
  function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }
  // 按默认值的类型规整外部输入：字符串只收字符串、数字只收有限数、嵌套对象递归兜底。
  // 导入的备份或损坏的本地数据不能把默认配置覆盖成 null / 数字，否则 validateConfig 会抛错、脚本起不来。
  function coerceValue(fallback, value) {
    if (typeof fallback === "number") {
      // null / 布尔 / 空串都不该变成 0：清空一个数字项应回退默认值，而不是把上限调成 0。
      if (typeof value !== "number" && typeof value !== "string") return fallback;
      if (String(value).trim() === "") return fallback;
      const number = Number(value);
      return Number.isFinite(number) ? number : fallback;
    }
    if (typeof fallback === "boolean") return typeof value === "boolean" ? value : fallback;
    if (typeof fallback === "string") return typeof value === "string" ? value : fallback;
    if (Array.isArray(fallback)) return Array.isArray(value) ? clone(value) : clone(fallback);
    if (isRecord(fallback)) {
      if (!isRecord(value)) return clone(fallback);
      // 空对象是自由结构（如 vlm.compat）：整块接受用户的值，只在类型不对时回退。
      if (Object.keys(fallback).length === 0) return clone(value);
      const result = {};
      for (const key of Object.keys(fallback)) {
        result[key] = key in value ? coerceValue(fallback[key], value[key]) : clone(fallback[key]);
      }
      return result;
    }
    return value === void 0 ? fallback : value;
  }
  // 只保留默认配置里存在的键：旧版本遗留的裁切/切条/合并开关会被自动丢弃。
  function sanitizeConfig(raw) {
    const base = clone(DEFAULT_CONFIG);
    if (!isRecord(raw)) return base;
    const result = coerceValue(base, raw);
    // 规整后的结构一定是当前 schema：版本号不能跟着外部备份走，否则下次启动又被判成旧格式。
    result.version = DEFAULT_CONFIG.version;
    return result;
  }
  // 校验并规整导出的配置备份；格式不符时返回 null。
  function parseConfigBackup(text) {
    try {
      const data = JSON.parse(String(text || ""));
      if (!isRecord(data) || data.app !== "zygr" || !isRecord(data.config)) return null;
      return {
        config: data.config,
        keys: isRecord(data.keys) ? data.keys : {},
        models: isRecord(data.models) ? data.models : {},
        thinkingModes: isRecord(data.thinkingModes) ? data.thinkingModes : {},
        rubrics: isRecord(data.rubrics) ? data.rubrics : {}
      };
    } catch {
      return null;
    }
  }
  function loadConfig() {
    const raw = readJson(STORAGE_KEYS.config, {});
    if (!isRecord(raw) || raw.version !== 1) return clone(DEFAULT_CONFIG);
    const config = sanitizeConfig(raw);
    const oldPipeline = isRecord(raw.pipeline) ? raw.pipeline : {};
    if (Object.prototype.hasOwnProperty.call(oldPipeline, "disableThinking") && !Object.prototype.hasOwnProperty.call(oldPipeline, "thinkingMode")) {
      config.pipeline.thinkingMode = normalizeThinkingMode(oldPipeline.disableThinking);
    }
    // 1.3.9 早期版本默认用 GitHub API 查更新，匿名限流严重；自动迁移到 raw version.json。
    if (String(config.ota.source).trim() === "https://api.github.com/repos/dlovew/zhiyue-ai-grader/releases/latest") {
      config.ota.source = DEFAULT_CONFIG.ota.source;
    }
    return config;
  }
  function saveConfig(config) {
    return writeJson(STORAGE_KEYS.config, config);
  }
  function validateConfig(config) {
    const errors = [];
    const { pipeline, context } = config;
    const requireService = (name, service, needKey = true) => {
      if (!service.endpoint.trim()) errors.push(`${name}\uFF1A\u8BF7\u586B\u5199\u63A5\u53E3\u5730\u5740`);
      if (!service.model.trim()) errors.push(`${name}\uFF1A\u8BF7\u586B\u5199\u6A21\u578B\u540D\u79F0`);
      if (needKey && !service.apiKey.trim()) errors.push(`${name}\uFF1A\u8BF7\u586B\u5199 API Key`);
    };
    requireService("\u591A\u6A21\u6001\u670D\u52A1", pipeline.vlm);
    if (!context.answer.trim()) errors.push("\u6279\u6539\u4E0A\u4E0B\u6587\uFF1A\u8BF7\u586B\u5199\u53C2\u8003\u7B54\u6848");
    if (!context.rubric.trim()) errors.push("\u6279\u6539\u4E0A\u4E0B\u6587\uFF1A\u8BF7\u586B\u5199\u8BC4\u5206\u6807\u51C6");
    if (!(context.maxScore > 0)) errors.push("\u6279\u6539\u4E0A\u4E0B\u6587\uFF1A\u8BF7\u586B\u5199\u672C\u65B9\u6848\u6EE1\u5206");
    if (pipeline.maxConcurrent < 1 || pipeline.maxConcurrent > 8) errors.push("\u5E76\u53D1\u4E0A\u9650\u9700\u5728 1\u20138 \u4E4B\u95F4");
    if (pipeline.maxRpm < 1) errors.push("RPM \u9884\u7B97\u9700\u5927\u4E8E 0");
    if (pipeline.maxTpm < 1e3) errors.push("TPM \u9884\u7B97\u9700\u4E0D\u5C0F\u4E8E 1000");
    return errors;
  }
  function resetConfig() {
    // 给副本而不是常量引用：后续任何就地修改都不能污染 DEFAULT_CONFIG。
    saveConfig(clone(DEFAULT_CONFIG));
  }
  function clearAllData() {
    removeKey(STORAGE_KEYS.config);
    removeKey(STORAGE_KEYS.history);
    removeKey(STORAGE_KEYS.cache);
    removeKey(STORAGE_KEYS.stats);
    removeKey(STORAGE_KEYS.cacheProbe);
    removeKey(STORAGE_KEYS.thinkingForced);
    removeKey(PRESET_STORAGE_KEY);
    removeKey(RUBRIC_LIBRARY_KEY);
    removeKey(PLATFORM_KEYS_KEY);
    removeKey(PLATFORM_MODELS_KEY);
    removeKey(PLATFORM_THINKING_KEY);
    removeKey("zygr.submit.skipConfirm.v1");
  }

