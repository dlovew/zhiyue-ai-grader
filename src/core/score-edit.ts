// src/core/score-edit.ts
// 改分状态机（纯函数，不碰 DOM、不碰存储）：
//   只改小题 → 总分 = 小题合计（绝不按旧总分缩放）；
//   只改总分 → 按当前小题比例分摊，小题全 0 时按满分比例分摊；
//   两者都改 → 听最后一次编辑。
// 旧实现无条件按总分重算，老师把某小题从 5 改成 7 后会被旧总分静默缩放回去。
function applyScoreEdit(result, edits) {
  if (typeof result !== "object" || result === null) return result;
  if (typeof edits !== "object" || edits === null) return result;
  if (edits.totalDirty !== true && edits.subDirty !== true) return result;
  const next = {
    ...result,
    subScores: Array.isArray(result.subScores) ? result.subScores.map((item) => ({ ...item })) : []
  };
  const maxScore = Number(next.maxScore) || 999;
  const subs = Array.isArray(edits.subScores) && edits.subScores.length === next.subScores.length
    ? edits.subScores
    : null;
  if (subs) {
    subs.forEach((value, index) => {
      // 清空的输入框传 null：跳过而不是写 0。
      if (!Number.isFinite(value)) return;
      const max = Number(next.subScores[index].maxScore) || 999;
      next.subScores[index].score = Math.min(Math.max(value, 0), max);
    });
  }
  const totalEdited = edits.totalDirty === true && Number.isFinite(edits.total);
  const subEdited = edits.subDirty === true && Boolean(subs);
  if (totalEdited && (!subEdited || edits.lastEdited === "total")) {
    const total = Math.min(Math.max(edits.total, 0), maxScore);
    distributeScoreTotal(next, total);
    next.score = total;
  } else if (subEdited) {
    next.score = Math.min(
      next.subScores.reduce((sum, item) => sum + Number(item.score || 0), 0),
      maxScore
    );
  }
  return next;
}

// 按当前小题比例把总分分摊下去；小题合计为 0 时按满分比例分，避免「改了总分、小题仍是 0」提交成 0 分。
function distributeScoreTotal(result, total) {
  const items = result.subScores || [];
  if (items.length === 0) return;
  const currentSum = items.reduce((sum, item) => sum + Number(item.score || 0), 0);
  const maxSum = items.reduce((sum, item) => sum + (Number(item.maxScore) || 0), 0);
  items.forEach((item) => {
    const max = Number(item.maxScore) || 999;
    const ratio = currentSum > 0
      ? Number(item.score || 0) / currentSum
      : (Number(item.maxScore) || 1) / (maxSum || items.length);
    item.score = Math.min(Math.max(Math.round(ratio * total * 10) / 10, 0), max);
  });
  const newSum = items.reduce((sum, item) => sum + Number(item.score || 0), 0);
  const diff = Math.round((total - newSum) * 10) / 10;
  if (diff !== 0) {
    const last = items[items.length - 1];
    last.score = Math.min(Math.max(Math.round((Number(last.score || 0) + diff) * 10) / 10, 0), Number(last.maxScore) || 999);
  }
}
