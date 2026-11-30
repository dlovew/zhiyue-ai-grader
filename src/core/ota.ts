  // src/core/ota.ts
  // 默认走 raw.githubusercontent.com 上的 version.json：不受 GitHub API 匿名限流影响。
  // 只在这里定义一次来源：默认源以配置里的 DEFAULT_CONFIG.ota.source 为准（config.ts 先加载）。
var DEFAULT_UPDATE_SOURCE = DEFAULT_CONFIG.ota.source;
  var GITHUB_RATE_LIMIT_MESSAGE = "GitHub API \u9650\u6D41\uFF0C\u8BF7\u5728\u8BBE\u7F6E\u91CC\u628A\u66F4\u65B0\u6E90\u6539\u4E3A raw version.json \u5730\u5740";

  function parseVersion(value) {
    const text = String(value ?? "").trim().replace(/^v/i, "");
    if (!text) return [0];
    const parts = text.split(/[.\-+\s]/).map((part) => {
      const match = String(part).match(/\d+/);
      return match ? Number(match[0]) : 0;
    });
    return parts.length ? parts : [0];
  }

  function compareVersions(left, right) {
    const a = parseVersion(left);
    const b = parseVersion(right);
    const size = Math.max(a.length, b.length);
    for (let i = 0; i < size; i += 1) {
      const av = a[i] || 0;
      const bv = b[i] || 0;
      if (av > bv) return 1;
      if (av < bv) return -1;
    }
    return 0;
  }

  // GitHub Release 页面地址可直接填；自动换成 raw version.json，绕开 GitHub API 匿名限流。
  function normalizeUpdateSource(raw) {
    const source = String(raw || "").trim() || DEFAULT_UPDATE_SOURCE;
    const latest = source.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/latest\/?$/i);
    if (latest) return `https://raw.githubusercontent.com/${latest[1]}/${latest[2]}/main/version.json`;
    const tagged = source.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)\/?$/i);
    if (tagged) return `https://raw.githubusercontent.com/${tagged[1]}/${tagged[2]}/main/version.json`;
    return source;
  }

  function shouldCheckUpdate(config, now = Date.now()) {
    const ota = config?.ota || {};
    if (ota.enabled === false) return false;
    const hours = Math.max(1, Number(ota.checkIntervalHours) || 24);
    return now - (Number(ota.lastCheckAt) || 0) >= hours * 3600e3;
  }

  function pickReleaseAsset(release) {
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const script = assets.find((asset) => /\.user\.js$/i.test(String(asset?.name || asset?.browser_download_url || "")));
    return String(script?.browser_download_url || release?.html_url || "");
  }

  // raw version.json 只有版本号，按本仓库 Release 资产命名规则补出页面与下载地址。
  function deriveReleaseLinks(requestUrl, version) {
    const match = String(requestUrl || "").match(/^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\//i);
    const plain = String(version || "").replace(/^v/i, "");
    if (!match || !plain) return { releaseUrl: "", downloadUrl: "" };
    const owner = match[1];
    const repo = match[2];
    return {
      releaseUrl: `https://github.com/${owner}/${repo}/releases/tag/v${plain}`,
      downloadUrl: `https://github.com/${owner}/${repo}/releases/download/v${plain}/zhiyue-grader-${plain}.user.js`
    };
  }

  function parseUpdateResponse(text, requestUrl) {
    const raw = String(text || "").trim();
    if (!raw) throw new Error("\u6CA1\u6709\u627E\u5230\u53EF\u7528\u66F4\u65B0\u4FE1\u606F");
    let data = null;
    try { data = JSON.parse(raw); } catch { data = null; }
    if (data && typeof data === "object") {
      const version = String(data.tag_name || data.version || data.latest_version || "").trim();
      if (!version) throw new Error("\u6CA1\u6709\u627E\u5230\u53EF\u7528\u66F4\u65B0\u4FE1\u606F");
      const plain = version.replace(/^v/i, "");
      const derived = deriveReleaseLinks(requestUrl, plain);
      return {
        latestVersion: plain,
        releaseUrl: String(data.html_url || data.url || derived.releaseUrl || requestUrl || ""),
        downloadUrl: String(data.download_url || pickReleaseAsset(data) || derived.downloadUrl || data.html_url || ""),
        notes: String(data.body || data.notes || "")
      };
    }
    // 也接受直接指向 .user.js 的源：从脚本头解析 @version，下载地址就是源地址。
    const match = raw.match(/\/\/\s*@version\s+(\S+)/i);
    if (!match) throw new Error("\u6CA1\u6709\u627E\u5230\u53EF\u7528\u66F4\u65B0\u4FE1\u606F");
    return {
      latestVersion: match[1].trim().replace(/^v/i, ""),
      releaseUrl: requestUrl,
      downloadUrl: requestUrl,
      notes: ""
    };
  }

  async function checkForUpdate(source, currentVersion, timeoutMs = 15e3) {
    const url = normalizeUpdateSource(source);
    let response;
    try {
      response = await gmRequest({
        method: "GET",
        url,
        headers: { Accept: "application/vnd.github+json, text/plain;q=0.9, */*;q=0.8" },
        timeout: timeoutMs
      });
    } catch (error) {
      if (/rate limit exceeded/i.test(String(error?.message || ""))) throw new Error(GITHUB_RATE_LIMIT_MESSAGE);
      throw error;
    }
    const info = parseUpdateResponse(response.responseText, url);
    const current = String(currentVersion || (typeof ZYGR_VERSION === "string" ? ZYGR_VERSION : "0.0.0"));
    return {
      available: compareVersions(info.latestVersion, current) > 0,
      currentVersion: current,
      latestVersion: info.latestVersion,
      releaseUrl: info.releaseUrl,
      downloadUrl: info.downloadUrl,
      notes: info.notes,
      source: url
    };
  }

  function updateIsVisible(result, skipVersion) {
    if (!result?.available) return false;
    return compareVersions(result.latestVersion, skipVersion || "0.0.0") > 0;
  }
